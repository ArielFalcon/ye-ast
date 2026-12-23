import { snapshotLine } from "../presentation-context.ts";
import { blockBytes } from "../presentation-sharing.ts";
import type { ResponseMode } from "../presentation.ts";
import { LISTED_ITEMS } from "../render-budget.ts";
import { FileNames, isQualified, named, plainText, spanText, type Draft, type Named } from "./file-names.ts";
import type { Place, Presentation, Qualifier, Row, Section, SectionRole, Words } from "./model.ts";
import { joinLines, lineOf, plural, type ReplyText } from "./reply-text.ts";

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
   * The only entries of the primary list to print: `limit` of them, in reading order, after the first `offset`; a page that
   * starts above a section the mode counts ends before it. Past the first page the rest of the presentation is only
   * counted: the reader has it.
   */
  page?: { offset: number; limit: number };
  /** Continues the primary list at its entry `next`, after `shown` were printed; a list cut by a page or a bound names it. */
  continuation?: (next: number, shown: number) => Continuation | undefined;
}

interface Rendered { lines: Draft[]; end: number; printed: PrintedRow[]; elided: ElidedRows[] }
/** A section with its entries in reading order, and the run of that order a reply prints when no bound cuts it. */
interface Run {
  /** The section without the rows it only counts. */
  section: Section;
  /** Each counted row with the position of the first entry of its file, when a header may state the count. */
  counted: ReadonlyMap<Row, number | undefined>;
  entries: readonly Row[];
  tiers: ReadonlyMap<Row, number>;
  start: number;
  end: number;
  /** The primary list above this section: its entries, and how many of them the reply prints when no bound cuts it. */
  above: { entries: number; shown: number };
  /** `paged`: the run a page asks for, which states its position. `counted`: already given with the first page. */
  form: "listed" | "paged" | "counted";
}
interface Listing extends Run {
  /** The names every file of the presentation would have in one reply: what sizes are compared with. */
  names: FileNames;
  /** The rows of the reply whose label states a signature. */
  signed: ReadonlySet<Row>;
}
interface Context {
  section: Section;
  mode: ResponseMode;
  names: FileNames;
  /** The entries to print; the others only hold the place of the ones under them. */
  shown: ReadonlySet<Row>;
  signed: ReadonlySet<Row>;
  /** What the section's text last named: the file a `:line` belongs to, the evidence `as above` repeats, and whether a count named its list. Its contexts share it. */
  last: { file?: string; evidence?: string; list?: true };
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
const fileDraft = (place: Place): Draft => place.origin === undefined ? [place] : [`@${place.origin} `, place];
const groupKey = (row: Row) => row.place === undefined ? undefined : fileKey(row.place);
const tierOf = (row: Row) => row.tier ?? 0;
/** A row with the entries of the section's list held under it, in print order. */
const entriesOf = (row: Row): readonly Row[] => [row, ...(row.children ?? []).filter((child) => child.entry === true).flatMap(entriesOf)];
const withParts = (row: Row): readonly Row[] => [row, ...(row.children ?? []).flatMap(withParts)];
const qualifierText = ({ name, value }: Qualifier) => value === undefined ? name : `${name} ${plainText(value)}`;
/** Drafts in one line, `separator` between them. */
const separated = (drafts: readonly Draft[], separator: string): Draft => drafts.flatMap((draft, index) => index === 0 ? draft : [separator, ...draft]);

/** The reply text of a presentation in one mode: a pure function of its arguments (RFC-0041 §3.4, §3.5). */
export function write(presentation: Presentation, mode: ResponseMode, options: WriteOptions = {}): Written {
  const listings = listingsOf(presentation, mode, options);
  const stop = stopOf(listings, listings);
  const sections = listings.map((listing, index) => listed(listing, mode, index === stop ? options.continuation : undefined));
  return joined(presentation, sections, continues(options) ? [] : nextLines(presentation));
}

/**
 * The same text within `bound` UTF-8 bytes, filled in role order (RFC-0041 §3.6): the status and one count per section,
 * then the page asked for, the answer entries of tier 0, the upper tiers, the places of the cuts and the context. Every section counts what
 * it leaves out. Undefined when the status and the counts do not fit.
 */
export function writeWithin(presentation: Presentation, mode: ResponseMode, bound: number, options: WriteOptions = {}): Written | undefined {
  const whole = write(presentation, mode, options);
  return Buffer.byteLength(whole.text) <= bound ? whole : fill(presentation, mode, bound, options);
}

/** The section the primary list stops in, when the sections end where `ends` says: the first one with entries left. */
const stopOf = (listings: readonly Run[], ends: readonly { end: number }[]): number => listings.findIndex(({ section, entries }, index) => section.primary === true && ends[index]!.end < entries.length);

const continues = ({ page }: WriteOptions): boolean => page !== undefined && page.offset > 0;

function fill(presentation: Presentation, mode: ResponseMode, bound: number, options: WriteOptions): Written | undefined {
  const listings = listingsOf(presentation, mode, options);
  const names = namesOf(presentation);
  const sections = listings.map((listing) => shorter(renderListing(listing, mode, listing.end), renderListing(listing, mode, listing.start), names));
  const room = (rendered: readonly Rendered[], next: readonly ReplyText[] = []) => {
    const blocks = rendered.map(({ lines }) => lines);
    return bound + 1 - blockBytes(headerLines(presentation)) - blockBytes(next) - names.size(blocks.flat()) - names.firstMentions(blocks);
  };
  if (room(sections) < 0) return undefined;
  const isAfterStop = (index: number) => listings[index]!.section.primary === true && stopOf(listings.slice(0, index), sections) !== -1;
  const grow = (part: SectionRole | "page", endOf: (listing: Listing) => number, next: readonly ReplyText[] = []) => listings.forEach((listing, index) => {
    if ((part === "page" ? listing.form !== "paged" : listing.section.role !== part) || isAfterStop(index)) return;
    const grown = longestWithin((end) => renderListing(listing, mode, end, options.continuation), sections[index]!.end, endOf(listing), (tried) => room(sections.with(index, tried), next) >= 0);
    if (grown !== undefined) sections[index] = grown;
  });
  grow("page", ({ end }) => end);
  const stop = options.page === undefined ? -1 : stopOf(listings, sections);
  const continued = stop === -1 ? undefined : renderListing(listings[stop]!, mode, sections[stop]!.end, options.continuation);
  if (continued !== undefined && room(sections.with(stop, continued)) >= 0) sections[stop] = continued;
  grow("answer", ({ entries, tiers, end }) => Math.min(end, entries.filter((entry) => tiers.get(entry) === 0).length));
  grow("answer", ({ end }) => end);
  const isBare = listings.every(({ section, start }, index) => section.primary !== true || sections[index]!.end <= start);
  if (isBare && options.continuation !== undefined) return fill(presentation, mode, bound, withoutCursor(options));
  grow("completeness", ({ end }) => end);
  const next = !continues(options) && room(sections, nextLines(presentation)) >= 0 ? nextLines(presentation) : [];
  grow("context", ({ end }) => end, next);
  return joined(presentation, sections, next);
}

const withoutCursor = ({ continuation: _continuation, ...options }: WriteOptions): WriteOptions => options;

/** The longest start of a list, past `from` and up to `to` entries, that fits; a list that ends needs no count line, so `to` is tried first. */
function longestWithin(render: (end: number) => Rendered, from: number, to: number, fits: (rendered: Rendered) => boolean): Rendered | undefined {
  if (to <= from) return undefined;
  const all = render(to);
  if (fits(all)) return all;
  let best: Rendered | undefined;
  for (let low = from, high = to, step = 1; high - low > 1;) {
    const end = Math.min(low + step, Math.floor((low + high) / 2));
    const tried = render(end);
    if (fits(tried)) { best = tried; low = end; step *= 2; } else high = end;
  }
  return best;
}

const headerLines = (presentation: Presentation): readonly ReplyText[] => [...presentation.status, ...presentation.snapshots.map(snapshotLine), ...(presentation.narrowing ?? [])].map(lineOf);
const nextLines = (presentation: Presentation): readonly ReplyText[] => (presentation.next ?? []).map(({ cause, step }) => lineOf(`next: ${step} (${cause})`));
const joined = (presentation: Presentation, sections: readonly Rendered[], next: readonly ReplyText[]): Written => ({
  text: joinLines([...headerLines(presentation), ...named(sections.flatMap(({ lines }) => lines), homeOf(presentation)), ...next]),
  printed: sections.flatMap((section) => section.printed),
  elided: sections.flatMap((section) => section.elided),
});

/** The repository of a place that names none: the one the reply reads. */
const homeOf = ({ snapshots }: Presentation): string | undefined => snapshots.length === 1 ? snapshots[0]!.repo : undefined;
const namedIn = (words: Words | undefined): readonly Named[] => words === undefined || typeof words === "string" ? [] : words.filter((part) => typeof part !== "string");
const namesOf = (presentation: Presentation): FileNames => new FileNames(
  presentation.sections.flatMap(({ rows }) => rows.flatMap(withParts)).flatMap((row) => [...(row.place === undefined ? [] : [row.place]), ...namedIn(row.label), ...(row.qualifiers ?? []).flatMap(({ value }) => namedIn(value)), ...(row.evidence ?? [])]),
  homeOf(presentation),
);

const isCounted = ({ counted }: Row, mode: ResponseMode): boolean => counted !== undefined && (counted.in === undefined || counted.in === mode);

/** How many entries of the primary list a page can print; undefined when the presentation has none to page. */
export function primaryCount(presentation: Presentation): number | undefined {
  const primary = presentation.sections.filter((section) => section.primary === true);
  return primary.length === 0 ? undefined : primary.flatMap(({ rows }) => rows).filter(({ counted }) => counted === undefined).flatMap(entriesOf).length;
}

function listingsOf(presentation: Presentation, mode: ResponseMode, options: WriteOptions): Listing[] {
  const { listedItems = LISTED_ITEMS, page } = options;
  const isPaged = (section: Section) => page !== undefined && section.primary === true;
  const isEmptyList = primaryCount(presentation) === 0;
  let listEntries = 0;
  const runs = ROLE_ORDER.flatMap((role) => presentation.sections.filter((section) => section.role === role && (section.rows.length > 0 || (isPaged(section) && isEmptyList)))).map((whole): Run => {
    const section = { ...whole, rows: whole.rows.filter((row) => !isCounted(row, mode)) };
    const tiers = new Map(readingOrder(section).flatMap((row) => entriesOf(row).map((entry) => [entry, tierOf(row)] as const)));
    const entries = [...tiers.keys()];
    const firstOf = new Map(whole.layout === "by-file" ? entries.map((entry, index) => [groupKey(entry), index] as const).reverse() : []);
    const counted = new Map(whole.rows.filter((row) => isCounted(row, mode)).map((row) => [row, row.place === undefined ? undefined : firstOf.get(groupKey(row))]));
    const above = { entries: listEntries, shown: Math.max(0, listEntries - (page?.offset ?? 0)) };
    if (section.primary === true) listEntries += entries.length;
    const run = { section, counted, entries, tiers, above };
    if (isPaged(section)) {
      const within = (position: number) => Math.min(entries.length, Math.max(0, position - above.entries));
      const isCountedInPassing = page!.offset < above.entries && listedEnd(section, tiers, mode, listedItems) < entries.length;
      return { ...run, start: within(page!.offset), end: isCountedInPassing ? 0 : within(page!.offset + page!.limit), form: "paged" };
    }
    if (continues(options)) return { ...run, start: 0, end: 0, form: "counted" };
    return { ...run, start: 0, end: listedEnd(section, tiers, mode, listedItems), form: "listed" };
  });
  const signed = signedRows(runs, mode, listedItems);
  const names = namesOf(presentation);
  const stop = stopOf(runs, runs);
  const isGiven = (run: Run, index: number) => run.form === "paged" && continues(options) && run.start === run.end && index !== stop;
  return runs.map((run, index) => ({ ...run, ...(isGiven(run, index) ? { form: "counted" } : {}), signed, names }));
}

/**
 * The rows whose label states a signature: those of a file that holds another declaration of the same name, always; and,
 * where the section states signatures, the first listed row of each declaration.
 */
function signedRows(runs: readonly Run[], mode: ResponseMode, listedItems: number): ReadonlySet<Row> {
  const stated = new Set<string>();
  return new Set(runs.flatMap(({ section, entries, start, end }) => {
    const named = section.rows.flatMap(withParts).filter((row) => row.signature !== undefined);
    const linesOf = Map.groupBy(named, (row) => `${groupKey(row) ?? ""}\0${row.signature!.names}`);
    const isOverloaded = (row: Row) => linesOf.get(`${groupKey(row) ?? ""}\0${row.signature!.names}`)!.some(({ place }) => place?.line !== row.place?.line);
    const counted = new Set([...entries.slice(0, start), ...entries.slice(end)]);
    const isStating = section.signatures === "always" || (mode === "details" && (section.signatures === undefined || entries.length <= listedItems));
    return named.filter((row) => {
      if (counted.has(row)) return isOverloaded(row);
      const declaration = `${row.place === undefined ? "" : placeKey(row.place)}\0${row.signature!.text}`;
      const isFirst = isStating && !stated.has(declaration);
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

/** How many entries a mode lists: all within the bound; past it, an answer section its tier 0 and, in `summary`, a context section the bound. */
function listedEnd({ role }: Section, tiers: ReadonlyMap<Row, number>, mode: ResponseMode, listedItems: number): number {
  if (role === "completeness" || tiers.size <= listedItems) return tiers.size;
  if (role === "context") return mode === "details" ? tiers.size : listedItems;
  return [...tiers.values()].filter((tier) => tier === 0).length;
}

/** The section as the mode or the page lists it; what the mode would count is printed when counting it is not shorter. */
function listed(listing: Listing, mode: ResponseMode, continuation: WriteOptions["continuation"]): Rendered {
  if (listing.form !== "listed") return renderListing(listing, mode, listing.end, continuation);
  const all = renderListing(listing, mode, listing.entries.length);
  return listing.end === listing.entries.length ? all : shorter(all, renderListing(listing, mode, listing.end), listing.names);
}

const shorter = (literal: Rendered, counted: Rendered, names: FileNames): Rendered => names.size(counted.lines) < names.size(literal.lines) ? counted : literal;

/** The entries of the reading order up to `end`, printed in the mapper's order, and the ones after them counted (W6). */
function renderListing(listing: Listing, mode: ResponseMode, end: number, continuation?: WriteOptions["continuation"]): Rendered {
  const { section, entries, signed, names, start, form } = listing;
  const last: Context["last"] = {};
  if (form === "counted") return { lines: [[countLine(listing, 0, [...listing.counted.keys()], last)]], end: 0, printed: [], elided: [{ section: section.id, rows: entries.length + listing.counted.size }] };
  const inFiles = [...listing.counted].flatMap(([row, first]) => first !== undefined && first >= start && first < end ? [row] : []);
  const aside = [...listing.counted].flatMap(([row, first]) => (first === undefined ? start === 0 : first >= end) ? [row] : []);
  const elided = entries.length - end + inFiles.length + aside.length;
  if (aside.length > 0 && entries.length === 0) return { lines: [[`${section.title}: ${countLine(listing, 0, aside, last)}`]], end, printed: [], elided: [{ section: section.id, rows: elided }] };
  if (section.role === "completeness" && mode === "summary") return countedCauses(section, [...inFiles, ...aside], last);
  const shown = new Set(entries.slice(start, end));
  const stated = (rows: readonly Row[]) => rows.flatMap(entriesOf).filter((entry) => shown.has(entry));
  const bare: Context = { section, mode, names, shown, signed, last, printed: [], shared: new Set() };
  const onTitle = sharedQualifiers([...section.rows, ...inFiles, ...aside], stated(section.rows), bare);
  const context: Context = { ...bare, shared: new Set(onTitle.map(qualifierText)) };
  const position = form !== "paged" ? "" : `, rows ${end > start ? `${start + 1}-${end}` : "0"} of ${entries.length}`;
  const groups = section.layout === "by-file" ? [...Map.groupBy(section.rows, groupKey)] : [[undefined, section.rows] as const];
  const lines: Draft[] = [[`${section.title}${position}`, ...eachDraft(onTitle, context), ":"], ...groups.flatMap(([group, members]) => {
    if (group === undefined) return sequence(members, 1, context);
    const inGroup = stated(members);
    if (inGroup.length === 0) return [];
    const beside = inFiles.filter((row) => groupKey(row) === group);
    const onHeader = sharedQualifiers([...members, ...beside], inGroup, context);
    context.last.file = group;
    return [[indent(1), ...fileDraft(members[0]!.place!), ...eachDraft(onHeader, context)], ...sequence(members, 2, { ...context, shared: new Set([...onTitle, ...onHeader].map(qualifierText)) }, group), ...countUnder(beside, 2, context)];
  })];
  if (end === entries.length && aside.length === 0) return { lines, end, printed: context.printed, elided: elided === 0 ? [] : [{ section: section.id, rows: elided }] };
  const given = listing.above.shown + end - start;
  const next = section.primary === true && given > 0 && end < entries.length ? continuation?.(listing.above.entries + end, given) : undefined;
  lines.push([`${indent(1)}${countLine(listing, end, aside, last)}${next === undefined ? "" : `; page.limit ${next.limit}, page.cursor ${next.cursor}`}`]);
  return { lines, end, printed: context.printed, elided: [{ section: section.id, rows: elided }] };
}

/** The entries of a section after its first `end`, as one count, by cause for the cuts and by tier when any is above 0, and the rows `beside` them. */
function countLine({ section, entries, tiers, form }: Listing, end: number, beside: readonly Row[], last: Context["last"]): string {
  const left = entries.slice(end);
  const breakdown = section.role === "completeness" ? causeCounts(left) : tierCounts(left.map((entry) => tiers.get(entry)!));
  const isWhole = form === "counted";
  const more = left.length + (isWhole ? beside.length : 0);
  const counts = [
    ...(more === 0 ? [] : [`+${more} more${section.unit === undefined ? "" : ` ${section.unit}`}${breakdown.length === 0 ? "" : ` (${breakdown.join(", ")})`}`]),
    ...(isWhole ? [] : countsOf(beside)),
  ];
  return `${counts.join(", ")}${listName(section, last)}`;
}

/** Counted rows by what they are counted as. */
const countsOf = (rows: readonly Row[]): readonly string[] => [...Map.groupBy(rows, (row) => row.counted!.as)].map(([as, ofKind]) => `+${ofKind.length} ${as}`);

/** The list of `answer.json` that holds the rows a section counts, which its first count names. */
function listName({ id }: Section, last: Context["last"]): string {
  if (last.list === true) return "";
  last.list = true;
  return `: answer.json ${id}`;
}

/** The count of the rows that belong to the file or the row above it. */
const countUnder = (rows: readonly Row[], level: number, { section, last }: Context): readonly Draft[] =>
  rows.length === 0 ? [] : [[`${indent(level)}${countsOf(rows).join(", ")}${listName(section, last)}`]];

/**
 * The qualifiers to state once for the `printed` entries (W5): the ones every entry of `members` states, counted ones
 * included, so the shared statement is true wherever it is read; none when that is not shorter.
 */
function sharedQualifiers(members: readonly Row[], printed: readonly Row[], context: Context): readonly Qualifier[] {
  const [first, ...others] = members.flatMap(entriesOf);
  const stated = others.map((row) => new Set((row.qualifiers ?? []).map(qualifierText)));
  const common = first === undefined || others.length === 0 ? [] : [...new Map((first.qualifiers ?? []).map((qualifier) => [qualifierText(qualifier), qualifier]))].filter(([text]) => !context.shared.has(text) && stated.every((texts) => texts.has(text)));
  if (common.length === 0) return [];
  const apart = { ...context, last: {} };
  const facts = (shared: ReadonlySet<string>) => printed.map((row) => factsDraft(row, { ...apart, shared }));
  const qualifiers = common.map(([, qualifier]) => qualifier);
  const once = facts(new Set([...context.shared, ...common.map(([text]) => text)]));
  return context.names.size([[...eachDraft(qualifiers, apart), ...once.flat()]]) < context.names.size([facts(context.shared).flat()]) ? qualifiers : [];
}

const eachDraft = (shared: readonly Qualifier[], context: Context): Draft => shared.length === 0 ? [] : [" (each ", ...separated(shared.map((qualifier) => qualifierDraft(qualifier, context)), ", "), ")"];
const qualifierDraft = ({ name, value }: Qualifier, { last }: Context): Draft => value === undefined ? [name] : [`${name} `, ...wordsDraft(value, last)];

/** A text with its files as the writer names them, each one then the file the text named last. */
const wordsDraft = (words: Words, last: Context["last"]): Draft => typeof words === "string" ? [words] : words.flatMap((part) => typeof part === "string" || isQualified(part) ? part : locatedDraft([part], last));

function tierCounts(tiers: readonly number[]): readonly string[] {
  if (tiers.every((tier) => tier === 0)) return [];
  return [...Map.groupBy(tiers, (tier) => tier)].toSorted(([a], [b]) => a - b).map(([tier, ofTier]) => `tier ${tier}: ${ofTier.length}`);
}

/** The rows of a completeness list by cause, with the places they stopped at where some stopped at more than one. */
const causeCounts = (rows: readonly Row[]): readonly string[] =>
  [...Map.groupBy(rows, (row) => plainText(row.label))].map(([label, ofLabel]) => {
    const places = ofLabel.flatMap(({ children = [] }) => children.filter(({ place }) => place?.line !== undefined)).length;
    return `${ofLabel.length === 1 ? "" : `${ofLabel.length} `}${label}${places > ofLabel.length ? ` at ${places} places` : ""}`;
  });

function countedCauses(section: Section, beside: readonly Row[], last: Context["last"]): Rendered {
  const counts = beside.length === 0 ? [] : [`${countsOf(beside).join(", ")}${listName(section, last)}`];
  return {
    lines: [`${section.title}:`, ...[...causeCounts(section.rows), ...counts].map((line) => `${indent(1)}${line}`)].map((line) => [line]),
    end: section.rows.length,
    printed: section.rows.map((row) => ({ section: section.id, key: row.key })),
    elided: beside.length === 0 ? [] : [{ section: section.id, rows: beside.length }],
  };
}

/** Rows of one level in order, written as they are read, so each place can lean on what the text above it named. */
const sequence = (rows: readonly Row[], level: number, context: Context, group?: string): readonly Draft[] => rows.flatMap((row) => block(row, level, context, group));

/** A row's own line, evidence and count of parts, absent when it is an entry left out, and the lines under it: the parts of a printed row and its shown entries. */
function block(row: Row, level: number, context: Context, group?: string): readonly Draft[] {
  const stated = isPart(row, context) || context.shown.has(row);
  const children = row.children === undefined || !(context.mode === "details" || row.childrenAreAnswer === true) ? [] : row.children.filter((child) => child.entry === true || stated);
  const isBeside = (child: Row) => child.entry !== true && isCounted(child, context.mode);
  const own = stated ? [headLine(row, level, context, group), ...evidenceLines(row, level + 1, context), ...countUnder(children.filter(isBeside), level + 1, context)] : [];
  return children.length === 0 ? own : [...own, ...sequence(children.filter((child) => !isBeside(child)), level + 1, { ...context, nested: true }, group)];
}

function headLine(row: Row, level: number, context: Context, group: string | undefined): Draft {
  context.printed.push({ section: context.section.id, key: row.key });
  const place = placeDraft(row.place, context, group);
  const label = wordsDraft(context.signed.has(row) ? row.signature!.label : row.label, context.last);
  return [`${indent(level)}${row.number === undefined ? "" : `${row.number}. `}`, ...place, ...(place.length === 0 || label[0] === "" ? [] : [" "]), ...label, ...factsDraft(row, context)];
}

const isPart = (row: Row, context: Context) => context.nested === true && row.entry !== true;

/** Whether the places that prove a row are listed under it: the ones of a `context` row are only counted. */
const listsEvidence = ({ mode, section }: Context): boolean => mode === "details" && section.role !== "context";

/** What a row states about itself in parentheses: its qualifiers but the shared ones and, where they are not listed, how many places prove it. */
function factsDraft(row: Row, context: Context): Draft {
  const { shared } = context;
  const own = listsEvidence(context) ? [] : evidenceNews(row);
  const facts = [...(row.qualifiers ?? []).filter((qualifier) => isPart(row, context) || !shared.has(qualifierText(qualifier))).map((qualifier) => qualifierDraft(qualifier, context)), ...(own.length === 0 ? [] : [[plural(own.length, "place")]])];
  return facts.length === 0 ? [] : [" (", ...separated(facts, ", "), ")"];
}

/** A place as its row prints it: its span alone under the header of its file, `:line` where the text last named its file, and with its file elsewhere. */
function placeDraft(place: Place | undefined, { last }: Context, group: string | undefined): Draft {
  if (place === undefined) { delete last.file; return []; }
  const file = fileKey(place);
  if (file !== group) return locatedDraft([place], last);
  if (place.line === undefined) return [];
  last.file = file;
  return [spanText(place)];
}

/** Places of one file, which is named unless the text named it last. */
function locatedDraft(places: readonly Place[], last: Context["last"]): Draft {
  const [first] = places;
  const file = fileKey(first!);
  const isNamed = last.file === file && first!.line !== undefined;
  last.file = file;
  return [...(isNamed ? [] : fileDraft(first!)), ...(first!.line === undefined ? [] : [`:${places.map(spanText).join(",")}`])];
}

/** The evidence places that say something the row's own place does not. */
function evidenceNews(row: Row): readonly Place[] {
  const own = row.place === undefined ? undefined : placeKey(locationOf(row.place));
  return evidenceOf(row).filter((place) => placeKey(place) !== own);
}

/** The listed evidence of a row; the list the text printed last is not printed again (W4). */
function evidenceLines(row: Row, level: number, context: Context): readonly Draft[] {
  const { names, last } = context;
  const news = listsEvidence(context) ? evidenceNews(row) : [];
  if (news.length === 0) return [];
  const evidence = news.map(placeKey).join("\0");
  const after = { ...last };
  const groups = [...Map.groupBy(news, (place) => `${fileKey(place)}\0${place.line === undefined}\0${annotationText(place)}`).values()];
  const listed: Draft = [`${indent(level)}evidence: `, ...separated(groups.map((places) => [...locatedDraft(places, after), annotationText(places[0]!)]), ", ")];
  const again: Draft = [`${indent(level)}evidence: as above`];
  if (last.evidence === evidence && names.size([again]) < names.size([listed])) return [again];
  Object.assign(last, after, { evidence });
  return [listed];
}
