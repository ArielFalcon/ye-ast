import type { Place, QualifiedName, Words } from "./model.ts";
import { lineOf, type ReplyText } from "./reply-text.ts";

/** A line before what it names is written: a file stands as its place, since its name depends on everything the reply names. */
export type Draft = Exclude<Words, string>;
export type Named = Place | QualifiedName;

const bytesOf = (text: string): number => Buffer.byteLength(lineOf(text), "utf8");
const isNamed = (part: string | Named): part is Named => typeof part !== "string";
export const isQualified = (part: string | Named): part is QualifiedName => typeof part !== "string" && "qualified" in part;
const plus = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);

/** The ends of a name at its whole parts, the shortest first and without the name itself. */
function endingsOf(name: string, separator: "/" | "."): readonly string[] {
  const parts = name.split(separator);
  return parts.slice(1).map((_, index) => parts.slice(parts.length - 1 - index).join(separator));
}

/** What opens a shortened name, before its separator, so none can be read, or passed to a call, as the path of a file. */
const CUT = "…";
const SHORTENED = `${CUT}/`;

/**
 * How a reply names its files and qualified names (W10): the first time in full, and afterwards by `…` and the shortest
 * end no other of `named` has, a file with its repository where that is shorter or the only way to tell two of them apart,
 * or in full where that is no longer. `home` is the one repository the reply reads: a name states it only where another
 * repository has the same path.
 */
export class FileNames {
  private readonly endings = new Map<string, number>();
  private readonly paths = new Map<string, number>();
  private readonly shortNames = new Map<string, string>();
  private readonly home: string;

  constructor(named: Iterable<Named>, home = "") {
    this.home = home;
    for (const part of new Map([...named].map((part) => [this.key(part), part])).values()) {
      if (isQualified(part)) {
        for (const ending of [part.qualified, ...endingsOf(part.qualified, ".")]) plus(this.endings, `.${ending}`);
        continue;
      }
      plus(this.paths, part.path);
      for (const ending of [part.path, ...endingsOf(part.path, "/")]) {
        plus(this.endings, ending);
        plus(this.endings, `${this.repo(part)}\0${ending}`);
      }
    }
  }

  private repo({ repo }: Place): string { return repo ?? this.home; }
  key(part: Named): string { return isQualified(part) ? `.${part.qualified}` : `${this.repo(part)}\0${part.path}`; }

  full(part: Named): string {
    if (isQualified(part)) return part.qualified;
    const { repo, path } = part;
    const stated = repo !== undefined && repo !== this.home ? repo : this.home !== "" && this.paths.get(path)! > 1 ? this.home : undefined;
    return `${stated === undefined ? "" : `${stated}:`}${path}`;
  }

  short(part: Named): string {
    const key = this.key(part);
    const known = this.shortNames.get(key);
    if (known !== undefined) return known;
    const names = [this.full(part), ...this.shortened(part)];
    const name = names.reduce((shortest, candidate) => bytesOf(candidate) < bytesOf(shortest) ? candidate : shortest);
    this.shortNames.set(key, name);
    return name;
  }

  private shortened(part: Named): readonly string[] {
    const alone = (endings: readonly string[], within: string) => endings.filter((ending) => this.endings.get(`${within}${ending}`) === 1).slice(0, 1);
    if (isQualified(part)) return alone(endingsOf(part.qualified, "."), ".").map((ending) => `${CUT}.${ending}`);
    const repo = this.repo(part);
    const endings = endingsOf(part.path, "/");
    return [...alone(endings, "").map((ending) => `${SHORTENED}${ending}`), ...(repo === "" ? [] : alone(endings, `${repo}\0`)).map((ending) => `${repo}:${SHORTENED}${ending}`)];
  }

  /** The bytes of lines whose files are all named already, each line with its terminator. */
  size(lines: readonly Draft[]): number {
    return lines.reduce((total, line) => total + 1 + line.reduce((bytes, part) => bytes + bytesOf(isNamed(part) ? this.short(part) : part), 0), 0);
  }

  /** What the lines add to that size as the whole text of a reply: each first mention is in full. */
  firstMentions(lines: Iterable<readonly Draft[]>): number {
    const first = new Map<string, Named>();
    for (const block of lines) for (const part of block.flat().filter(isNamed)) if (!first.has(this.key(part))) first.set(this.key(part), part);
    return [...first.values()].reduce((total, part) => total + bytesOf(this.full(part)) - bytesOf(this.short(part)), 0);
  }
}

/** The lines as a reply prints them, read from the top: no name depends on a line below it. */
export function named(lines: readonly Draft[], home?: string): readonly ReplyText[] {
  const names = new FileNames(lines.flat().filter(isNamed), home);
  const seen = new Set<string>();
  const next = (file: Named): string => {
    const key = names.key(file);
    const isFirst = !seen.has(key);
    seen.add(key);
    return isFirst ? names.full(file) : names.short(file);
  };
  return lines.map((line) => lineOf(line.map((part) => isNamed(part) ? next(part) : part).join("")));
}

/** The end of a path a shortened name states; undefined for any other name. */
export const shortenedEnd = (name: string): string | undefined => name.startsWith(SHORTENED) ? name.slice(SHORTENED.length) : undefined;

/** A text with every file in full, for a comparison or an identity. */
export const plainText = (words: Words): string => typeof words === "string" ? words : words.map((part) => typeof part === "string" ? part : isQualified(part) ? part.qualified : `${part.repo === undefined ? "" : `${part.repo}:`}${part.path}${spanOf(part)}`).join("");

export const spanText = ({ line, column, endLine }: Place): string => line === undefined ? "" : `${line}${column === undefined ? "" : `:${column}`}${endLine === undefined || endLine === line ? "" : `-${endLine}`}`;
const spanOf = (place: Place): string => place.line === undefined ? "" : `:${spanText(place)}`;
