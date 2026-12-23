import type { DependenceBasis, DependenceDerivation } from "../../domain/impact/impact-fact.ts";
import { topLevelOf, isSeedable } from "../../domain/change/seeds.ts";
import { declarationAnchor, declarationUseKey, referenceKey, uniqueReferenceKeys, type MemberReferenceProofs } from "../../domain/impact/impact-cuts.ts";
import { CALL_EDGE_KINDS, EDGE_POLICY, edgeConfidence, FOLLOWED_EDGE_KINDS, followedEdge, followsEdge, followsRelation, ownerRows, referenceRow, type OwnerReach, type ReceiverSettlement } from "../../domain/impact/edge-policy.ts";
import type { MemberSubstitute, MemberUseOrigin } from "../../domain/relations/member-use.ts";
import type { Relation, SymbolRef } from "../../domain/relations/relation.ts";
import { comparePosition, compareText, joinsFact } from "../../domain/shared/code-node.ts";
import type { CodeGraphReader, GraphEdge, GraphNodeId, GraphSymbol, GraphUnresolvedReference } from "../../ports/code-graph.port.ts";
import type { ImplementedDeclarations } from "../../ports/import-origins.port.ts";
import { createGraphNavigation, isInside } from "../navigation/graph-navigation.ts";
import type { Construction } from "../navigation/constructions.ts";
import { edgeKey, type FollowedEdge } from "../navigation/edge-targets.ts";
import type { HeldMemberUse } from "../navigation/member-uses.ts";
import { edgesInto } from "../navigation/graph-edges.ts";

/**
 * A symbol that depends on another, and how sure the store is of the dependence: 0 to 1. `bridge` says the dependence
 * is dispatch between a method and the same-named method of a type above (`up`) or below (`down`) its own.
 */
export interface InboundEdge {
  from: GraphSymbol;
  /** Observed call existence, independent of the selected confidence witness. */
  hasCall?: boolean;
  confidence: number;
  bridge?: "up" | "down";
  /** Locations of the selected confidence and category, in line order; empty when the store places none. */
  lines: readonly number[];
  /** Those of `lines` that give the symbol a value; absent when none does. */
  writes?: readonly number[];
  /** The file `lines` are in when it is not `from`'s own: the template of a component. */
  resource?: string;
  /** The category of the selected evidence; observed call existence is kept separately for fan-in. */
  basis: DependenceBasis;
  derivation: DependenceDerivation;
  /** The classes a provider may inject instead of the receiver a proven member call names. */
  substitutes?: readonly MemberSubstitute[];
}

/** One place a symbol depends on another: what the code does there, not the strongest witness per symbol. */
export interface InboundOccurrence {
  from: GraphSymbol;
  /** The line of the dependence; absent when the store places none. */
  line?: number;
  /** The file `line` is in when it is not `from`'s own: the template of a component. */
  resource?: string;
  /** Present when the place gives the symbol a value. */
  writes?: true;
  basis: DependenceBasis;
  derivation: DependenceDerivation;
  confidence: number;
  /** What the store recorded for the edge; `null` for a dependence ye-ast derived itself and for an edge the store did not mark. */
  provenance: GraphEdge["provenance"];
  bridge?: "up" | "down";
  substitutes?: readonly MemberSubstitute[];
}

/** The dependences on a symbol one by one, which `InboundEdges.callersOf` summarizes per symbol. */
export interface InboundOccurrences {
  /** Every dependence on `node`, one per place and basis, in position order; `origins` as for `InboundEdges.callersOf`. */
  occurrencesOf(node: GraphSymbol, origins?: readonly GraphSymbol[]): readonly InboundOccurrence[];
}

/**
 * What depends on a symbol under the edge policy: the edges codegraph holds that a row allows, the interface bridges
 * and the Angular relations ye-ast derives, and the importers' top-level code. Every list is in position order and names a symbol once.
 */
export interface InboundEdges extends InboundOccurrences {
  /**
   * The symbols that depend on `node`. Dispatch runs up from an implementation to the methods it implements for every
   * node, and down to the methods that implement a method only with `contractChanged`: a changed declaration changes
   * what its implementations must meet, a reached caller does not, and a path that went up never comes back down to a
   * sibling. `reach` marks the type that declares a reached member: it follows only the whole-type rows of
   * `EDGE_POLICY.ownerThroughMember`, or of `ownerThroughDispatch` when the member was reached by dispatch up from an
   * implementation, so whoever uses or injects the type does not join through its member. `origins` are the
   * implementations a method was reached from by dispatch up and by nothing else: a call proven different from every one
   * of them is not a caller (ADR-0104).
   */
  callersOf(node: GraphSymbol, contractChanged: boolean, reach?: OwnerReach, origins?: readonly GraphSymbol[]): readonly InboundEdge[];
  /** The type that declares a method, which a reached method stands for at the same depth; none for a member whose uses `EdgeCorrections.members` states, nor for any other symbol. */
  ownersOf(node: GraphSymbol): readonly GraphSymbol[];
  /** Candidate-specific settlements, restricted to admitted expansions and reached sources when sets are supplied. */
  settledUses(expanded?: ReadonlySet<GraphNodeId>, reached?: ReadonlySet<GraphNodeId>): ReadonlySet<string>;
  memberProofs(expanded?: ReadonlySet<GraphNodeId>): MemberReferenceProofs;
  /** Every edge the graph holds that was read so far into a symbol, with both ends, before `corrections` apply to it. */
  followed(): readonly FollowedEdge[];
}

/**
 * What `EdgeTargets` judged of the edges read: those that reach no declaration they name, those it moved to another, and
 * those whose value receiver it settled.
 */
export interface EdgeCorrections {
  /** By `edgeKey`: none of them is a dependence of its graph target. */
  dropped: ReadonlySet<string>;
  /** By the declaration an import proves, or the type checker binds, the edge reaches, the edges the graph matched to another one. */
  into: ReadonlyMap<GraphNodeId, readonly FollowedEdge[]>;
  /** By constructor, the places that run it: the index holds each one into the class, or records nothing of it. */
  constructions?: ReadonlyMap<GraphNodeId, readonly Construction[]>;
  /** By `edgeKey`: how each kept edge whose receiver is a value is known (ADR-0029 decision 11), and each edge the type checker kept or moved (ADR-0037). */
  settled?: ReadonlyMap<string, ReceiverSettlement>;
  /** By method: the supertype declarations the port answered for it (RFC-0024 U4); a method without an answer keeps the by-name bridge. */
  implemented?: ReadonlyMap<GraphNodeId, ImplementedDeclarations>;
  /** By method, the one implementation of its structural overload set (ADR-0046 decision 2); the set is one declaration of its file. */
  overloads?: ReadonlyMap<GraphNodeId, GraphNodeId>;
  /** What the sources write of reached declarations the index records no edge for (`WrittenUses`). */
  written?: WrittenUseCorrections;
  /** By member that holds a value, every place that reads or writes it, where its language pack read them: nothing else depends on it. */
  members?: ReadonlyMap<GraphNodeId, readonly HeldMemberUse[]>;
  /** By `receiverFitKey`: the calls whose receiver the sources prove cannot hold a value of the implementation's class (ADR-0104). */
  disjoint?: ReadonlySet<string>;
}

/** An implementation and a call edge, for naming the pair in `EdgeCorrections.disjoint`; a handle inside one store, never output. */
export function receiverFitKey(origin: GraphNodeId, edge: GraphEdge): string {
  return JSON.stringify([origin, edgeKey(edge)]);
}

/** By node: the files whose uses of it were read from the sources, and the declarations that hold those uses. */
export interface WrittenUseCorrections {
  read: ReadonlyMap<GraphNodeId, ReadonlySet<string>>;
  held: ReadonlyMap<GraphNodeId, readonly HeldMemberUse[]>;
}

const NO_CORRECTIONS: EdgeCorrections = { dropped: new Set(), into: new Map() };
const UNKNOWN_IMPLEMENTED: ImplementedDeclarations = { kind: "unknown" };

const USAGE_EDGES = ["calls", "instantiates", "references"];

function holdsReference(source: GraphSymbol, use: Pick<GraphUnresolvedReference, "file" | "line">): boolean {
  return source.file === use.file && source.startLine <= use.line && use.line <= source.endLine;
}

export function createInboundEdges(
  reader: CodeGraphReader,
  isTestFile: (path: string) => boolean,
  relations: readonly Relation[],
  validOccurrences?: ReadonlySet<string>,
  memberUses?: readonly MemberUseOrigin[],
  thisMemberCalls: ReadonlySet<string> = new Set(),
  corrections: EdgeCorrections = NO_CORRECTIONS,
): InboundEdges {
  const relationsByTargetFile = Map.groupBy(relations, (candidate) => candidate.to.path);
  const { load, symbolOf, ownersOf, typesAround, methodsOf, symbolsInFile, declarationAt, referencesThrough } = createGraphNavigation(reader, isTestFile);

  interface Into {
    edge: GraphEdge;
    source: GraphSymbol;
    /** Set for an edge moved to the declaration an import proves, or the type checker binds, it reaches. */
    moved?: true;
  }
  const intoCache = new Map<GraphNodeId, Into[]>();
  const followed: FollowedEdge[] = [];
  function followedEdgesInto(target: GraphSymbol): Into[] {
    let into = intoCache.get(target.id);
    if (into === undefined) {
      const edges = edgesInto(reader, [target.id], FOLLOWED_EDGE_KINDS);
      load(edges.map((edge) => edge.source));
      const placed = edges.flatMap((edge) => {
        const source = symbolOf(edge.source);
        return source === undefined || source.id === target.id ? [] : [{ edge, source }];
      });
      for (const { edge, source } of placed) followed.push({ edge, source, target });
      const moved = (corrections.into.get(target.id) ?? []).filter(({ source }) => source.id !== target.id).map(({ edge, source }) => ({ edge, source, moved: true as const }));
      const constructed = (corrections.constructions?.get(target.id) ?? [])
        .filter(({ edge, source, proven }) => source.id !== target.id && (proven === true || !corrections.dropped.has(edgeKey(edge))))
        .map(({ edge, source, proven }) => ({ edge, source, ...(proven === true ? { moved: true as const } : {}) }));
      into = [...placed.filter(({ edge }) => !corrections.dropped.has(edgeKey(edge))), ...moved, ...constructed];
      intoCache.set(target.id, into);
    }
    return into;
  }

  /** Whether `implementation`'s own declared signature names `contract`; `unknown`, or no answer asked, keeps the by-name bridge. */
  function implementsDeclared(implementation: GraphSymbol, contract: GraphSymbol): boolean {
    const answer = corrections.implemented?.get(implementation.id) ?? UNKNOWN_IMPLEMENTED;
    if (answer.kind === "unknown") return true;
    return answer.declarations.some((place) => place.file === contract.file && contract.startLine <= place.nameLine && place.nameLine <= contract.endLine);
  }

  function bridgesOf(method: GraphSymbol, contractChanged: boolean): InboundEdge[] {
    const directions = contractChanged ? (["up", "down"] as const) : (["up"] as const);
    return ownersOf(method).flatMap((owner) =>
      directions.flatMap((bridge) =>
        typesAround(owner, bridge).flatMap(({ type, confidence }) =>
          methodsOf(type)
            .filter((candidate) => candidate.name === method.name && (bridge === "up" ? implementsDeclared(method, candidate) : implementsDeclared(candidate, method)))
            .map((from) => ({ from, confidence, bridge, basis: "dispatch" as const, derivation: "resolved" as const, lines: [] })),
        ),
      ),
    );
  }

  const topLevelCache = new Map<string, GraphSymbol[]>();
  function topLevelCodeOf(file: string): GraphSymbol[] {
    let code = topLevelCache.get(file);
    if (code === undefined) {
      code = topLevelOf(reader.symbolsInFiles([file]).filter(isSeedable)).filter((symbol) => (EDGE_POLICY.topLevelCodeKinds as readonly string[]).includes(symbol.kind));
      topLevelCache.set(file, code);
    }
    return code;
  }

  /**
   * The top-level code of the files whose own top-level statements use the node, or that import a node nothing else uses;
   * none of a file whose uses of the node were read from its source, which `writtenUsesOf` answers for.
   */
  function importersOf(node: GraphSymbol, otherwiseUnused: boolean): InboundEdge[] {
    const read = corrections.written?.read.get(node.id);
    const unread = ({ source }: { source: GraphSymbol }): boolean => read?.has(source.file) !== true;
    const users = followedEdgesInto(node).filter((into) => into.source.kind === "file" && USAGE_EDGES.includes(into.edge.kind) && unread(into));
    const importing: { file: string; confidence: number }[] = users.map(({ edge, source }) => ({ file: source.file, confidence: edgeConfidence(edge) }));
    if (users.length === 0 && otherwiseUnused && (EDGE_POLICY.injectableKinds as readonly string[]).includes(node.kind)) {
      const imports = edgesInto(reader, [node.id], ["imports"]);
      load(imports.map((edge) => edge.source));
      for (const edge of imports) {
        const source = symbolOf(edge.source);
        if (source?.kind === "file" && unread({ source })) importing.push({ file: source.file, confidence: edgeConfidence(edge) });
      }
    }
    return importing.filter(({ file }) => !isTestFile(file)).flatMap(({ file, confidence }) => topLevelCodeOf(file).map((from) => ({ from, confidence, basis: "import" as const, derivation: "resolved" as const, lines: [] })));
  }

  /** The classes whose injection or template use of `node` ye-ast read from the sources, only of `kinds` when given. */
  function relatedTo(node: GraphSymbol, kinds?: readonly string[]): InboundEdge[] {
    const memberEdges = new Set(followedEdgesInto(node).filter(({ edge }) => USAGE_EDGES.includes(edge.kind)).map(({ source }) => source.id));
    return (relationsByTargetFile.get(node.file) ?? [])
      .filter((candidate) => (kinds === undefined || kinds.includes(candidate.kind)) && joinsFact(node, { path: candidate.to.path, line: candidate.to.line, symbol: candidate.to.symbol }))
      .flatMap((candidate) => {
        const from = candidate.kind === "references" ? referenceSource(candidate, node.kind) : declarationAt(candidate.from, candidate.kind === "advised-by" ? EDGE_POLICY.advice.from : EDGE_POLICY.relations.from);
        return from === undefined || isTestFile(from.file) || !followsRelation({ kind: candidate.kind, sourceKind: from.kind, targetKind: node.kind }) || (candidate.kind === "references" && writtenByMember(candidate, from, memberEdges))
          ? []
          : [{ from, confidence: EDGE_POLICY.relations.confidence, basis: candidate.kind === "references" ? "reference" as const : "relation" as const, derivation: "proven" as const, lines: candidate.at === undefined ? [] : [candidate.at.line] }];
      });
  }

  /**
   * Whether a type's written reference sits in a method of that type that is a source of `memberEdges`, the sources the
   * graph holds an edge to the target for: the dependence is the method's, and the type is reached as its owner, which
   * follows no one that only holds the type (ADR-0103). A place no method of the type holds an edge for stays the type's.
   */
  function writtenByMember(candidate: Relation, from: GraphSymbol, memberEdges: ReadonlySet<GraphNodeId>): boolean {
    const at = candidate.at;
    if (at === undefined || !(EDGE_POLICY.ownerKinds as readonly string[]).includes(from.kind)) return false;
    return methodsOf(from).some((method) => memberEdges.has(method.id) && method.file === at.path && method.startLine <= at.line && at.line <= method.endLine);
  }

  /**
   * The declaration a reference relation's source names, of the kinds its row admits; for a read of a constant the index
   * does not place that declaration of, the innermost declaration of those kinds that holds the place of the read.
   */
  function referenceSource(candidate: Relation, targetKind: string): GraphSymbol | undefined {
    const { from: kinds } = referenceRow(targetKind);
    const named = declarationAt(candidate.from, kinds);
    const at = candidate.at;
    if (named !== undefined || at === undefined || kinds !== EDGE_POLICY.constantReferences.from) return named;
    return symbolsInFile(at.path).filter((symbol) => kinds.includes(symbol.kind) && symbol.startLine <= at.line && at.line <= symbol.endLine).sort((a, b) => b.startLine - a.startLine || a.endLine - b.endLine)[0];
  }

  /** The uses of `node` through `this`, by its `this.` name or a bare call proven on `this`, made inside a type that declares it. */
  function ownUsesOf(node: GraphSymbol): InboundEdge[] {
    const owners = ownersOf(node);
    if (owners.length === 0) return [];
    const throughThis = `this.${node.name}`;
    const provenBare = (use: GraphUnresolvedReference): boolean => {
      const key = referenceKey(use);
      return use.kind === "calls" && use.name === node.name && key !== undefined && thisMemberCalls.has(key);
    };
    const uses = [...referencesThrough(node.file, throughThis), ...referencesThrough(node.file, node.name).filter(provenBare)];
    load(uses.map((use) => use.from));
    return uses.flatMap((use) => {
      const from = symbolOf(use.from);
      if (from === undefined || !owners.some((owner) => isInside(from, owner))) return [];
      const bare = use.name === node.name;
      const occurrence = bare ? uniqueUse(use) : undefined;
      if (occurrence !== undefined && uniqueAnchor(node)) settledUses.push({ key: declarationUseKey(declarationAnchor(node.file, node.name), occurrence), target: node.id, source: from.id });
      return [{ from, confidence: EDGE_POLICY.relations.confidence, basis: use.kind === "calls" && (bare || use.name === throughThis) ? "call" : "reference", derivation: "proven", lines: [use.line] }];
    });
  }


  const settledUses: { key: string; target: GraphNodeId; source?: GraphNodeId }[] = [];
  const uniqueAnchors = new Map<string, ReadonlySet<string>>();
  const uniqueAnchor = (node: GraphSymbol): boolean => {
    let unique = uniqueAnchors.get(node.file);
    if (unique === undefined) {
      const counts = new Map<string, number>();
      const collapsed = new Set<GraphNodeId>();
      for (const candidate of symbolsInFile(node.file)) {
        const implementation = corrections.overloads?.get(candidate.id);
        if (implementation !== undefined && collapsed.has(implementation)) continue;
        if (implementation !== undefined) collapsed.add(implementation);
        counts.set(candidate.name, (counts.get(candidate.name) ?? 0) + 1);
      }
      unique = new Set([...counts].filter(([, count]) => count === 1).map(([name]) => name));
      uniqueAnchors.set(node.file, unique);
    }
    return unique.has(node.name);
  };
  const uniqueByFile = new Map<string, ReadonlySet<string>>();
  const uniqueUse = (use: GraphUnresolvedReference): string | undefined => {
    let unique = uniqueByFile.get(use.file);
    if (unique === undefined) { unique = uniqueReferenceKeys(reader.unresolvedReferences([use.file])); uniqueByFile.set(use.file, unique); }
    const key = referenceKey(use);
    return key !== undefined && unique.has(key) && (validOccurrences === undefined || validOccurrences.has(key)) ? key : undefined;
  };
  const memberNames = new Set((memberUses ?? []).map((proof) => proof.member.symbol));
  const memberTargets = new Map<string, string>();
  const memberExpanded = new Map<string, GraphNodeId>();
  const memberCallers = new Map<GraphNodeId, InboundEdge[]>();
  let membersIndexed = false;
  const memberMatches = new Map<string, readonly GraphSymbol[]>();
  const memberSymbols = new Map<string, ReadonlyMap<string, readonly GraphSymbol[]>>();
  const memberReferences = new Map<string, ReadonlyMap<string, readonly GraphUnresolvedReference[]>>();
  const memberSiteKey = (site: { line: number; column: number; name: string; kind: string }): string => JSON.stringify([site.line, site.column, site.name, site.kind]);
  interface JoinedMember { member: GraphSymbol; from: GraphSymbol; occurrence: string; line: number; resource?: string }
  const joinedMembers = new Map<MemberUseOrigin, JoinedMember | undefined>();
  function joinMember(proof: MemberUseOrigin): JoinedMember | undefined {
    if (joinedMembers.has(proof)) return joinedMembers.get(proof);
    const matches = (ref: SymbolRef, kind: string): readonly GraphSymbol[] => {
      const key = JSON.stringify([kind, ref.path, ref.line, ref.symbol]);
      let found = memberMatches.get(key);
      if (found === undefined) {
        let symbols = memberSymbols.get(ref.path);
        if (symbols === undefined) {
          symbols = Map.groupBy(symbolsInFile(ref.path), (node) => JSON.stringify([node.kind, node.name]));
          memberSymbols.set(ref.path, symbols);
        }
        found = (symbols.get(JSON.stringify([kind, ref.symbol])) ?? []).filter((node) => joinsFact(node, ref));
        memberMatches.set(key, found);
      }
      return found;
    };
    const owners = [...EDGE_POLICY.injectableKinds, "function"].flatMap((kind) => matches(proof.owner, kind));
    const receivers = matches(proof.receiver, "class");
    const members = matches(proof.member, "method");
    const ownsMember = (member: GraphSymbol, receiver: GraphSymbol): boolean => { const memberOwners = ownersOf(member); return memberOwners.length === 1 && memberOwners[0]!.id === receiver.id; };
    if (proof.template === true) {
      const owner = owners[0];
      const result = owners.length === 1 && receivers.length === 1 && members.length === 1 && !isTestFile(proof.reference.file) && !isTestFile(owner!.file) && ownsMember(members[0]!, receivers[0]!)
        ? { member: members[0]!, from: owner!, occurrence: JSON.stringify([proof.reference.file, proof.reference.line, proof.reference.column, proof.reference.name]), line: proof.reference.line, ...(proof.reference.file === owner!.file ? {} : { resource: proof.reference.file }) }
        : undefined;
      joinedMembers.set(proof, result);
      return result;
    }
    let sites = memberReferences.get(proof.reference.file);
    if (sites === undefined) {
      sites = Map.groupBy(reader.unresolvedReferences([proof.reference.file]), (ref) => memberSiteKey({ ...ref, column: ref.column + 1 }));
      memberReferences.set(proof.reference.file, sites);
    }
    const refs = sites.get(memberSiteKey(proof.reference)) ?? [];
    let result: JoinedMember | undefined;
    if (owners.length === 1 && receivers.length === 1 && members.length === 1 && refs.length === 1 && !isTestFile(proof.reference.file)) {
      const use = refs[0]!;
      load([use.from]);
      const from = symbolOf(use.from);
      const occurrence = uniqueUse(use);
      const member = members[0]!;
      if (from !== undefined && occurrence !== undefined && isInside(from, owners[0]!) && holdsReference(from, use) && ownsMember(member, receivers[0]!)) result = { member, from, occurrence, line: use.line };
    }
    joinedMembers.set(proof, result);
    return result;
  }
  function indexMemberUses(): void {
    if (membersIndexed) return;
    membersIndexed = true;
    const joined = (memberUses ?? []).flatMap((proof) => { const use = joinMember(proof); return use === undefined ? [] : [{ ...use, substitutes: proof.substitutes, template: proof.template === true }]; });
    for (const [occurrence, group] of Map.groupBy(joined, (use) => use.occurrence)) {
      if (group.length !== 1) continue;
      const use = group[0]!;
      if (!use.template) {
        const anchor = declarationAnchor(use.member.file, use.member.name);
        /** A receiver a provider may replace settles its own member's place, but cannot exclude a substitute's homonym. */
        if (use.substitutes === undefined) memberTargets.set(occurrence, anchor);
        if (uniqueAnchor(use.member)) settledUses.push({ key: declarationUseKey(anchor, occurrence), target: use.member.id, source: use.from.id });
      }
      const callers = memberCallers.get(use.member.id) ?? [];
      callers.push({ from: use.from, confidence: EDGE_POLICY.relations.confidence, basis: "call", derivation: "proven", lines: [use.line], ...(use.resource === undefined ? {} : { resource: use.resource }), ...(use.substitutes === undefined ? {} : { substitutes: use.substitutes }) });
      memberCallers.set(use.member.id, callers);
    }
  }
  function provenMemberUsesOf(node: GraphSymbol): InboundEdge[] {
    if (!memberNames.has(node.name)) return [];
    indexMemberUses();
    if (uniqueAnchor(node)) memberExpanded.set(declarationAnchor(node.file, node.name), node.id);
    return memberCallers.get(node.id) ?? [];
  }

  /** The declarations the sources prove write a use of `node` that no other dependence of `found` already names. */
  function writtenUsesOf(node: GraphSymbol, found: readonly InboundEdge[]): InboundEdge[] {
    const named = new Set(found.map(({ from }) => from.id));
    return memberUsesOf((corrections.written?.held.get(node.id) ?? []).filter(({ from }) => !named.has(from.id)));
  }

  const memberUsesOf = (uses: readonly HeldMemberUse[]): InboundEdge[] =>
    uses.filter(({ from }) => !isTestFile(from.file)).map(({ from, line, calls, typed, writes, resource }) => ({ from, confidence: EDGE_POLICY.relations.confidence, basis: calls === true ? "call" : "reference", derivation: typed === true ? "typed" : "proven", lines: [line], ...(resource === undefined ? {} : { resource }), ...(writes === true ? { writes: [line] } : {}) }));

  type Gathered = InboundEdge & { provenance?: GraphEdge["provenance"] };
  function gather(node: GraphSymbol, contractChanged: boolean, reach?: OwnerReach, origins?: readonly GraphSymbol[]): Gathered[] {
    const members = corrections.members?.get(node.id);
    if (members !== undefined) return memberUsesOf(members);
    const rows = reach === undefined ? undefined : ownerRows(reach);
    const unreachable = (edge: GraphEdge): boolean => origins !== undefined && origins.every((origin) => corrections.disjoint?.has(receiverFitKey(origin.id, edge)) === true);
    const followed = followedEdgesInto(node).filter(({ edge, source }) => !isTestFile(source.file) && followsEdge({ kind: edge.kind, sourceKind: source.kind, targetKind: node.kind }) && !(edge.kind === "calls" && unreachable(edge)));
    const into = rows === undefined ? followed : followed.filter(({ edge }) => rows.edges.includes(edge.kind));
    const direct: Gathered[] = into.map(({ edge, source, moved }) => ({
      from: source,
      ...(moved === true && corrections.settled?.get(edgeKey(edge)) !== "typed" ? { confidence: edgeConfidence(edge), derivation: "proven" as const } : followedEdge(edge, corrections.settled?.get(edgeKey(edge)))),
      basis: CALL_EDGE_KINDS.includes(edge.kind) ? ("call" as const) : ("reference" as const),
      lines: edge.line === null ? [] : [edge.line],
      provenance: edge.provenance,
    }));
    const bridged = rows === undefined ? [...direct, ...bridgesOf(node, contractChanged), ...provenMemberUsesOf(node), ...ownUsesOf(node)] : direct;
    const related = [...bridged, ...relatedTo(node, rows?.relations)];
    const found = rows === undefined ? [...related, ...writtenUsesOf(node, related)] : related;
    /** Individual target lookups do not prove incoming-reference coverage. */
    const whole = rows === undefined ? [...found, ...importersOf(node, found.length === 0)] : found;
    return whole.filter(({ from }) => from.id !== node.id);
  }

  const callersCache = new Map<string, InboundEdge[]>();
  function callersOf(node: GraphSymbol, contractChanged: boolean, reach?: OwnerReach, origins?: readonly GraphSymbol[]): InboundEdge[] {
    const key = `${node.id}:${contractChanged}:${reach ?? "whole"}:${origins === undefined ? "any" : origins.map(({ id }) => id).toSorted().join(",")}`;
    let callers = callersCache.get(key);
    if (callers === undefined) {
      callers = strongestPerSymbol(gather(node, contractChanged, reach, origins).map(({ provenance: _, ...edge }) => edge)).sort((a, b) => comparePosition(a.from, b.from));
      callersCache.set(key, callers);
    }
    return callers;
  }

  function occurrencesOf(node: GraphSymbol, origins?: readonly GraphSymbol[]): InboundOccurrence[] {
    const kept = new Map<string, InboundOccurrence>();
    for (const edge of gather(node, false, undefined, origins)) {
      for (const line of edge.lines.length === 0 ? [undefined] : edge.lines) {
        const occurrence: InboundOccurrence = {
          from: edge.from,
          ...(line === undefined ? {} : { line }),
          ...(edge.resource === undefined ? {} : { resource: edge.resource }),
          ...(line !== undefined && edge.writes?.includes(line) === true ? { writes: true as const } : {}),
          basis: edge.basis,
          derivation: edge.derivation,
          confidence: edge.confidence,
          provenance: edge.provenance ?? null,
          ...(edge.bridge === undefined ? {} : { bridge: edge.bridge }),
          ...(edge.substitutes === undefined ? {} : { substitutes: edge.substitutes }),
        };
        const key = occurrenceKey(occurrence);
        const held = kept.get(key);
        if (held === undefined || (held.provenance === "heuristic" && occurrence.provenance !== "heuristic") || (held.provenance === occurrence.provenance && occurrence.confidence > held.confidence)) kept.set(key, occurrence);
      }
    }
    return [...kept.values()].sort(compareOccurrences);
  }

  return {
    callersOf,
    occurrencesOf,
    ownersOf: (node) => (corrections.members?.has(node.id) === true ? [] : ownersOf(node)),
    settledUses: (expanded, reached) => new Set(settledUses
      .filter((use) => (expanded === undefined || expanded.has(use.target)) && (use.source === undefined || reached === undefined || reached.has(use.source)))
      .map((use) => use.key)),
    memberProofs: (expanded) => ({
      targets: memberTargets,
      expanded: new Set([...memberExpanded].filter(([, id]) => expanded === undefined || expanded.has(id)).map(([anchor]) => anchor)),
    }),
    followed: () => followed,
  };
}

/** The one place an occurrence is counted: its source, line, resource, basis and the settlement that changes what it proves. */
export function occurrenceKey(occurrence: InboundOccurrence): string {
  return JSON.stringify([occurrence.from.id, occurrence.line ?? null, occurrence.resource ?? null, occurrence.basis, occurrence.bridge ?? null, occurrence.substitutes !== undefined]);
}

/** The order every list of a symbol's occurrences keeps: by source, then the place, then the basis. */
export function compareOccurrences(a: InboundOccurrence, b: InboundOccurrence): number {
  return comparePosition(a.from, b.from) || (a.line ?? Infinity) - (b.line ?? Infinity) || compareText(a.basis, b.basis);
}

function strongestPerSymbol(edges: readonly InboundEdge[]): InboundEdge[] {
  const gathered = new Map<GraphNodeId, { edge: InboundEdge; calls: boolean }>();
  const ordered = edges.toSorted((a, b) =>
    (a.lines[0] ?? Infinity) - (b.lines[0] ?? Infinity) ||
    compareText(a.basis, b.basis) ||
    compareText(a.bridge ?? "", b.bridge ?? "") ||
    compareText(a.resource ?? "", b.resource ?? "") ||
    Number(a.substitutes !== undefined) - Number(b.substitutes !== undefined));
  for (const edge of ordered) {
    const held = gathered.get(edge.from.id);
    let selected = held?.edge;
    if (selected === undefined || edge.confidence > selected.confidence) selected = edge;
    else if (edge.confidence === selected.confidence && edge.basis === selected.basis && edge.derivation === selected.derivation && edge.bridge === selected.bridge && edge.resource === selected.resource && edge.substitutes === selected.substitutes) {
      const writes = [...new Set([...selected.writes ?? [], ...edge.writes ?? []])].sort((a, b) => a - b);
      selected = { ...selected, lines: [...new Set([...selected.lines, ...edge.lines])].sort((a, b) => a - b), ...(writes.length === 0 ? {} : { writes }) };
    }
    gathered.set(edge.from.id, {
      edge: selected,
      calls: (held?.calls ?? false) || (edge.hasCall ?? edge.basis === "call"),
    });
  }
  return [...gathered.values()].map(({ edge, calls }) => ({ ...edge, hasCall: calls }));
}
