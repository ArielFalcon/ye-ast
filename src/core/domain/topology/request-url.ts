import type { Evidence } from "../shared/fact.ts";
import type { SummaryCause } from "./call-site-diagnostic.ts";
import { afterOrigin, callUrl, literalText, RUN_TIME_HOLE, type TemplateSegment } from "./path-template.ts";

/** Ordered URL-expression knowledge; text after an unknown value is not necessarily a route path. */
export type RequestUrlPart =
  | { kind: "text"; text: string }
  | { kind: "runtime"; encoded?: true }
  | { kind: "unknown"; cause: SummaryCause; evidence: readonly Evidence[] };

export function compactRequestUrl(parts: readonly RequestUrlPart[]): RequestUrlPart[] {
  const found: RequestUrlPart[] = [];
  for (const part of parts) {
    if (part.kind === "text" && part.text === "") continue;
    const previous = found.at(-1);
    if (part.kind === "text" && previous?.kind === "text") found[found.length - 1] = { kind: "text", text: previous.text + part.text };
    else found.push(part);
  }
  return found;
}

/**
 * The path a URL states after a base it does not decide: the base is its only undecided value, and the text after it
 * starts a path segment, read as every call URL is (without its query or fragment). Run-time values are holes; any
 * other shape states no route.
 */
export function routeAfterUndecidedBase(parts: readonly RequestUrlPart[]): string | undefined {
  const [base, first, ...rest] = compactRequestUrl(parts);
  if (base?.kind !== "unknown" || first?.kind !== "text" || !first.text.startsWith("/") || first.text.startsWith("//")) return undefined;
  if (rest.some((part) => part.kind === "unknown")) return undefined;
  return callUrl([first, ...rest].map((part) => (part.kind === "text" ? part.text : RUN_TIME_HOLE)).join("")).path;
}

/**
 * What an address states of the URL it writes, in order: a text that stands in its path as written, or a gap, a value
 * that may be any text. A gap a slash closes on both sides opens no query, and neither does the base an address starts with.
 */
export type StatedPiece = { kind: "text"; text: string } | { kind: "gap"; opensQuery: boolean };

const DOT_SEGMENT = /(?:^|\/)\.\.?(?:\/|$)/;
const ESCAPE = /%[0-9a-f]{2}/i;

/**
 * The path of the URL an address writes, up to a query it states. What the sender or the server rewrites before a route
 * is matched is not stated: an escape is a gap, the parameters of a segment are left out, and an address with a dot
 * segment is one gap.
 */
export function statedAddress(parts: readonly RequestUrlPart[]): StatedPiece[] {
  const pieces: (string | undefined)[] = [];
  const add = (piece: string | undefined): void => {
    const last = pieces.at(-1);
    if (piece !== undefined && last !== undefined) pieces[pieces.length - 1] = last + piece;
    else if (piece === undefined ? pieces.length === 0 || last !== undefined : piece !== "") pieces.push(piece);
  };
  for (const [index, part] of compactRequestUrl(parts).entries()) {
    if (part.kind !== "text") {
      add(undefined);
      continue;
    }
    if (DOT_SEGMENT.test(part.text)) return [{ kind: "gap", opensQuery: true }];
    const own = index === 0 ? fromRoot(part.text) : part.text;
    const text = own.split(/[?#]/)[0]!;
    for (const [at, run] of text.replaceAll(/;[^/]*/g, "").split(ESCAPE).entries()) {
      if (at > 0) add(undefined);
      add(run.replaceAll(/\/+/g, "/"));
    }
    if (text !== own) break;
  }
  return pieces.map((piece, index) => {
    if (piece !== undefined) return { kind: "text", text: piece };
    return { kind: "gap", opensQuery: index > 0 && !(pieces[index - 1]!.endsWith("/") && pieces[index + 1]?.startsWith("/") === true) };
  });
}

/** A text an address starts with, as a path from the root: after the origin it names, and with the slash a relative one leaves out. */
function fromRoot(text: string): string {
  const rest = afterOrigin(text);
  return rest === "" || rest !== text || rest.startsWith("/") ? rest : `/${rest}`;
}

/** The whole segments the first text of an address states, each with the place of its slash in the text; one glued to a gap is no whole segment. */
function leadingSegments(pieces: readonly StatedPiece[]): { text: string; at: number }[] {
  const index = pieces[0]?.kind === "gap" ? 1 : 0;
  const first = pieces[index];
  if (first?.kind !== "text") return [];
  const closed = index === pieces.length - 1 ? `${first.text}/` : first.text;
  return [...closed.matchAll(/\/([^/]+)(?=\/)/g)].map((match) => ({ text: match[1]!, at: match.index }));
}

/** What one step of a route's path takes of a URL: the character it writes, some text of one segment, or any rest of the path. */
type RouteStep = string | "segment" | "rest";

const SEGMENT = "segment", REST = "rest";

function stepsOf(path: readonly TemplateSegment[]): RouteStep[] {
  return path.flatMap((segment): RouteStep[] => {
    if (segment.kind === "any-tail") return [REST];
    if (segment.kind === "any-segment") return ["/", SEGMENT];
    return ["/", ...segment.parts.flatMap((part): RouteStep[] => (part.kind === "text" ? [...part.text] : [SEGMENT]))];
  });
}

/** What a path writes before each of its segments, a value of any text as a hole, and the step it leaves off at. */
function leadsOf(path: readonly TemplateSegment[]): { text: string; step: number }[] {
  return path.map((_, index) => ({ text: textOf(path.slice(0, index)), step: stepsOf(path.slice(0, index)).length }));
}

const textOf = (path: readonly TemplateSegment[]): string => path.map((segment) => `/${literalText(segment) ?? RUN_TIME_HOLE}`).join("");

/**
 * Whether some values of the gaps make the URL an address writes one that `path` answers. One address reaches a
 * repository in one way, which `served`, every path of the repository, tells: the shortest start of the address that
 * leaves a text the repository serves is a prefix it is deployed under, and what it serves before that text is what the
 * address leaves out or its base holds. Where it serves none of the address, any part of it may be the prefix. `behind`
 * are the first segments a gateway removes on the way to the repository.
 */
export function mayAnswer(pieces: readonly StatedPiece[], path: readonly TemplateSegment[], served: readonly (readonly TemplateSegment[])[], behind: ReadonlySet<string>): boolean {
  const steps = stepsOf(path);
  const leads = leadsOf(path);
  const written = pieces.flatMap((piece): (string | { opensQuery: boolean })[] => (piece.kind === "gap" ? [piece] : [...piece.text]));
  const base = pieces[0]?.kind === "gap" ? 1 : 0;
  const segments = leadingSegments(pieces);
  const from = (at: number, allowed: (lead: string) => boolean = () => true): State[] => leads.filter(({ text }) => allowed(text)).map(({ step }): State => [at, step, false]);

  const removed = segments.findIndex((_, cut) => served.some((one) => placesOf(one, segments.slice(cut)).length > 0));
  if (removed === -1) {
    const anywhere = base === 0 ? [] : [...steps, undefined].flatMap((_, step): State[] => [[base, step, false], [base, step, true]]);
    return meets(written, steps, [...anywhere, ...[...written.keys()].flatMap((at) => from(at))]);
  }
  const left = segments.slice(removed);
  const before = new Set(served.flatMap((one) => placesOf(one, left).map((place) => textOf(one.slice(0, place)))).filter((text) => base === 1 || !text.includes(RUN_TIME_HOLE)));
  const [first, second] = segments;
  const past = behind.has(first!.text) ? from(base + (second?.at ?? first!.at + first!.text.length + 1)) : [];
  return meets(written, steps, [...from(base + left[0]!.at, (lead) => before.has(lead)), ...past]);
}

/** Where a path writes consecutive segments. */
function placesOf(path: readonly TemplateSegment[], segments: readonly { text: string }[]): number[] {
  const texts = path.map(literalText);
  return texts.flatMap((_, place) => (segments.every(({ text }, index) => texts[place + index] === text) ? [place] : []));
}

/** How far a URL was written and how far the route took it: the pieces written, the steps taken, and whether the current one has taken a character. */
type State = readonly [written: number, step: number, begun: boolean];

/** Whether one text is both what the pieces write from a start on and what the steps take, with a final slash or a query after the last. */
function meets(written: readonly (string | { opensQuery: boolean })[], steps: readonly RouteStep[], starts: readonly State[]): boolean {
  const [slash, query] = [steps.length + 1, steps.length + 2];
  const seen = new Set<string>();
  const work = [...starts];
  const reach = (state: State): void => {
    const key = state.join();
    if (!seen.has(key)) {
      seen.add(key);
      work.push(state);
    }
  };
  for (let state = work.pop(); state !== undefined; state = work.pop()) {
    const [at, step, begun] = state;
    const piece = written[at];
    if (piece === undefined && step >= steps.length) return true;
    if (typeof piece === "object") reach([at + 1, step, begun]);
    const taken = steps[step];
    if ((taken === SEGMENT && begun) || taken === REST) reach([at, step + 1, false]);
    if (piece === undefined) continue;
    const next = typeof piece === "string" ? at + 1 : at;
    const writes = (test: RegExp, some: string): boolean => (typeof piece === "string" ? test.test(piece) : piece.opensQuery || test.test(some));
    if (step === query) reach([next, query, false]);
    else if (step >= steps.length) {
      if (step === steps.length && writes(/\//, "/")) reach([next, slash, false]);
      if (writes(/[?#]/, "")) reach([next, query, false]);
    } else if (taken === SEGMENT) {
      if (writes(/[^/?#]/, "a")) reach([next, step, true]);
    } else if (taken === REST) {
      if (writes(/[^?#]/, "a")) reach([next, step, false]);
    } else if (typeof piece === "object" || piece === taken) reach([next, step + 1, false]);
  }
  return false;
}
