import { strict as assert } from "node:assert";
import type { ResponseMode } from "../presentation.ts";
import { plainText } from "./file-names.ts";
import type { Place, Presentation, Row } from "./model.ts";
import { write, type PrintedRow } from "./writer.ts";

/**
 * The migration harness of RFC-0041 section 5, shared by every family unit.
 *
 * I1 (no fact lost) compares the identities a text states, as tokens: a route `VERB /path`, a place `path:line[-end]`
 * (in the forms the legacy renderers and the writer print it: inline, under a file header, as a `:line` continuation,
 * in an evidence list or as JSON), a symbol after `->`, an entrypoint `kind name` or `unknown (reason) for subject`, and the places of a `cuts:` section.
 * The legacy text of each fixture is frozen as a token list when its family migrates; a committed test never calls
 * the legacy renderer.
 */

const VERBS = "GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|ANY";
const SCAN = new RegExp(
  `(?<route>\\b(?:${VERBS}) /[^\\s,)]*)|(?<json>"path":"[^"]+","line":\\d+(?:,"endLine":\\d+)?)|(?<inline>[\\w@.\\-/\\[\\]{}$]+\\.[A-Za-z0-9]+:\\d+(?:-\\d+)?(?:,\\d+(?:-\\d+)?)*)|(?<cont>(?<![^\\s(,]):\\d+(?:-\\d+)?)|(?<anchor>[\\w@.\\-/\\[\\]{}$]+::[\\w.$]+)`,
  "g",
);
const HEADER = /^ {2}(?![ \d])(?=.+[./])([^()]+?\.[A-Za-z0-9]+)(?: \(each .*\))?$/;
const ROW_SPAN = /^ *(?:\d+\. )?(\d+(?:-\d+)?) (?!other\b|containment\b|declarations?\b)\S/;
const LEGACY_RUN = /^ *- unknown \(.*\) (\S+):$/;
const LEGACY_RUN_ROW = /^ *findingIndex \d+: (\d+(?:-\d+)?)$/;
const ANNOTATION = /\b(via|confidence) (?:[\w.-]+:(?=[^\s:]+\/))?([\w.-]+)/g;
const SYMBOL = /-> (?:\S+:\d+(?:-\d+)? )?(\S+)/g;
const IDENTITY = /(?<!for )\b(http-route|ui-route|listener|job|callback) (.+?)(?: ->| \(depth\b| \[findingIndex \d+\]|$)/;
/** A cause under the row of its declaration, which states the symbol: the kind it may be, if any, and what raised it. */
const CAUSE = /^( +)(?:[\d:-]+ |\S+:\d\S* )?([a-z-]+)(?: for ([\w-]+)(?: ([^\s(]+))?)?(?: \(raised by ([^)]+)\))?(?: \(\d+ places?\))?$/;
const UNKNOWN = /\bunknown \((?!depth\b)[^)]+\)(?: for [^(\n]*?(?= \(raised by| \S+:\d|\s*\[findingIndex|$))?(?: \(raised by [^)]+\))?/;

/** The identities a text states; see the file comment for the forms. */
export function tokensOf(reply: string): Set<string> {
  const text = withFullPlaces(reply);
  const tokens = new Set<string>();
  let file: string | undefined;
  let inCuts = false;
  let groupFile: string | undefined;
  let declaration: { symbol: string; indent: number } | undefined;
  for (const line of text.split("\n")) {
    if (!line.startsWith(" ")) { file = undefined; groupFile = undefined; inCuts = line === "cuts:"; }
    const place = (value: string) => tokens.add(`${inCuts ? "cut " : ""}place ${value}`);
    const header = HEADER.exec(line);
    if (header !== null) { file = header[1]; groupFile = file; }
    const run = LEGACY_RUN.exec(line);
    if (run !== null) file = run[1];
    const span = ROW_SPAN.exec(line)?.[1] ?? LEGACY_RUN_ROW.exec(line)?.[1];
    if (span !== undefined && (groupFile ?? file) !== undefined) place(`${groupFile ?? file}:${span}`);
    const legacyHandler = /-> (.+?:\d+(?:-\d+)?) (\S+) \(depth/.exec(line);
    if (legacyHandler !== null) place(legacyHandler[1]!);
    for (const match of line.matchAll(SCAN)) {
      const { route, json, inline, cont, anchor } = match.groups as Record<string, string | undefined>;
      if (route !== undefined) tokens.add(`route ${route}`);
      else if (json !== undefined) { const [, path, at, end] = /"path":"([^"]+)","line":(\d+)(?:,"endLine":(\d+))?/.exec(json)!; place(`${path}:${at}${end === undefined ? "" : `-${end}`}`); }
      else if (inline !== undefined) {
        if (legacyHandler?.[1]?.endsWith(inline) === true) continue;
        const [head, ...more] = inline.split(",");
        const at = head!.lastIndexOf(":");
        file = head!.slice(0, at);
        for (const part of [head!.slice(at + 1), ...more]) place(`${file}:${part}`);
      } else if (cont !== undefined && file !== undefined) place(`${file}${cont}`);
      else if (anchor !== undefined) tokens.add(`anchor ${anchor}`);
    }
    if (legacyHandler !== null) tokens.add(`symbol ${legacyHandler[2]}`);
    else if (!line.includes("<path>")) for (const match of line.matchAll(SYMBOL)) tokens.add(`symbol ${match[1]}`);
    for (const match of line.matchAll(ANNOTATION)) tokens.add(`${match[1]} ${match[2]}`);
    const unknown = UNKNOWN.exec(line);
    if (unknown !== null) tokens.add(`entry ${unknown[0]}`);
    const indent = /^ */.exec(line)![0].length;
    if (declaration !== undefined && indent <= declaration.indent) declaration = undefined;
    const reached = /unknown -> (?:public )?(\S+)/.exec(line);
    if (reached !== null) declaration = { symbol: reached[1]!, indent };
    const cause = declaration === undefined || reached !== null ? null : CAUSE.exec(line);
    if (cause !== null) {
      const [, , reason, kind, symbol = declaration!.symbol, raisedBy] = cause;
      tokens.add(`entry unknown (${reason})`);
      tokens.add(`entry unknown (${reason}) for ${kind === undefined ? "" : `${kind} `}${symbol}${raisedBy === undefined ? "" : ` (raised by ${raisedBy})`}`);
    }
    const identity = IDENTITY.exec(line);
    if (identity !== null) tokens.add(`entry ${identity[1]} ${identity[2]}`);
  }
  return tokens;
}

interface ReadFile { repo: string; path: string; /** The name the reply first gave it. */ full: string }
/**
 * What a file name a reply prints stands for, read as its reader must: `…/` opens the end of exactly one of the names in
 * full above it, and any other name is a path. `home` is the repository of a name that states none.
 */
export function nameReader(home = ""): (name: string) => ReadFile {
  const above = new Map<string, ReadFile>();
  return (name) => {
    const [, repo, short, path] = /^(?:([^/:]+):)?(…\/)?(.+)$/s.exec(name) as unknown as [string, string?, string?, string?];
    if (short !== undefined) {
      const ending = [...above.values()].filter((file) => (repo === undefined || file.repo === repo) && file.path.endsWith(`/${path}`));
      const meant = ending.filter((file) => file.repo !== "" || !ending.some((other) => other !== file && other.path === file.path));
      assert.equal(meant.length, 1, `${name} may be ${meant.map((file) => file.path).join(" or ") || "no file above"}`);
      return meant[0]!;
    }
    const file = above.get(name) ?? { repo: repo ?? home, path: path!, full: name };
    above.set(name, file);
    return file;
  };
}

const NAME = "(?:[\\w-]+:)?(?:…/)?[\\w@.\\-/\\[\\]{}$+]+\\.[A-Za-z]\\w*";
const NAMED_OR_CONTINUED = new RegExp(`(?<![\\w@.\\-/[\\]{}$:…])(?<name>${NAME})(?=:|[\\s,;)]|$)|(?<![^\\s(,]):(?=\\d)`, "g");
const GROUP = new RegExp(`^ {2}(?:@\\S+ )?(${NAME})(?: \\(each .*\\))?$`);

const QUALIFIED = /(?<![\w./…])(?:[a-z_]\w*\.){2,}[A-Z]\w*(?:\.\w+)*|….[\w.$]+/g;
/** A reply with every qualified name in full: `….` opens the end of exactly one of the ones above it. */
function withQualifiedNames(text: string): string {
  const above = new Set<string>();
  return text.replace(QUALIFIED, (name) => {
    if (name.startsWith("…/")) return name;
    if (!name.startsWith("….")) { above.add(name); return name; }
    const meant = [...above].filter((full) => full.endsWith(name.slice(1)));
    assert.equal(meant.length, 1, `${name} may be ${meant.join(" or ") || "no name above"}`);
    return meant[0]!;
  });
}

/** A reply with every place in full, as its reader resolves it: what a name stands for, and the file a `:line` belongs to. */
export function withFullPlaces(reply: string): string {
  const text = withQualifiedNames(reply);
  const repositories = [...text.matchAll(/^snapshot: (\S+)/gm)];
  const read = nameReader(repositories.length === 1 ? repositories[0]![1] : "");
  let group = "", last = "";
  return text.split("\n").map((line) => {
    if (!line.startsWith(" ")) group = last = "";
    const isGroup = GROUP.test(line);
    if (!isGroup && /^ {4,}(?:\d+\. )?\d+(?:[-:]\d+)* /.test(line)) last = group;
    const full = line.replace(NAMED_OR_CONTINUED, (match, name: string | undefined, offset: number) => {
      if (name === undefined) return last === "" ? match : `${last}:`;
      const isFile = name.includes("/") || text.includes(`/${name}`) || /^:\d/.test(line.slice(offset + name.length));
      if (!isFile) return match;
      last = read(name).full;
      return last;
    });
    if (isGroup) group = GROUP.exec(full)![1]!;
    return full;
  }).join("\n");
}

/** A renderer whose replies are read with every place in full. */
export const readInFull = <A extends readonly unknown[]>(render: (...args: A) => string) => (...args: A): string => withFullPlaces(render(...args));

/** The sorted tokens of a legacy text, to freeze as a fixture. */
export const freezeTokens = (legacyText: string): string[] => [...tokensOf(legacyText)].toSorted();

export interface Frozen { summary: readonly string[]; details: readonly string[]; bytes: { summary: number; details: number } }

export interface NoFactLost {
  /** Tokens the family documents as moving from `summary` to `details` (evidence, cut places): found in `details` instead. */
  movedToDetails?: ReadonlySet<string>;
  /** Tokens a count line or a row's number of places stands for, as `countedTokens` gives them. */
  counted?: ReadonlySet<string>;
}

const withParts = (row: Row): readonly Row[] => [row, ...(row.children ?? []).flatMap(withParts)];
const placeToken = ({ path, line, endLine }: Place) => `place ${path}${line === undefined ? "" : `:${line}`}${endLine === undefined ? "" : `-${endLine}`}`;

const evidenceTokens = (place: Place) => [placeToken(place), ...(place.via === undefined ? [] : [`via ${/^[\w.-]+/.exec(place.via)?.[0]}`])];

/** The identities a presentation only counts: its rows beside the question, and the places that prove a `context` row. */
export function countedTokens({ sections }: Presentation): ReadonlySet<string> {
  const rows = sections.flatMap((section) => section.rows.flatMap(withParts).map((row) => ({ row, role: section.role })));
  const counted = sections.flatMap((section) => section.rows.flatMap(withParts)).filter((row) => row.counted !== undefined).flatMap(withParts);
  return new Set([
    ...counted.flatMap((row) => [...tokensOf(plainText(row.label)), ...(row.qualifiers ?? []).flatMap(({ name, value }) => [...tokensOf(`${name} ${plainText(value ?? "")}`)]), ...(row.place === undefined ? [] : [placeToken(row.place)]), ...(row.evidence ?? []).flatMap(evidenceTokens)]),
    ...rows.filter(({ role }) => role === "context").flatMap(({ row }) => [...(row.evidence ?? []), ...(row.place?.via === undefined ? [] : [row.place])].flatMap(evidenceTokens)),
  ]);
}

/** A span of one line, which a legacy text wrote as `14-14`, is its line. */
const oneLine = (token: string): string => token.replace(/:(\d+)-\1$/, ":$1");

/** I1: every identity the legacy text of `mode` stated is stated by the new text of that mode, or by a documented exception. */
export function assertNoFactLost(mode: ResponseMode, legacy: readonly string[], texts: Record<ResponseMode, string>, { movedToDetails = new Set(), counted = new Set() }: NoFactLost = {}): void {
  const now = new Set([...tokensOf(texts[mode])].map(oneLine));
  const later = new Set([...tokensOf(texts.details)].map(oneLine));
  const hasCount = /\+\d+ |\b\d+ places?\)/.test(texts[mode]);
  const lost = legacy.map(oneLine).filter((token) => !now.has(token) && !(mode === "summary" && movedToDetails.has(token) && later.has(token)) && !(counted.has(token) && hasCount));
  assert.deepEqual(lost, [], `${mode}: the legacy text states identities the new text does not`);
}

const keysOf = (rows: readonly PrintedRow[]) => rows.map(({ section, key }) => `${section}\0${key}`);

/** I2: every row key `summary` prints is printed by `details`, whatever `summary` counts. */
export function assertSummaryWithinDetails(presentation: Presentation, message = "summary prints rows that details does not"): void {
  const details = new Set(keysOf(write(presentation, "details").printed));
  for (const options of [{}, { listedItems: 0 }]) {
    const missing = keysOf(write(presentation, "summary", options).printed).filter((key) => !details.has(key));
    assert.deepEqual(missing, [], message);
  }
}

/** I4: every row key the writer prints resolves, by `resolve(section, key)`, to an entry of the full projection of the same fact. */
export function assertRowsResolve(presentation: Presentation, resolve: (section: string, key: string) => boolean): void {
  const unresolved = write(presentation, "details").printed.filter(({ section, key }) => !resolve(section, key));
  assert.deepEqual(unresolved, [], "printed rows that are no entry of answer.json");
}

/** I3 for a family: the same fact gives the same bytes. */
export function assertDeterministic(present: () => Presentation): void {
  for (const mode of ["summary", "details"] as const) assert.equal(write(present(), mode).text, write(present(), mode).text);
}
