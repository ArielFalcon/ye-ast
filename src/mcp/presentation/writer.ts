import { snapshotLine } from "../presentation-context.ts";
import { blockBytes, preferShorterText, shareExactContext } from "../presentation-sharing.ts";
import type { ResponseMode } from "../presentation.ts";
import { LISTED_ITEMS } from "../render-budget.ts";
import type { Place, Presentation, Qualifier, Row, Section, SectionRole } from "./model.ts";
import { joinLines, lineOf, type ReplyText } from "./reply-text.ts";

export interface PrintedRow { section: string; key: string }
export interface ElidedRows { section: string; rows: number }
export interface Written {
  text: ReplyText;
  /** The rows the text states, in print order; a counted completeness line states every row it groups. */
  printed: readonly PrintedRow[];
  elided: readonly ElidedRows[];
}
/** The cursor that continues a list, and the page limit it was issued for. */
export interface Continuation { limit: number; cursor: string }
export interface WriteOptions {
  /** The most rows `summary` names one by one in a section; defaults to `LISTED_ITEMS`. */
  listedItems?: number;
  /**
   * The only entries of the primary section to print: `limit` of them, in reading order, after the first `offset`. Past
   * the first page the rest of the presentation is only counted: the reader has it.
   */
  page?: { offset: number; limit: number };
  /** Continues the primary section at its entry `next`, after `shown` were printed; a list cut by a page or a bound names it. */
  continuation?: (next: number, shown: number) => Continuation | undefined;
}

interface Rendered { lines: ReplyText[]; end: number; printed: PrintedRow[]; elided: ElidedRows[] }
/** A section with its entries in reading order, and the run of that order a reply prints when no bound cuts it. */
interface Run {
  section: Section;
  entries: readonly Row[];
  tiers: ReadonlyMap<Row, number>;
  start: number;
  end: number;
  /** `paged`: the run a page asks for, which states its position. `counted`: already given with the first page. */
  form: "listed" | "paged" | "counted";
}
interface Listing extends Run {
  /** The rows of the reply whose label states a signature. */
  signed: ReadonlySet<Row>;
}
interface Context {
  section: Section;
  mode: ResponseMode;
  /** The entries to print; the others only hold the place of the ones under them. */
  shown: ReadonlySet<Row>;
  signed: ReadonlySet<Row>;
  /** The file the last printed place named; the contexts of one section share it. */
  previous: { file?: string };
  printed: PrintedRow[];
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
const withParts = (row: Row): readonly Row[] => [row, ...(row.children ?? []).flatMap(withParts)];
const qualifierText = ({ name, value }: Qualifier) => value === undefined ? name : `${name} ${value}`;
const eachText = (shared: readonly string[]) => shared.length === 0 ? "" : ` (each ${shared.join(", ")})`;
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** The reply text of a presentation in one mode: a pure function of its arguments (RFC-0041 §3.4, §3.5). */
export function write(presentation: Presentation, mode: ResponseMode, options: WriteOptions = {}): Written {
  const sections = listingsOf(presentation, mode, options).map((listing) => listed(listing, mode, options));
  return joined([headerLines(presentation), ...sections.map(({ lines }) => lines), continues(options) ? [] : nextLines(presentation)], sections);
}

/**
 * The same text within `bound` UTF-8 bytes, filled in role order (RFC-0041 §3.6): the status and one count per section,
 * then the answer entries of tier 0, the upper tiers, the places of the cuts and the context. Every section counts what
 * it leaves out. Undefined when the status and the counts do not fit.
 */
export function writeWithin(presentation: Presentation, mode: ResponseMode, bound: number, options: WriteOptions = {}): Written | undefined {
  const whole = write(presentation, mode, options);
  if (Buffer.byteLength(whole.text) <= bound) return whole;
  const filled = fill(presentation, mode, bound, options);
  const primary = presentation.sections.find((section) => section.primary === true);
  const barePrimary = filled !== undefined && primary !== undefined && !filled.printed.some(({ section }) => section === primary.id);
  return barePrimary && options.continuation !== undefined ? fill(presentation, mode, bound, { ...options, continuation: () => undefined }) : filled;
}

const continues = ({ page }: WriteOptions): boolean => page !== undefined && page.offset > 0;

function fill(presentation: Presentation, mode: ResponseMode, bound: number, options: WriteOptions): Written | undefined {
  const listings = listingsOf(presentation, mode, options);
  const sections = listings.map((listing) => shorter(renderListing(listing, mode, listing.end), renderListing(listing, mode, listing.start)));
  const header = headerLines(presentation);
  let room = bound + 1 - blockBytes(header) - sections.reduce((total, { lines }) => total + blockBytes(lines), 0);
  if (room < 0) return undefined;
  const grow = (role: SectionRole, endOf: (listing: Listing) => number) => listings.forEach((listing, index) => {
    if (listing.section.role !== role) return;
    const held = blockBytes(sections[index]!.lines);
    const grown = longestWithin((end) => renderListing(listing, mode, end, options.continuation), sections[index]!.end, endOf(listing), room + held);
    if (grown === undefined) return;
    room += held - blockBytes(grown.lines);
    sections[index] = grown;
  });
  grow("answer", ({ entries, tiers, end, form }) => form === "paged" ? end : Math.min(end, entries.filter((entry) => tiers.get(entry) === 0).length));
  grow("answer", ({ end }) => end);
  grow("completeness", ({ end }) => end);
  const next = !continues(options) && blockBytes(nextLines(presentation)) <= room ? nextLines(presentation) : [];
  room -= blockBytes(next);
  grow("context", ({ end }) => end);
  return joined([header, ...sections.map(({ lines }) => lines), next], sections);
}

/** The longest start of a list, past `from` and up to `to` entries, that fits; a list that ends needs no count line, so `to` is tried first. */
function longestWithin(render: (end: number) => Rendered, from: number, to: number, bytes: number): Rendered | undefined {
  if (to <= from) return undefined;
  const all = render(to);
  if (blockBytes(all.lines) <= bytes) return all;
  let best: Rendered | undefined;
  for (let low = from, high = to, step = 1; high - low > 1;) {
    const end = Math.min(low + step, Math.floor((low + high) / 2));
    const tried = render(end);
    if (blockBytes(tried.lines) <= bytes) { best = tried; low = end; step *= 2; } else high = end;
  }
  return best;
}

const headerLines = (presentation: Presentation): readonly ReplyText[] => [...presentation.status, ...presentation.snapshots.map(snapshotLine), ...(presentation.narrowing ?? [])].map(lineOf);
const nextLines = (presentation: Presentation): readonly ReplyText[] => (presentation.next ?? []).map(({ cause, step }) => lineOf(`next: ${step} (${cause})`));
const joined = (blocks: readonly (readonly ReplyText[])[], sections: readonly Rendered[]): Written => ({
  text: joinLines(blocks.flat()),
  printed: sections.flatMap((section) => section.printed),
  elided: sections.flatMap((section) => section.elided),
});

/** How many entries the primary section holds; undefined when the presentation has none to page. */
export function primaryCount(presentation: Presentation): number | undefined {
  return presentation.sections.find((section) => section.primary === true)?.rows.flatMap(entriesOf).length;
}

function listingsOf(presentation: Presentation, mode: ResponseMode, options: WriteOptions): Listing[] {
  const { listedItems = LISTED_ITEMS, page } = options;
  const isPaged = (section: Section) => page !== undefined && section.primary === true;
  const runs = ROLE_ORDER.flatMap((role) => presentation.sections.filter((section) => section.role === role && (section.rows.length > 0 || isPaged(section)))).map((section): Run => {
    const tiers = new Map(readingOrder(section).flatMap((row) => entriesOf(row).map((entry) => [entry, tierOf(row)] as const)));
    const entries = [...tiers.keys()];
    if (isPaged(section)) return { section, entries, tiers, start: page!.offset, end: Math.min(entries.length, page!.offset + page!.limit), form: "paged" };
    if (continues(options)) return { section, entries, tiers, start: 0, end: 0, form: "counted" };
    return { section, entries, tiers, start: 0, end: mode === "details" ? entries.length : summaryEnd(section, tiers, listedItems), form: "listed" };
  });
  const signed = signedRows(runs, mode);
  return runs.map((run) => ({ ...run, signed }));
}

/**
 * The rows whose label states a signature: those of a file that holds another declaration of the same name, always; and in
 * `details`, and where declarations are what was asked, the first listed row of each declaration.
 */
function signedRows(runs: readonly Run[], mode: ResponseMode): ReadonlySet<Row> {
  const stated = new Set<string>();
  return new Set(runs.flatMap(({ section, entries, start, end }) => {
    const named = section.rows.flatMap(withParts).filter((row) => row.signature !== undefined);
    const linesOf = Map.groupBy(named, (row) => `${groupKey(row) ?? ""}\0${row.signature!.names}`);
    const isOverloaded = (row: Row) => linesOf.get(`${groupKey(row) ?? ""}\0${row.signature!.names}`)!.some(({ place }) => place?.line !== row.place?.line);
    const counted = new Set([...entries.slice(0, start), ...entries.slice(end)]);
    return named.filter((row) => {
      if (counted.has(row)) return isOverloaded(row);
      const declaration = `${row.place === undefined ? "" : placeKey(row.place)}\0${row.signature!.text}`;
      const isFirst = (mode === "details" || section.signatures === true) && !stated.has(declaration);
      if (isFirst) stated.add(declaration);
      return isFirst || isOverloaded(row);
    });
  }));
}

/** The order a section is read in when part of it is counted: by tier, and within a tier as the layout prints it. */
function readingOrder({ rows, layout }: Section): readonly Row[] {
  const tiers = [...Map.groupBy(rows, tierOf)].toSorted(([a], [b]) => a - b);
  return tiers.flatMap(([, ofTier]) => layout === "by-file" ? [...Map.groupBy(ofTier, groupKey).values()].flat() : ofTier);
}

/** How many entries `summary` lists: all within the bound; past it, a context section the bound and an answer section its tier 0. */
function summaryEnd({ role }: Section, tiers: ReadonlyMap<Row, number>, listedItems: number): number {
  if (role === "completeness" || tiers.size <= listedItems) return tiers.size;
  return role === "context" ? listedItems : [...tiers.values()].filter((tier) => tier === 0).length;
}

/** The section as the mode or the page lists it; what the mode would count is printed when counting it is not shorter. */
function listed(listing: Listing, mode: ResponseMode, { continuation }: WriteOptions): Rendered {
  if (listing.form !== "listed") return renderListing(listing, mode, listing.end, continuation);
  const all = renderListing(listing, mode, listing.entries.length);
  return listing.end === listing.entries.length ? all : shorter(all, renderListing(listing, mode, listing.end));
}

const shorter = (literal: Rendered, counted: Rendered): Rendered => preferShorterText(literal.lines.join("\n"), counted.lines.join("\n")) === literal.lines.join("\n") ? literal : counted;

/** The entries of the reading order up to `end`, printed in the mapper's order, and the ones after them counted (W6). */
function renderListing(listing: Listing, mode: ResponseMode, end: number, continuation?: WriteOptions["continuation"]): Rendered {
  const { section, entries, signed, start, form } = listing;
  if (form === "counted") return { lines: [lineOf(countLine(listing, 0))], end: 0, printed: [], elided: [{ section: section.id, rows: entries.length }] };
  if (section.role === "completeness" && mode === "summary") return countedCauses(section);
  const shown = new Set(entries.slice(start, end));
  const stated = (rows: readonly Row[]) => rows.flatMap(entriesOf).filter((entry) => shown.has(entry));
  const bare: Context = { section, mode, shown, signed, previous: {}, printed: [], shared: new Set() };
  const onTitle = sharedQualifiers(section.rows, stated(section.rows), bare);
  const context: Context = { ...bare, shared: new Set(onTitle) };
  const position = form !== "paged" ? "" : `, rows ${end > start ? `${start + 1}-${end}` : "0"} of ${entries.length}`;
  const lines = [lineOf(`${section.title}${position}${eachText(onTitle)}:`)];
  if (section.layout === "by-file") {
    for (const [group, members] of Map.groupBy(section.rows, groupKey)) {
      const inGroup = stated(members);
      if (inGroup.length === 0) continue;
      const onHeader = group === undefined ? [] : sharedQualifiers(members, inGroup, context);
      if (group !== undefined) lines.push(lineOf(`${indent(1)}${fileText(members[0]!.place!)}${eachText(onHeader)}`));
      lines.push(...sequence(members, group === undefined ? 1 : 2, { ...context, shared: new Set([...onTitle, ...onHeader]) }, group));
    }
  } else lines.push(...sequence(section.rows, 1, context));
  if (end === entries.length) return { lines, end, printed: context.printed, elided: [] };
  const next = section.primary === true && end > start ? continuation?.(end, end - start) : undefined;
  lines.push(lineOf(`${indent(1)}${countLine(listing, end)}${next === undefined ? "" : `; page.limit ${next.limit}, page.cursor ${next.cursor}`}`));
  return { lines, end, printed: context.printed, elided: [{ section: section.id, rows: entries.length - end }] };
}

/** The entries of a section after its first `end`, as one count: by cause for the cuts, by tier when any is above 0. */
function countLine({ section, entries, tiers }: Listing, end: number): string {
  const counted = entries.slice(end);
  const breakdown = section.role === "completeness" ? causeCounts(counted) : tierCounts(counted.map((entry) => tiers.get(entry)!));
  return `+${counted.length} more${breakdown.length === 0 ? "" : ` (${breakdown.join(", ")})`}: answer.json ${section.id}`;
}

/**
 * The qualifiers to state once for the `printed` entries (W5): the ones every entry of `members` states, counted ones
 * included, so the shared statement is true wherever it is read; none when that is not shorter.
 */
function sharedQualifiers(members: readonly Row[], printed: readonly Row[], context: Context): readonly string[] {
  const [first, ...others] = members.flatMap(entriesOf).map((row) => new Set((row.qualifiers ?? []).map(qualifierText)));
  const common = first === undefined || others.length === 0 ? [] : [...first].filter((text) => !context.shared.has(text) && others.every((stated) => stated.has(text)));
  if (common.length === 0) return [];
  const facts = (shared: ReadonlySet<string>) => printed.map((row) => factsText(row, { ...context, shared })).join("");
  const once = `${eachText(common)}${facts(new Set([...context.shared, ...common]))}`;
  return preferShorterText(facts(context.shared), once) === once ? common : [];
}

function tierCounts(tiers: readonly number[]): readonly string[] {
  if (tiers.every((tier) => tier === 0)) return [];
  return [...Map.groupBy(tiers, (tier) => tier)].toSorted(([a], [b]) => a - b).map(([tier, ofTier]) => `tier ${tier}: ${ofTier.length}`);
}

const causeCounts = (rows: readonly Row[]): readonly string[] =>
  [...Map.groupBy(rows, (row) => row.label)].map(([label, ofLabel]) => `${ofLabel.length === 1 ? "" : `${ofLabel.length} `}${label}`);

function countedCauses(section: Section): Rendered {
  return {
    lines: [`${section.title}:`, ...causeCounts(section.rows).map((cause) => `${indent(1)}${cause}`)].map(lineOf),
    end: section.rows.length,
    printed: section.rows.map((row) => ({ section: section.id, key: row.key })),
    elided: [],
  };
}

/** Rows of one level in order; in `details`, consecutive rows with equal evidence state it once (W4). */
function sequence(rows: readonly Row[], level: number, context: Context, group?: string): ReplyText[] {
  const blocks = rows.map((row) => block(row, level, context, group));
  if (context.mode === "summary") return blocks.flatMap(({ head, rest }) => [...head, ...rest]);
  const evidence = rows.map((row, index) => blocks[index]!.head.length === 0 ? [] : evidenceOf(row));
  const sharing = shareExactContext(evidence, (places) => places);
  const lines: ReplyText[] = [];
  for (let start = 0; start < rows.length;) {
    let end = start + 1;
    while (end < rows.length && sharing.rows[end]!.contextIndex === sharing.rows[start]!.contextIndex) end++;
    const run = rows.slice(start, end);
    const literal = run.flatMap((row, offset) => [...blocks[start + offset]!.head, ...evidenceLines(evidence[start + offset], row.place, level + 1), ...blocks[start + offset]!.rest]);
    const evidenceKeys = new Set(evidence[start]!.map(placeKey));
    const shareable = run.length > 1 && run.every((row) => row.place === undefined || !evidenceKeys.has(placeKey(locationOf(row.place))));
    const shared = [...run.flatMap((_, offset) => [...blocks[start + offset]!.head, ...blocks[start + offset]!.rest]), ...evidenceLines(evidence[start], undefined, level + 1)];
    lines.push(...(shareable && preferShorterText(literal.join("\n"), shared.join("\n")) !== literal.join("\n") ? shared : literal));
    start = end;
  }
  return lines;
}

/** A row's own line, absent when it is an entry left out, and the lines under it: the parts of a printed row and its shown entries. */
function block(row: Row, level: number, context: Context, group?: string): { head: readonly ReplyText[]; rest: readonly ReplyText[] } {
  const stated = isPart(row, context) || context.shown.has(row);
  const children = row.children === undefined || !(context.mode === "details" || row.childrenAreAnswer === true) ? [] : row.children.filter((child) => child.entry === true || stated);
  const head = stated ? [headLine(row, level, context, group)] : [];
  return { head, rest: children.length === 0 ? [] : sequence(children, level + 1, { ...context, nested: true }, group) };
}

function headLine(row: Row, level: number, context: Context, group: string | undefined): ReplyText {
  context.printed.push({ section: context.section.id, key: row.key });
  const place = placeText(row.place, context, group);
  return lineOf(`${indent(level)}${row.number === undefined ? "" : `${row.number}. `}${place === "" ? "" : `${place} `}${context.signed.has(row) ? row.signature!.label : row.label}${factsText(row, context)}`);
}

const isPart = (row: Row, context: Context) => context.nested === true && row.entry !== true;

/** What a row states about itself in parentheses: its qualifiers but the shared ones and, in `summary`, how many places prove it. */
function factsText(row: Row, context: Context): string {
  const { mode, shared } = context;
  const own = mode === "details" ? [] : evidenceOf(row).filter((evidence) => row.place === undefined || placeKey(evidence) !== placeKey(locationOf(row.place)));
  const facts = [...(row.qualifiers ?? []).map(qualifierText).filter((text) => isPart(row, context) || !shared.has(text)), ...(own.length === 0 ? [] : [plural(own.length, "place")])];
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
function evidenceLines(evidence: readonly Place[] | undefined, owner: Place | undefined, level: number): ReplyText[] {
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
  return [lineOf(`${indent(level)}evidence: ${items.join(", ")}`)];
}
