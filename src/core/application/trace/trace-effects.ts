import { countedAlike } from "../../domain/shared/call-place.ts";
import { canonicalJson } from "../../domain/shared/canonical-json.ts";
import { NOT_DECLARED_KINDS } from "../../domain/impact/importers-fact.ts";
import type { Cut } from "../../domain/shared/fact.ts";
import type { PlacedDataEffect } from "../../domain/trace/data-effect-site.ts";
import { gatherUnresolvedCallSites, type PlacedCallSite } from "../../domain/topology/call-site.ts";
import { cutOfPlaced, effectOf, unplacedEffect } from "../../domain/trace/trace-effects.ts";
import { buildsValue, declarationSpan, executesInBody, owningBody, type SourcePosition, type SourceSpan } from "../../domain/shared/owning-body.ts";
import type { WalkedStep } from "../../domain/trace/trace-tree.ts";
import type { CodeGraphReader, GraphSymbol } from "../../ports/code-graph.port.ts";
import { indexedDeclaration, type DeclarationModel, type ModelDeclaration } from "../navigation/declaration-model.ts";
import { holdersAt, type BodyCalls, type ReconciledCalls } from "../navigation/reconciled-calls.ts";

export interface TraceEffectsInput {
  store: CodeGraphReader;
  declarations?: DeclarationModel;
  heldIn?: ReconciledCalls["heldIn"];
  /** What each body calls, the index's records and the written calls aligned (B9). */
  callsOf: (body: GraphSymbol) => Promise<BodyCalls>;
  /** The snapshot's call sites with their places. */
  sites: () => Promise<readonly (PlacedCallSite | PlacedDataEffect)[]>;
  /** A line of a source as the snapshot holds it; undefined when the snapshot does not hold the file. */
  lineOf: (file: string, line: number) => string | undefined;
  /** The function values a source's syntax states, each whole; undefined when the snapshot does not hold the source. */
  functionValuesOf: (file: string) => Promise<readonly SourceSpan[] | undefined>;
}

type Body = SourceSpan & { symbol: GraphSymbol | ModelDeclaration };

/** The body among `bodies` that holds a place and the step of `ran` that ran it, with whether a function value of that body stands around the place. */
interface Holder {
  body: Body;
  step: WalkedStep;
  deferred: boolean;
}

function holderOf(bodies: readonly Body[], values: readonly SourceSpan[] | undefined, at: SourcePosition, ran: ReadonlyMap<string, readonly WalkedStep[]>): Holder | undefined {
  const holders = holdersAt(bodies, at, ({ symbol }) => indexedDeclaration(symbol) !== undefined);
  const body = holders.find(({ symbol }) => ran.has(symbol.id));
  const step = body && ran.get(body.symbol.id)!.find(({ calledValue }) => calledValue === undefined || values === undefined || !buildsValue(calledValue, values, at));
  return body === undefined || step === undefined ? undefined : { body, step, deferred: body !== holders[0] || !executesInBody(body, values ?? [], at, step.runs) };
}

/**
 * Joins the call sites to the walked steps (R12). A site belongs to the innermost body the walk expanded among those that
 * hold its exact place (`holdersAt`, the rule the walk's own calls follow); it is an effect of that step when B9 places a
 * call the body holds on the site's line (or the site is the client method the declaration states), marked `deferred`
 * when a function value of the body stands around it, and a cut when the extraction does not decide its target. A site in
 * the expanded body that B9 places no call at is a cut at the site, never dropped; a site another declaration of the
 * index owns (a nested function the walk did not expand, a sibling on the same line) is not this step's, and one in a
 * source whose function values were not read is a cut. Where the place cannot be told (no column, or a line on which
 * parsers may count columns apart), a site that some expanded body may own is a cut, never an effect. Sets `effects` and
 * `unsettled` on the steps and returns the cuts.
 */
export async function placeEffects(roots: readonly WalkedStep[], { store, declarations, heldIn, callsOf, sites, lineOf, functionValuesOf }: TraceEffectsInput): Promise<Cut[]> {
  const expanded = expandedSteps(roots);
  if (expanded.size === 0) return [];
  const files = new Set([...expanded.values()].flat().map((step) => step.declaration.file));
  const cuts: Cut[] = [];
  const pending: { step: WalkedStep; owner: string; at: string; column: number; origins: PlacedCallSite["origins"]; bodies: ReadonlySet<string>; read: ReturnType<typeof effectOf>; deferred: boolean }[] = [];
  const knownBodies = new Map<string, Promise<Body[]>>();
  const bodiesOf = (file: string): Promise<Body[]> => {
    let bodies = knownBodies.get(file);
    if (bodies === undefined) {
      bodies = (async () => {
        const nodes = declarations === undefined ? store.symbolsInFiles([file]).filter(({ kind }) => !NOT_DECLARED_KINDS.includes(kind)) :
          (await declarations.list(file)).filter((node) => node.kind !== "object").map((node) => node.symbol ?? node);
        return nodes.map((symbol) => ({ symbol, ...declarationSpan(symbol) }));
      })();
      knownBodies.set(file, bodies);
    }
    return bodies;
  };
  const placedSites = await sites();
  const byFile = Map.groupBy(placedSites.filter(({ site }) => files.has(site.file)), ({ site }) => site.file);
  for (const [file, inFile] of byFile) {
    const bodies = await bodiesOf(file);
    const values = await functionValuesOf(file);
    const lines = new Map<string, Promise<ReadonlySet<number>>>();
    const callLinesOf = ({ body: { symbol: node }, step, deferred: isLater }: Holder): Promise<ReadonlySet<number>> => {
      const deferred = isLater || step.runs !== undefined;
      const key = `${node.id}:${deferred}`;
      let read = lines.get(key);
      if (read === undefined) {
        const indexed = indexedDeclaration(node);
        read = indexed === undefined ? (async () => new Set(((await heldIn?.(node.file))?.get(node.id) ?? []).filter((call) => (deferred || !call.deferred) && !call.ambiguous).map(({ line }) => line)))() : callLines(callsOf, indexed, deferred);
        lines.set(key, read);
      }
      return read;
    };
    for (const placed of inFile) {
      const { site } = placed;
      const told = placed.column !== undefined && countedAlike(placed.column, lineOf(file, site.line) ?? "");
      if (!told) {
        const around = owningBody(bodies.filter(({ symbol }) => expanded.has(symbol.id)).map((body) => ({ ...body, start: { line: body.start.line, column: 0 }, end: { line: body.end.line + 1, column: 0 } })), { line: site.line, column: 0 });
        if (around !== undefined) markCut(expanded.get(around.symbol.id)![0]!, cutOfPlaced(placed, site), cuts);
        continue;
      }
      const at = { line: site.line, column: placed.column! };
      const holder = holderOf(bodies, values, at, expanded);
      if (holder === undefined) continue;
      const { step } = holder;
      const declared = "declaration" in placed && placed.declaration === true;
      if (!declared && (values === undefined || !(await callLinesOf(holder)).has(site.line))) {
        markCut(step, cutOfPlaced(placed, site), cuts);
        continue;
      }
      let deferred = !declared && holder.deferred;
      const read = effectOf(site);
      const origins = "origins" in placed ? placed.origins : undefined;
      const reached = origins === undefined ? undefined : expandedSteps(step.children.filter((child) => child.at?.line === site.line && child.at.column === placed.column! + 1));
      const producingBodies = new Set<string>();
      let proven = origins === undefined || origins.length > 0;
      for (const origin of origins ?? []) {
        const ranges = await functionValuesOf(origin.file);
        const source = ranges === undefined ? undefined : holderOf(await bodiesOf(origin.file), ranges, origin, reached!);
        if (source === undefined || !countedAlike(origin.column, lineOf(origin.file, origin.line) ?? "")) {
          proven = false;
          break;
        }
        deferred ||= source.deferred;
        producingBodies.add(source.body.symbol.id);
      }
      if (!proven) {
        markCut(step, cutOfPlaced(placed, site), cuts);
        continue;
      }
      pending.push({ step, owner: holder.body.symbol.id, at: originKey({ file, ...at }), column: placed.column! + 1, origins, bodies: producingBodies, read, deferred });
    }
  }
  const coveredBodies = new Set<string>();
  const coveredOrigins = new Set<string>();
  const retained = new Set<(typeof pending)[number]>();
  for (const item of pending.toSorted((a, b) => (b.origins?.length ?? 0) - (a.origins?.length ?? 0))) {
    const covered = item.origins === undefined ? coveredOrigins.has(item.at) : item.origins.every((origin) => coveredOrigins.has(originKey(origin)));
    if (coveredBodies.has(item.owner) && covered) continue;
    retained.add(item);
    if ("effect" in item.read) {
      for (const origin of item.origins ?? []) coveredOrigins.add(originKey(origin));
      for (const body of item.bodies) coveredBodies.add(body);
    }
  }
  for (const item of pending) {
    if (!retained.has(item)) continue;
    if ("effect" in item.read) {
      coveredOrigins.add(item.at);
      const effects = (item.step.effects ??= []);
      const effect = { ...item.read.effect, column: item.column, ...(item.deferred ? { deferred: true as const } : {}) };
      if (!effects.some((existing) => canonicalJson(existing) === canonicalJson(effect))) effects.push(effect);
    } else {
      markCut(item.step, item.read.cut, cuts);
      const request = item.read.request;
      if (request !== undefined) {
        const placed = { ...request, column: item.column, ...(item.deferred ? { deferred: true as const } : {}) };
        item.step.unresolvedEffects = gatherUnresolvedCallSites([...(item.step.unresolvedEffects ?? []), placed]);
      }
    }
  }
  for (const placed of placedSites) {
    for (const origin of ("origins" in placed ? placed.origins : undefined) ?? []) {
      if (origin.kind !== "leaf" || coveredOrigins.has(originKey(origin))) continue;
      const values = await functionValuesOf(origin.file);
      const holder = values === undefined ? undefined : holderOf(await bodiesOf(origin.file), values, origin, expanded);
      if (holder === undefined || holder.deferred || !countedAlike(origin.column, lineOf(origin.file, origin.line) ?? "")) continue;
      markCut(holder.step, unplacedEffect({ ...placed.site, file: origin.file, line: origin.line }), cuts);
      coveredOrigins.add(originKey(origin));
    }
  }
  return cuts;
}

function originKey(at: { file: string; line: number; column: number }): string {
  return JSON.stringify([at.file, at.line, at.column]);
}

function markCut(step: WalkedStep, cut: Cut, cuts: Cut[]): void {
  step.unsettled = true;
  cuts.push(cut);
}

/** The occurrences that read each declaration's body, by its id: those that ran the function the declaration holds, before those that did not. */
function expandedSteps(roots: readonly WalkedStep[]): Map<string, readonly WalkedStep[]> {
  const found = new Map<string, readonly WalkedStep[]>();
  const pending = [...roots];
  const visited = new Set<WalkedStep>();
  for (let step = pending.pop(); step !== undefined; step = pending.pop()) {
    if (visited.has(step)) continue;
    visited.add(step);
    if (step.expanded) found.set(step.declaration.key, [...found.get(step.declaration.key) ?? [], step].toSorted((a, b) => Number(b.runs !== undefined) - Number(a.runs !== undefined)));
    pending.push(...step.children);
    if (step.seen !== undefined) pending.push(step.seen);
  }
  return found;
}

/** The lines of the calls the declaration's own body runs: the index's call records B9 keeps there and the calls it writes that no record matches, those of its function values with `deferred`. */
async function callLines(callsOf: (body: GraphSymbol) => Promise<BodyCalls>, symbol: GraphSymbol, deferred: boolean): Promise<ReadonlySet<number>> {
  const { edges, references, writtenOnly, deferredOnly } = await callsOf(symbol);
  return new Set([...edges.flatMap(({ edge }) => (edge.line === null ? [] : [edge.line])), ...references.map(({ line }) => line), ...writtenOnly.map(({ line }) => line), ...(deferred ? deferredOnly.map(({ line }) => line) : [])]);
}
