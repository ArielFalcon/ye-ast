import type { Evidence } from "../shared/fact.ts";
import type { SummaryCause } from "./call-site-diagnostic.ts";
import { afterOrigin, callTemplate, callUrl, RUN_TIME_HOLE, type StatedSegment } from "./path-template.ts";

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

/** What an address states before its query: the origin it names, when it starts with one, and its path with a gap for each value nobody decided. */
export interface StatedAddress {
  origin?: string;
  segments: readonly StatedSegment[];
}

/**
 * The address a request writes as far as the code decides it. A text belongs to the path from the segment it starts:
 * what it glues to an undecided value is part of that value, and one that holds `&` or `=` after an undecided value may
 * sit in the query that value opened, so nothing from there on is stated.
 */
export function statedAddress(parts: readonly RequestUrlPart[]): StatedAddress {
  const runs = [""];
  for (const part of parts) {
    if (part.kind === "unknown") runs.push("");
    else runs[runs.length - 1] += part.kind === "text" ? part.text : RUN_TIME_HOLE;
  }
  const { origin } = callUrl(runs[0]!);
  const segments: StatedSegment[] = [];
  for (const [index, run] of runs.entries()) {
    const text = run.split(/[?#]/)[0]!;
    if (index > 0) segments.push({ kind: "gap" });
    if (index > 0 && /[&=]/.test(text)) break;
    const pieces = (index > 0 ? text : afterOrigin(text)).split("/");
    if (index > 0) pieces.shift();
    const open = text === run && index < runs.length - 1 ? pieces.pop() : undefined;
    segments.push(...callTemplate({ path: pieces.filter((piece) => piece !== "").join("/") }).segments);
    if (open) segments.push({ kind: "starts", text: open.split(RUN_TIME_HOLE)[0]! });
    if (text !== run) break;
  }
  return origin === undefined ? { segments } : { origin, segments };
}
