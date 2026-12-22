import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Cut } from "../core/domain/shared/fact.ts";
import { composeCli } from "./compose.ts";

/**
 * A TypeScript class that declares no supertype fits a library or package type by its shape (ADR-0079 decision 7), so a
 * call through that type may run its member in every family, while a call on a primitive runs none of its homonyms.
 */
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };
const SHAPES = (stored: string) => [
  "export class Memory {",
  `  getItem(key: string): string | null { return ${stored}; }`,
  "}",
  "export class Quiet {",
  `  handle(x: string): void { ${stored}; }`,
  "}",
  "export class Suffix {",
  `  endsWith(x: string): boolean { return x === ${stored}; }`,
  "}",
].join("\n");
const SOURCES: Readonly<Record<string, string>> = {
  "package.json": JSON.stringify({ name: "app", version: "1.0.0", dependencies: { kit: "1.0.0" } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }),
  "src/shapes.ts": SHAPES('"a"'),
  "src/use.ts": [
    'import { Handler } from "kit";',
    "export function viaStorage(s: Storage): void { s.getItem(\"x\"); }",
    "export function viaHandler(h: Handler): void { h.handle(\"x\"); }",
    "export function viaText(t: string): boolean { return t.endsWith(\"x\"); }",
  ].join("\n"),
};

interface Answer { status: string; cuts?: Cut[] }
let workspace = "";
let repo = "";
let base = "";

const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, env: GIT_ENV, encoding: "utf8" }).trim();
const nameOnly = ({ cuts = [] }: Answer): string[] => cuts.filter(({ reason }) => reason === "name-only").flatMap(({ at }) => at.slice(1));

async function answerOf(...args: string[]): Promise<Answer> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await composeCli({ scratchRoot: join(workspace, "scratch"), indexCache: join(workspace, "cache") })([...args], { out: (line) => stdout.push(line), err: (line) => stderr.push(line) });
  assert.equal(code, 0, stderr.join("\n"));
  return JSON.parse(stdout.join("\n")) as Answer;
}

before(() => {
  workspace = mkdtempSync(join(tmpdir(), "ye-ast-structural-outside-"));
  repo = join(workspace, "repo");
  mkdirSync(join(workspace, "scratch"));
  for (const [path, content] of Object.entries(SOURCES)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  git("init", "--quiet", "-b", "main");
  git("add", "-A");
  git("commit", "--quiet", "-m", "fixture");
  base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "src/shapes.ts"), SHAPES('"b"'));
  git("commit", "--quiet", "-am", "change every body");
});

after(() => {
  rmSync(workspace, { recursive: true, force: true });
});

test("a call through an outside type may run a class of its shape in callers, impact and trace, and a call on a primitive runs no homonym", async () => {
  assert.deepEqual(nameOnly(await answerOf("callers", repo, "src/shapes.ts:Memory.getItem")), ["src/use.ts:2 s.getItem"]);
  assert.deepEqual(nameOnly(await answerOf("callers", repo, "src/shapes.ts:Quiet.handle")), ["src/use.ts:3 h.handle"]);
  assert.equal((await answerOf("callers", repo, "src/shapes.ts:Suffix.endsWith")).status, "complete");
  assert.deepEqual(nameOnly(await answerOf("impact", "--base", base, repo)), ["src/use.ts:2 s.getItem", "src/use.ts:3 h.handle"]);

  assert.deepEqual((await answerOf("trace", repo, "src/use.ts:viaHandler")).cuts?.map(({ at }) => at), [["src/use.ts:3 h.handle", "src/shapes.ts::Quiet.handle"]]);
  assert.equal((await answerOf("trace", repo, "src/use.ts:viaText")).status, "complete");
});
