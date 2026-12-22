import { type BigIntStats, lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join, posix } from "node:path";
import { isRepositoryDirectory, mountOf, type DeclaredBuildOutput } from "../../domain/shared/build-outputs.ts";
import type { DeclaredEntry, DeclaredTree, DeclaredTrees } from "../../ports/declared-tree.port.ts";

type EntryStatus = Pick<BigIntStats, "isFile" | "isDirectory" | "isSymbolicLink" | "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">;

export interface DeclaredTreeDeps {
  lstat(path: string): EntryStatus | undefined;
  readlink(path: string): string;
  readFile(path: string): Buffer;
  readdir(path: string): string[];
}

export const defaultDeclaredTreeDeps: DeclaredTreeDeps = {
  lstat: (path) => lstatSync(path, { bigint: true, throwIfNoEntry: false }),
  readlink: (path) => readlinkSync(path),
  readFile: (path) => readFileSync(path),
  readdir: (path) => readdirSync(path),
};

const ABSENT = { kind: "absent" } as const;
const UNREADABLE_ROOT = { kind: "unreadable", path: "" } as const;

/**
 * Reads declared directories one path segment at a time with `lstat`, so no link is followed by the operating system:
 * each link's text is resolved against where the link stands in the snapshot (ADR-0037 decision 3).
 */
export function createDeclaredTrees(deps: DeclaredTreeDeps = defaultDeclaredTreeDeps): DeclaredTrees {
  return {
    open(output): DeclaredTree {
      let root: EntryStatus | undefined;
      try {
        root = deps.lstat(output.path);
      } catch (error) {
        if (!isFileSystemFault(error)) throw error;
      }
      const readable = root !== undefined && (root.isDirectory() || root.isSymbolicLink());
      const holds = (path: string): boolean => path === "" || isRepositoryDirectory(path);
      const directories = new Map<string, EntryStatus>();
      return {
        entry: (path) => (!readable ? UNREADABLE_ROOT : holds(path) ? entryOf(output, path, deps) : ABSENT),
        identity: (path) => (readable && holds(path) ? identityOf(output, path, deps, directories) : undefined),
      };
    },
  };
}

/** The entry at `path`; a path the file system would not read is `unreadable` there, never absent. */
function entryOf(output: DeclaredBuildOutput, path: string, deps: DeclaredTreeDeps): DeclaredEntry {
  try {
    const found = walkTo(output, path, deps.lstat, deps);
    return "status" in found ? terminal(found, deps) : found;
  } catch (error) {
    if (!isFileSystemFault(error)) throw error;
    return { kind: "unreadable", path };
  }
}

/** `directories` keeps the status of each directory on the way, so the identities one opened tree gives share it. */
function identityOf(output: DeclaredBuildOutput, path: string, deps: DeclaredTreeDeps, directories: Map<string, EntryStatus>): string | undefined {
  const passed = (host: string): EntryStatus | undefined => {
    const known = directories.get(host);
    if (known !== undefined) return known;
    const status = deps.lstat(host);
    if (status?.isDirectory() === true) directories.set(host, status);
    return status;
  };
  try {
    const found = walkTo(output, path, passed, deps);
    if (!("status" in found)) return undefined;
    const { path: at, status: { dev, ino, size, mtimeNs, ctimeNs } } = found;
    return [at, dev, ino, size, mtimeNs, ctimeNs].join(":");
  } catch (error) {
    if (!isFileSystemFault(error)) throw error;
    return undefined;
  }
}

/** A refusal of the host's file system (`EACCES`, `ENOTDIR`, `ELOOP`...), which carries its error code. */
function isFileSystemFault(error: unknown): boolean {
  return error instanceof Error && typeof (error as { code?: unknown }).code === "string";
}

/** A file or a directory, where its links led. */
interface Found {
  status: EntryStatus;
  host: string;
  path: string;
}

/** `passed` reads the status of what the path only passes through. */
function walkTo(output: DeclaredBuildOutput, path: string, passed: DeclaredTreeDeps["lstat"], deps: DeclaredTreeDeps): Found | Exclude<DeclaredEntry, { kind: "file" | "directory" }> {
  const mount = mountOf(output);
  const followed = new Set<string>();
  let segments = path === "" ? [] : path.split("/");
  walk: for (;;) {
    let host = output.path;
    for (const [index, segment] of segments.entries()) {
      host = join(host, segment);
      const status = index < segments.length - 1 ? passed(host) : deps.lstat(host);
      if (status === undefined) return ABSENT;
      if (status.isSymbolicLink()) {
        const link = posix.join(mount, ...segments.slice(0, index + 1));
        const text = deps.readlink(host);
        if (posix.isAbsolute(text) || followed.has(link)) return { kind: "refused", link };
        followed.add(link);
        const target = posix.normalize(posix.join(posix.dirname(link), text));
        const rest = segments.slice(index + 1);
        if (target === mount || target.startsWith(`${mount}/`)) {
          segments = [...(target === mount ? [] : target.slice(mount.length + 1).split("/")), ...rest];
          continue walk;
        }
        if (target === ".." || target.startsWith("../")) return { kind: "refused", link };
        return { kind: "snapshot", path: posix.join(target, ...rest) };
      }
      if (index < segments.length - 1 && !status.isDirectory()) return ABSENT;
      if (index === segments.length - 1) return status.isFile() || status.isDirectory() ? { status, host, path: segments.join("/") } : ABSENT;
    }
    const status = deps.lstat(`${host}/.`);
    return status === undefined ? UNREADABLE_ROOT : { status, host, path: "" };
  }
}

function terminal({ status, host, path }: Found, deps: DeclaredTreeDeps): DeclaredEntry {
  return status.isFile() ? { kind: "file", path, content: deps.readFile(host).toString("utf8") } : { kind: "directory", path, names: deps.readdir(host).toSorted() };
}
