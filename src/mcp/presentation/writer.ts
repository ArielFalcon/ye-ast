import { snapshotLine } from "../presentation-context.ts";
import { preferShorterText, shareExactContext } from "../presentation-sharing.ts";
import type { ResponseMode } from "../presentation.ts";
import { LISTED_ITEMS } from "../render-budget.ts";
import type { Place, Presentation, Qualifier, Row, Section, SectionRole } from "./model.ts";

export interface PrintedRow { section: string; key: string }
export interface ElidedRows { section: string; rows: number }
export interface Written {
  text: string;
  /** The rows the text states, in print order; a counted completeness line states every row it groups. */
  printed: readonly PrintedRow[];
  elided: readonly ElidedRows[];
}
export interface WriteOptions {
  /** The most rows `summary` names one by one in a section; defaults to `LISTED_ITEMS`. */
  listedItems?: number;
}

interface Rendered { lines: string[]; printed: PrintedRow[]; elided: ElidedRows[] }
interface Context {
  section: Section;
  mode: ResponseMode;
  /** The file the last printed place named; the contexts of one section share it. */
  previous: { file?: string };
  printed: PrintedRow[];
  numbers: ReadonlyMap<Row, number>;
  /** The qualifiers a title or a file header already states for the entries under it. */
  shared: ReadonlySet<string>;
  nested?: true;
}

const ROLE_ORDER: readonly SectionRole[] = ["answer", "completeness", "context"];
const indent = (level: number) => "  ".repeat(level);
const fileKey = (place: Place) => `${place.repo ?? ""}\0${place.path}\0${place.origin ?? ""}`;
const placeKey = (place: Place) => `${fileKey(place)}\0${place.line ?? ""}\0${place.column ?? ""}\0${place.endLine ?? ""}\0${place.via ?? ""}\0${place.confidence ?? ""}`;
const locationOf = (place: Place): Place => { const { via: _via, confidence: _confidence, ...location } = place; return location; };
const evidenceOf = (row: Row): readonly Place[] => {
  const evidence = row.evidence ?? [];
  const place = row.place;
  if (place === undefined || (place.via === undefined && place.confidence === undefined) || evidence.some(item => placeKey(item) === placeKey(place))) return evidence;
  return [place, ...evidence];
};
const annotationText = (place: Place) => `${place.via === undefined ? "" : ` via ${place.via}`}${place.confidence === undefined ? "" : ` confidence ${place.confidence}`}`;
const spanText = (place: Place) => place.line === undefined ? "" : `${place.line}${place.column === undefined ? "" : `:${place.column}`}${place.endLine === undefined ? "" : `-${place.endLine}`}`;
const fileText = (place: Place) => `${place.origin === undefined ? "" : `@${place.origin} `}${place.repo === undefined ? "" : `${place.repo}:`}${place.path}`;
const groupKey = (row: Row) => row.place === undefined ? undefined : fileKey(row.place);
const tierOf = (row: Row) => row.tier ?? 0;
/** A row with the entries of the section's list held under it, in print order. */
const entriesOf = (row: Row): readonly Row[] => [row, ...(row.children ?? []).filter((child) => child.entry === true).flatMap(entriesOf)];
const qualifierText = ({ name, value }: Qualifier) => value === undefined ? name : `${name} ${value}`;
const eachText = (shared: readonly string[]) => shared.length === 0 ? "" : ` (each ${shared.join(", ")})`;
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** The reply text of a presentation in one mode: a pure function of its arguments (RFC-0041 §3.4, §3.5). */
export function write(presentation: Presentation, mode: ResponseMode, options: WriteOptions = {}): Written {
  const listed = options.listedItems ?? LISTED_ITEMS;
  const sections = ROLE_ORDER.flatMap((role) => presentation.sections.filter((section) => section.role === role && section.rows.length > 0)).map((section) => renderSection(section, mode, listed));
  const lines = [
    ...presentation.status,
    ...presentation.snapshots.map(snapshotLine),
    ...(presentation.narrowing ?? []),
    ...sections.flatMap((section) => section.lines),
    ...(presentation.next ?? []).map(({ cause, step }) => `next: ${step} (${cause})`),
  ];
  return { text: lines.join("\n"), printed: sections.flatMap((section) => section.printed), elided: sections.flatMap((section) => section.elided) };
}

function renderSection(section: Section, mode: ResponseMode, listed: number): Rendered {
  if (section.role === "completeness" && mode === "summary") return countedCauses(section);
  const order = readingOrder(section);
  const full = layoutSection(section, order, order.length, mode);
  const end = mode === "details" ? order.length : listedEnd(section, order, listed);
  if (end === order.length) return full;
  const counted = layoutSection(section, order, end, mode);
  return preferShorterText(full.lines.join("\n"), counted.lines.join("\n")) === full.lines.join("\n") ? full : counted;
}

/** The order a section is read in when part of it is counted: by tier, and within a tier as the layout prints it. */
function readingOrder({ rows, layout }: Section): readonly Row[] {
  const tiers = [...Map.groupBy(rows, tierOf)].toSorted(([a], [b]) => a - b);
  return tiers.flatMap(([, ofTier]) => layout === "by-file" ? [...Map.groupBy(ofTier, groupKey).values()].flat() : ofTier);
}

/** How many rows `summary` lists: all within the bound; past it, a context section the bound and an answer section its tier 0. */
function listedEnd({ role }: Section, order: readonly Row[], listed: number): number {
  if (order.length <= listed) return order.length;
  return role === "context" ? listed : order.filter((row) => tierOf(row) === 0).length;
}

/** The first `end` rows of the reading order, printed in the mapper's order, and the rest counted (W6). */
function layoutSection(section: Section, order: readonly Row[], end: number, mode: ResponseMode): Rendered {
  const numbers = new Map(section.numbered === true ? section.rows.map((row, position) => [row, position] as const) : []);
  const listed = new Set(order.slice(0, end));
  const rows = section.rows.filter((row) => listed.has(row));
  const bare: Context = { section, mode, previous: {}, printed: [], numbers, shared: new Set() };
  const onTitle = sharedQualifiers(section.rows, rows, bare);
  const context: Context = { ...bare, shared: new Set(onTitle) };
  const lines = [`${section.title}${eachText(onTitle)}:`];
  if (section.layout === "by-file") {
    const members = Map.groupBy(section.rows, groupKey);
    for (const [group, inGroup] of Map.groupBy(rows, groupKey)) {
      const onHeader = group === undefined ? [] : sharedQualifiers(members.get(group)!, inGroup, context);
      if (group !== undefined) lines.push(`${indent(1)}${fileText(inGroup[0]!.place!)}${eachText(onHeader)}`);
      lines.push(...sequence(inGroup, group === undefined ? 1 : 2, { ...context, shared: new Set([...onTitle, ...onHeader]) }, group));
    }
  } else lines.push(...sequence(rows, 1, context));
  const counted = order.slice(end);
  if (counted.length > 0) lines.push(`${indent(1)}+${counted.length} more${tierBreakdown(counted)}: answer.json ${section.id}`);
  return { lines, printed: context.printed, elided: counted.length === 0 ? [] : [{ section: section.id, rows: counted.length }] };
}

/**
 * The qualifiers to state once for the `printed` rows (W5): the ones every row of `members` states, counted rows and
 * nested entries included, so the shared statement is true wherever it is read; none when that is not shorter.
 */
function sharedQualifiers(members: readonly Row[], printed: readonly Row[], context: Context): readonly string[] {
  const [first, ...others] = members.flatMap(entriesOf).map((row) => new Set((row.qualifiers ?? []).map(qualifierText)));
  const common = first === undefined || others.length === 0 ? [] : [...first].filter((text) => !context.shared.has(text) && others.every((stated) => stated.has(text)));
  if (common.length === 0) return [];
  const facts = (shared: ReadonlySet<string>) => printed.flatMap(entriesOf).map((row) => factsText(row, { ...context, shared })).join("");
  const once = `${eachText(common)}${facts(new Set([...context.shared, ...common]))}`;
  return preferShorterText(facts(context.shared), once) === once ? common : [];
}

function tierBreakdown(counted: readonly Row[]): string {
  if (counted.every((row) => tierOf(row) === 0)) return "";
  const counts = [...Map.groupBy(counted, tierOf)].toSorted(([a], [b]) => a - b);
  return ` (${counts.map(([tier, ofTier]) => `tier ${tier}: ${ofTier.length}`).join(", ")})`;
}

function countedCauses(section: Section): Rendered {
  const groups = [...Map.groupBy(section.rows, (row) => row.label)];
  return {
    lines: [`${section.title}:`, ...groups.map(([label, ofLabel]) => `${indent(1)}${ofLabel.length === 1 ? "" : `${ofLabel.length} `}${label}`)],
    printed: section.rows.map((row) => ({ section: section.id, key: row.key })),
    elided: [],
  };
}

/** Rows of one level in order; in `details`, consecutive rows with equal evidence state it once (W4). */
function sequence(rows: readonly Row[], level: number, context: Context, group?: string): string[] {
  const blocks = rows.map((row) => block(row, level, context, group));
  if (context.mode === "summary") return blocks.flatMap(({ head, rest }) => [head, ...rest]);
  const sharing = shareExactContext(rows, evidenceOf);
  const lines: string[] = [];
  for (let start = 0; start < rows.length;) {
    let end = start + 1;
    while (end < rows.length && sharing.rows[end]!.contextIndex === sharing.rows[start]!.contextIndex) end++;
    const run = rows.slice(start, end);
    const literal = run.flatMap((row, offset) => [blocks[start + offset]!.head, ...evidenceLines(evidenceOf(row), row.place, level + 1), ...blocks[start + offset]!.rest]);
    const evidenceKeys = new Set(evidenceOf(run[0]!).map(placeKey));
    const shareable = run.length > 1 && run.every((row) => row.place === undefined || !evidenceKeys.has(placeKey(locationOf(row.place))));
    const shared = [...run.flatMap((_, offset) => [blocks[start + offset]!.head, ...blocks[start + offset]!.rest]), ...evidenceLines(evidenceOf(run[0]!), undefined, level + 1)];
    lines.push(...(shareable && preferShorterText(literal.join("\n"), shared.join("\n")) !== literal.join("\n") ? shared : literal));
    start = end;
  }
  return lines;
}

function block(row: Row, level: number, context: Context, group?: string): { head: string; rest: string[] } {
  context.printed.push({ section: context.section.id, key: row.key });
  const place = placeText(row.place, context, group);
  const number = context.numbers.get(row);
  const head = `${indent(level)}${number === undefined ? "" : `${number}. `}${place === "" ? "" : `${place} `}${row.label}${factsText(row, context)}`;
  const children = row.children !== undefined && (context.mode === "details" || row.childrenAreAnswer === true) ? row.children : [];
  return { head, rest: sequence(children, level + 1, { ...context, nested: true }, group) };
}

/** What a row states about itself in parentheses: its qualifiers but the shared ones and, in `summary`, how many places prove it. */
function factsText(row: Row, { mode, shared, nested }: Context): string {
  const own = mode === "details" ? [] : evidenceOf(row).filter((evidence) => row.place === undefined || placeKey(evidence) !== placeKey(locationOf(row.place)));
  const facts = [...(row.qualifiers ?? []).map(qualifierText).filter((text) => (nested === true && row.entry !== true) || !shared.has(text)), ...(own.length === 0 ? [] : [plural(own.length, "place")])];
  return facts.length === 0 ? "" : ` (${facts.join(", ")})`;
}

function placeText(place: Place | undefined, context: Context, group: string | undefined): string {
  if (place === undefined) { delete context.previous.file; return ""; }
  const file = fileKey(place);
  if (file === group) return spanText(place);
  const previous = context.previous.file;
  context.previous.file = file;
  if (previous === file) return place.line === undefined ? "" : `:${spanText(place)}`;
  return place.line === undefined ? fileText(place) : `${fileText(place)}:${spanText(place)}`;
}

/** The evidence places that say something the row's own place does not; the row's own file is stated as lines. */
function evidenceLines(evidence: readonly Place[] | undefined, owner: Place | undefined, level: number): string[] {
  const own = owner === undefined ? undefined : locationOf(owner);
  const news = (evidence ?? []).filter((place) => own === undefined || placeKey(place) !== placeKey(own));
  if (news.length === 0) return [];
  const ownFile = own === undefined ? undefined : fileKey(own);
  const items = [...Map.groupBy(news, (place) => `${fileKey(place)}\0${annotationText(place)}`)].flatMap(([, inFile]) => {
    const annotation = annotationText(inFile[0]!);
    return fileKey(inFile[0]!) === ownFile
      ? inFile.map((place) => `:${spanText(place)}${annotation}`)
      : [`${fileText(inFile[0]!)}${inFile.some((place) => place.line !== undefined) ? `:${inFile.map(spanText).join(",")}` : ""}${annotation}`];
  });
  return [`${indent(level)}evidence: ${items.join(", ")}`];
}
