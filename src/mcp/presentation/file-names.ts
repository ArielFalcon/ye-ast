import type { Place, Words } from "./model.ts";
import { lineOf, type ReplyText } from "./reply-text.ts";

/** A line before its files are named: a file stands as its place, since its name depends on every file the reply names. */
export type Draft = Exclude<Words, string>;

const bytesOf = (text: string): number => Buffer.byteLength(lineOf(text), "utf8");
const isFile = (part: string | Place): part is Place => typeof part !== "string";
const plus = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);

/** The ends of a path at whole segments, the shortest first. */
function endingsOf(path: string): readonly string[] {
  const segments = path.split("/");
  return segments.map((_, index) => segments.slice(segments.length - 1 - index).join("/"));
}

/** What opens a shortened name, so none can be read, or passed to a call, as the path of a file. */
const SHORTENED = "…/";

/**
 * How a reply names its files (W10): the first time in full, and afterwards by `…/` and the shortest end of the path no
 * other of `files` has, with the repository where that is shorter or the only way to tell two of them apart, or in full
 * where that is no longer. `home` is the one repository the reply reads: a name states it only where another repository has
 * the same path.
 */
export class FileNames {
  private readonly endings = new Map<string, number>();
  private readonly paths = new Map<string, number>();
  private readonly shortNames = new Map<string, string>();
  private readonly home: string;

  constructor(files: Iterable<Place>, home = "") {
    this.home = home;
    for (const file of new Map([...files].map((file) => [this.key(file), file])).values()) {
      plus(this.paths, file.path);
      for (const ending of endingsOf(file.path)) {
        plus(this.endings, ending);
        plus(this.endings, `${this.repo(file)}\0${ending}`);
      }
    }
  }

  private repo({ repo }: Place): string { return repo ?? this.home; }
  key(file: Place): string { return `${this.repo(file)}\0${file.path}`; }

  full({ repo, path }: Place): string {
    const stated = repo !== undefined && repo !== this.home ? repo : this.home !== "" && this.paths.get(path)! > 1 ? this.home : undefined;
    return `${stated === undefined ? "" : `${stated}:`}${path}`;
  }

  short(file: Place): string {
    const key = this.key(file);
    const known = this.shortNames.get(key);
    if (known !== undefined) return known;
    const repo = this.repo(file);
    const endings = endingsOf(file.path).slice(0, -1);
    const alone = endings.find((ending) => this.endings.get(ending) === 1);
    const inRepository = repo === "" ? undefined : endings.find((ending) => this.endings.get(`${repo}\0${ending}`) === 1);
    const names = [this.full(file), ...(alone === undefined ? [] : [`${SHORTENED}${alone}`]), ...(inRepository === undefined ? [] : [`${repo}:${SHORTENED}${inRepository}`])];
    const name = names.reduce((shortest, candidate) => bytesOf(candidate) < bytesOf(shortest) ? candidate : shortest);
    this.shortNames.set(key, name);
    return name;
  }

  /** The bytes of lines whose files are all named already, each line with its terminator. */
  size(lines: readonly Draft[]): number {
    return lines.reduce((total, line) => total + 1 + line.reduce((bytes, part) => bytes + bytesOf(isFile(part) ? this.short(part) : part), 0), 0);
  }

  /** What the lines add to that size as the whole text of a reply: each file's first mention is in full. */
  firstMentions(lines: Iterable<readonly Draft[]>): number {
    const first = new Map<string, Place>();
    for (const block of lines) for (const file of block.flat().filter(isFile)) if (!first.has(this.key(file))) first.set(this.key(file), file);
    return [...first.values()].reduce((total, file) => total + bytesOf(this.full(file)) - bytesOf(this.short(file)), 0);
  }
}

/** The lines as a reply prints them, read from the top: no name depends on a line below it. */
export function named(lines: readonly Draft[], home?: string): readonly ReplyText[] {
  const names = new FileNames(lines.flat().filter(isFile), home);
  const seen = new Set<string>();
  const next = (file: Place): string => {
    const key = names.key(file);
    const isFirst = !seen.has(key);
    seen.add(key);
    return isFirst ? names.full(file) : names.short(file);
  };
  return lines.map((line) => lineOf(line.map((part) => isFile(part) ? next(part) : part).join("")));
}

/** The end of a path a shortened name states; undefined for any other name. */
export const shortenedEnd = (name: string): string | undefined => name.startsWith(SHORTENED) ? name.slice(SHORTENED.length) : undefined;

/** A text with every file in full, for a comparison or an identity. */
export const plainText = (words: Words): string => typeof words === "string" ? words : words.map((part) => isFile(part) ? `${part.repo === undefined ? "" : `${part.repo}:`}${part.path}${spanOf(part)}` : part).join("");

export const spanText = ({ line, column, endLine }: Place): string => line === undefined ? "" : `${line}${column === undefined ? "" : `:${column}`}${endLine === undefined || endLine === line ? "" : `-${endLine}`}`;
const spanOf = (place: Place): string => place.line === undefined ? "" : `:${spanText(place)}`;
