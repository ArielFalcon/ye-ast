import type { DependenceBasis, DependenceDerivation, ImpactBudget } from "../../domain/impact/impact-fact.ts";
import { isFileDependent, type OwnerReach } from "../../domain/impact/edge-policy.ts";
import { declarationAnchor } from "../../domain/impact/impact-cuts.ts";
import { boundCut, type Cut, type WalkBoundKind } from "../../domain/shared/fact.ts";
import { comparePosition } from "../../domain/shared/code-node.ts";
import type { MemberSubstitute } from "../../domain/relations/member-use.ts";
import type { GraphNodeId, GraphSymbol } from "../../ports/code-graph.port.ts";
import { indexedDeclaration, isNamedMember, type ModelDeclaration } from "../navigation/declaration-model.ts";
import type { InboundEdge, InboundEdges, InboundOccurrence } from "./inbound-edges.ts";
import type { SyntaxOwners } from "./syntax-owners.ts";

/** The dependence that reached a symbol: the symbol it came through, and where this one depends on it. */
export interface Via {
  symbol: GraphSymbol | ModelDeclaration;
  /** The places in the reached symbol's own file, or in `resource`, where it depends on `symbol`, in line order; empty when the store places none. */
  lines: readonly number[];
  /** Those of `lines` that give `symbol` a value; absent when none does. */
  writes?: readonly number[];
  /** The file `lines` are in when it is not the reached symbol's own: the template of a component. */
  resource?: string;
  /** What the dependence is. */
  basis: DependenceBasis;
  /** Who established it. */
  derivation: DependenceDerivation;
  /** The classes a provider may inject instead of the receiver a proven call names. */
  substitutes?: readonly MemberSubstitute[];
  /** Whether `symbol` is what the walk was asked about, or a method dispatch stands for it: the dependence is a use of it. */
  asked?: true;
}

/** A use of what the walk was asked about, with how sure that use alone is. */
export type StatedUse = Via & { confidence: number };

export interface ReachedSymbol {
  symbol: GraphSymbol | ModelDeclaration;
  depth: number;
  /** The strongest weakest edge over every path from a seed, 1 for a seed. */
  confidence: number;
  /** The callers that call or instantiate the symbol, which is what the hub bound counts. */
  fanIn: number;
  /** The predecessor on the admitted path that establishes confidence; shortest depth is independent. */
  via?: Via;
  /**
   * The other places where the symbol uses what the walk was asked about, by position and the surest first: `via` is one
   * dependence, on the surest path, of one certainty and kind. Absent when `via` states them all.
   */
  also?: readonly StatedUse[];
  /** Indexes into the seeds the walk started from. */
  seeds: readonly number[];
}

export interface Walk {
  reached: readonly ReachedSymbol[];
  /** Declarations reached directly, rather than only as owners of reached members. */
  wholeDeclarations: ReadonlySet<GraphNodeId>;
  /** IDs whose expansion was admitted by all walk bounds. */
  expanded: ReadonlySet<GraphNodeId>;
  cuts: readonly Cut[];
  /** The symbols whose callers the walk followed. */
  cost: { expansionsUsed: number };
  /** By method reached only by dispatch up from implementations: those implementations, in position order (ADR-0104). */
  restricted: ReadonlyMap<GraphNodeId, readonly GraphSymbol[]>;
}

/** What depends on a reached symbol: an indexed declaration, or a member that a syntax-only declaration is (ADR-0093). */
type Dependent = Omit<InboundEdge, "from"> & { from: GraphSymbol | ModelDeclaration };

/** The syntax-only declarations a walk starts from or reaches, the callers of those a holder names, and who owns what they write. */
export interface SyntaxWalk {
  seeds: readonly ModelDeclaration[];
  callers: ReadonlyMap<string, readonly InboundEdge[]>;
  owners: SyntaxOwners;
}

interface Rec {
  symbol: GraphSymbol | ModelDeclaration;
  depth: number;
  /** Whether a changed contract can still flow down to the implementations. */
  contractChanged: boolean;
  /** True while only a member it declares has reached it: the type then follows only whole-type rows (ADR-0017). */
  throughMember: boolean;
  /** True while every member that reached it was reached by dispatch up from an implementation: it then follows no subtype (ADR-0092). */
  dispatched: boolean;
  /** The level its own edge reached it at, after a member had: from that level on it follows every row. */
  wholeFrom?: number;
  fanIn: number;
  callers: readonly Dependent[];
  /** The implementations dispatch up reached this method from, when nothing else has: its callers are those they may receive (ADR-0104). */
  origins?: Map<GraphNodeId, GraphSymbol>;
}

interface Link {
  from: Rec;
  to: Rec;
  confidence: number;
  via: Via;
}

function placeOn(symbol: GraphSymbol | ModelDeclaration, dependence: Dependent): Via {
  return { symbol, lines: dependence.lines, ...(dependence.writes === undefined ? {} : { writes: dependence.writes }), ...(dependence.resource === undefined ? {} : { resource: dependence.resource }), basis: dependence.basis, derivation: dependence.derivation, ...(dependence.substitutes === undefined ? {} : { substitutes: dependence.substitutes }) };
}

/**
 * Inbound from the seeds, level by level in position order, each symbol expanded once, so the walk ends on any graph.
 * A reached method also reaches its type at its own level, and that type is expanded once more, for the rows a member
 * does not open, at the level its own edge reaches it at. A file a top-level use names is reached and not expanded
 * (ADR-0082). The seeds are distinct symbols.
 */
export function walkImpact(seeds: readonly GraphSymbol[], inbound: InboundEdges, budget: ImpactBudget = {}, syntax?: SyntaxWalk): Walk {
  const recs = new Map<string, Rec>();
  const links: Link[] = [];
  let level: Rec[] = [];

  const spent = new Set<Rec>();
  let next: Rec[] = [];

  function enter(symbol: GraphSymbol | ModelDeclaration, depth: number, contractChanged: boolean, into: Rec[], throughMember = false, dispatched = false, origins?: readonly GraphSymbol[]): Rec {
    const rec: Rec = { symbol, depth, contractChanged, throughMember, dispatched, fanIn: 0, callers: [], ...(origins === undefined ? {} : { origins: new Map(origins.map((origin) => [origin.id, origin])) }) };
    recs.set(symbol.id, rec);
    into.push(rec);
    return rec;
  }

  /** The declarations a reached symbol stands for at its own level: the type that declares a method, the holder of a named member, the declaration around any other syntax-only one. */
  function ownersOf(rec: Rec): readonly (GraphSymbol | ModelDeclaration)[] {
    const indexed = indexedDeclaration(rec.symbol);
    if (indexed !== undefined) return inbound.ownersOf(indexed);
    const owner = syntax?.owners.ownerOf(rec.symbol as ModelDeclaration);
    return owner === undefined ? [] : [owner];
  }

  function enterOwners(rec: Rec, into: Rec[], dispatched = false): void {
    const handed = indexedDeclaration(rec.symbol) === undefined && !isNamedMember(rec.symbol as ModelDeclaration);
    for (const owner of ownersOf(rec)) {
      const known = recs.get(owner.id);
      const ownerRec = known ?? enter(owner, rec.depth, handed && rec.contractChanged, into, !handed, dispatched);
      if (ownerRec.dispatched && !dispatched) {
        ownerRec.dispatched = false;
        if (spent.has(ownerRec)) next.push(ownerRec);
      }
      if (known !== undefined && handed && known.throughMember) {
        ownerRec.throughMember = false;
        ownerRec.wholeFrom = rec.depth;
        if (spent.has(ownerRec)) next.push(ownerRec);
      }
      if (known === undefined && (handed || indexedDeclaration(owner) === undefined)) enterOwners(ownerRec, into, dispatched);
      links.push({ from: rec, to: ownerRec, confidence: 1, via: { symbol: rec.symbol, lines: [], basis: "contains", derivation: "resolved" } });
    }
  }

  /** A dependence whose lines a named member writes is the member's, the rest stays with the indexed declaration. */
  function placed(callers: readonly InboundEdge[]): readonly Dependent[] {
    if (syntax === undefined) return callers;
    return callers.flatMap((caller): Dependent[] => {
      const owned = caller.resource === undefined ? caller.lines.map((line) => syntax.owners.memberAt(caller.from, line)) : [];
      if (owned.every((member) => member === undefined)) return [caller];
      const byOwner = Map.groupBy(caller.lines.map((line, index) => ({ line, member: owned[index] })), ({ member }) => member?.id ?? "");
      return [...byOwner.values()].map((group) => {
        const { writes, ...rest } = caller;
        const lines = group.map(({ line }) => line);
        const written = writes?.filter((line) => lines.includes(line)) ?? [];
        return { ...rest, from: group[0]!.member ?? caller.from, lines, ...(written.length === 0 ? {} : { writes: written }) };
      });
    });
  }

  const seedRecs = [...seeds, ...syntax?.seeds ?? []].map((seed) => enter(seed, 0, true, level));
  for (const rec of seedRecs) enterOwners(rec, level);

  const stopped = { depth: [] as Rec[], hub: [] as Rec[], expansions: [] as Rec[] };
  const expanded = new Set<GraphNodeId>();
  const processed = new Set<Rec>();
  /** Adds what a hop carries to the origins of a method; `undefined` carried means another way reaches it, so it keeps every call. Whether its callers grew. */
  function widen(rec: Rec, carried: readonly GraphSymbol[] | undefined): boolean {
    if (rec.origins === undefined) return false;
    if (carried === undefined) {
      delete rec.origins;
      return true;
    }
    const before = rec.origins.size;
    for (const origin of carried) rec.origins.set(origin.id, origin);
    return rec.origins.size > before;
  }
  for (let depth = 0; level.length > 0; depth++) {
    next = [];
    /** The current level, plus every symbol a dispatch bridge puts there: a hop between an interface and its implementation costs no depth. */
    const queue = level.toSorted((a, b) => comparePosition(a.symbol, b.symbol));
    const handled = new Set<Rec>();
    for (let index = 0; index < queue.length; index++) {
      const rec = queue[index]!;
      if (handled.has(rec)) continue;
      handled.add(rec);
      processed.add(rec);
      if (isFileDependent(rec.symbol.kind)) continue;
      const indexed = indexedDeclaration(rec.symbol);
      const membersOnly = rec.wholeFrom === undefined ? rec.throughMember : depth < rec.wholeFrom;
      const reach: OwnerReach | undefined = !membersOnly ? undefined : rec.dispatched ? "dispatch" : "member";
      rec.callers = placed(indexed === undefined ? syntax?.callers.get(rec.symbol.id) ?? [] : inbound.callersOf(indexed, rec.contractChanged, reach, rec.origins === undefined ? undefined : [...rec.origins.values()]));
      rec.fanIn = rec.callers.filter((caller) => caller.hasCall ?? caller.basis === "call").length;
      if (budget.depth !== undefined && depth >= budget.depth) stopped.depth.push(rec);
      else if (budget.hubFanIn !== undefined && rec.fanIn > budget.hubFanIn) stopped.hub.push(rec);
      else if (budget.expansions !== undefined && !spent.has(rec) && spent.size >= budget.expansions) stopped.expansions.push(rec);
      else {
        spent.add(rec);
        if (indexed !== undefined) expanded.add(indexed.id);
        for (const caller of rec.callers) {
          const free = caller.bridge !== undefined;
          const into = free ? queue : next;
          const subtype = membersOnly && caller.basis === "reference";
          const carried = caller.bridge === "up" && indexed !== undefined ? [...(rec.origins?.values() ?? [indexed])] : undefined;
          let target = recs.get(caller.from.id);
          if (target === undefined) {
            target = enter(caller.from, free ? depth : depth + 1, false, into, subtype, false, carried);
            enterOwners(target, into, caller.bridge === "up");
          } else {
            if (target.throughMember && !subtype) {
              target.throughMember = false;
              target.wholeFrom = depth + 1;
              next.push(target);
            }
            if (widen(target, carried)) {
              if (handled.has(target)) {
                handled.delete(target);
                queue.push(target);
              } else if (processed.has(target)) next.push(target);
            }
          }
          links.push({ from: rec, to: target, confidence: caller.confidence, via: placeOn(rec.symbol, caller) });
        }
      }
    }
    level = next;
  }

  /** The seeds and the methods dispatch stands for them. */
  const askedRecs = [...recs.values()].filter(({ depth, throughMember }) => depth === 0 && !throughMember);

  /** Every place that uses what was asked, by the reached symbol that holds the place. */
  function usesOfAsked(): Map<Rec, StatedUse[]> {
    const uses = askedRecs.flatMap((asked) => {
      const indexed = indexedDeclaration(asked.symbol);
      const occurrences: readonly Omit<InboundOccurrence, "provenance">[] = indexed === undefined
        ? (syntax?.callers.get(asked.symbol.id) ?? []).flatMap(({ from, lines, basis, derivation, confidence }) => lines.map((line) => ({ from, line, basis, derivation, confidence })))
        : inbound.occurrencesOf(indexed, asked.origins === undefined ? undefined : [...asked.origins.values()]);
      return occurrences.flatMap(({ from, line, writes, resource, basis, derivation, confidence, substitutes }) => {
        if (line === undefined) return [];
        const member = resource === undefined ? syntax?.owners.memberAt(from, line) : undefined;
        const holder = (member === undefined ? undefined : recs.get(member.id)) ?? recs.get(from.id);
        const use: StatedUse = { symbol: asked.symbol, lines: [line], ...(writes === undefined ? {} : { writes: [line] }), ...(resource === undefined ? {} : { resource }), basis, derivation, confidence, ...(substitutes === undefined ? {} : { substitutes }) };
        return holder === undefined ? [] : [{ holder, use }];
      });
    });
    return new Map([...Map.groupBy(uses, ({ holder }) => holder)].map(([holder, held]) => [holder, held.map(({ use }) => use)]));
  }

  const seedsOf = reachingSeeds(seedRecs, links);
  const confidence = widestPaths(seedRecs, links);
  const uses = usesOfAsked();
  const askedIds = new Set(askedRecs.map(({ symbol }) => symbol.id));
  const isUse = ({ symbol, basis }: Via) => basis !== "contains" && basis !== "dispatch" && askedIds.has(symbol.id);
  const reached = [...recs.values()]
    .map((rec): ReachedSymbol => {
      const witness = confidence.get(rec);
      const also = unstated(uses.get(rec) ?? [], witness?.via);
      return {
        symbol: rec.symbol,
        depth: rec.depth,
        confidence: witness?.confidence ?? 0,
        fanIn: rec.fanIn,
        ...(witness?.via === undefined ? {} : { via: isUse(witness.via) ? { ...witness.via, asked: true } : witness.via }),
        ...(also.length === 0 ? {} : { also }),
        seeds: [...(seedsOf.get(rec) ?? [])].sort((a, b) => a - b),
      };
    })
    .sort((a, b) => a.depth - b.depth || comparePosition(a.symbol, b.symbol));

  const unreached = (rec: Rec): boolean => rec.callers.some((caller) => !recs.has(caller.from.id));
  const cutAt = (kind: WalkBoundKind, list: readonly Rec[], limit: number | undefined): Cut[] => {
    const anchors = [...new Set(list.filter(unreached).map((rec) => declarationAnchor(rec.symbol.file, rec.symbol.name)))].sort();
    return anchors.map((anchor) => boundCut(kind, anchor, limit as number));
  };
  return {
    reached,
    wholeDeclarations: new Set([...recs.values()].filter((rec) => !rec.throughMember).flatMap((rec) => indexedDeclaration(rec.symbol)?.id ?? [])),
    expanded,
    cuts: [...cutAt("depth", stopped.depth, budget.depth), ...cutAt("hub", stopped.hub, budget.hubFanIn), ...cutAt("caller-budget", stopped.expansions, budget.expansions)],
    cost: { expansionsUsed: spent.size },
    restricted: new Map([...recs.values()].flatMap((rec) => (rec.origins === undefined ? [] : [[rec.symbol.id as GraphNodeId, [...rec.origins.values()].sort(comparePosition)] as const]))),
  };
}

/** The uses `via` does not state, one for each declaration used, kind and certainty. */
function unstated(uses: readonly StatedUse[], via: Via | undefined): StatedUse[] {
  const isStated = ({ symbol, resource, lines }: StatedUse) => via?.symbol.id === symbol.id && via.resource === resource && via.lines.includes(lines[0]!);
  const alike = Map.groupBy(uses.filter((use) => !isStated(use)), ({ symbol, resource, basis, derivation, confidence, substitutes }) => JSON.stringify([symbol.id, resource, basis, derivation, confidence, substitutes]));
  return [...alike.values()]
    .map((same) => {
      const linesOf = (read: (use: StatedUse) => readonly number[] | undefined) => [...new Set(same.flatMap((use) => read(use) ?? []))].sort((a, b) => a - b);
      const writes = linesOf(({ writes }) => writes);
      return { ...same[0]!, lines: linesOf(({ lines }) => lines), ...(writes.length === 0 ? {} : { writes }) };
    })
    .sort((a, b) => comparePosition(a.symbol, b.symbol) || b.confidence - a.confidence || a.lines[0]! - b.lines[0]!);
}

function reachingSeeds(seedRecs: readonly Rec[], links: readonly Link[]): Map<Rec, Set<number>> {
  const outgoing = Map.groupBy(links, (link) => link.from);
  const held = new Map<Rec, Set<number>>(seedRecs.map((rec, index) => [rec, new Set([index])]));
  const pending = [...new Set(seedRecs)];
  for (let rec = pending.shift(); rec !== undefined; rec = pending.shift()) {
    const carried = held.get(rec)!;
    for (const link of outgoing.get(rec) ?? []) {
      const target = held.get(link.to) ?? new Set<number>();
      held.set(link.to, target);
      const before = target.size;
      for (const seed of carried) target.add(seed);
      if (target.size > before) pending.push(link.to);
    }
  }
  return held;
}

/**
 * The strongest weakest edge from any seed to each symbol: a path is as sure as its least sure edge. A type that both
 * holds a member and uses it is shown by its use.
 */
function widestPaths(seedRecs: readonly Rec[], links: readonly Link[]): Map<Rec, { confidence: number; via?: Via }> {
  const outgoing = Map.groupBy(links, (link) => link.from);
  const best = new Map<Rec, { confidence: number; via?: Via }>(seedRecs.map((rec) => [rec, { confidence: 1 }]));
  const pending = [...new Set(seedRecs)].sort((a, b) => comparePosition(a.symbol, b.symbol));
  for (let rec = pending.shift(); rec !== undefined; rec = pending.shift()) {
    for (const link of outgoing.get(rec) ?? []) {
      const through = Math.min(best.get(rec)!.confidence, link.confidence);
      const held = best.get(link.to);
      if (through > (held?.confidence ?? -1)) {
        best.set(link.to, { confidence: through, via: link.via });
        pending.push(link.to);
      } else if (through === held?.confidence && held.via?.basis === "contains" && held.via.symbol === link.via.symbol) best.set(link.to, { confidence: through, via: link.via });
    }
  }
  return best;
}
