import { isSeedable } from "../../domain/change/seeds.ts";
import { profileOf } from "../../domain/languages/profiles.ts";
import { mayRunDeclarationOf } from "../../domain/languages/call-targets.ts";
import { replacesMember } from "../../domain/languages/javascript-prototypes.ts";
import { CALL_EDGE_KINDS, EDGE_POLICY, FIELD_KINDS, isClassKind } from "../../domain/impact/edge-policy.ts";
import { declarationAnchor, placeAt, repositoryWideCut } from "../../domain/impact/impact-cuts.ts";
import { sortedUnique } from "../../domain/impact/importers-fact.ts";
import { branchesOf, declarationPath } from "../../domain/shared/declaration-tree.ts";
import { compareText, joinsFact } from "../../domain/shared/code-node.ts";
import { boundCut, CAPABILITY_ABSENT, distinctEvidence, type CallCause, type Evidence, type Cut, type CutReason, type CutSubReason } from "../../domain/shared/fact.ts";
import { calleeOf, compactSpelling, compareOccurrence, receiverOf, type OrderedPlace } from "../../domain/shared/call-place.ts";
import type { TraceVia } from "../../domain/trace/trace-fact.ts";
import type { ExternalCall, TraceDeclaration, WalkedStep } from "../../domain/trace/trace-tree.ts";
import type { DeclaredCallable, DeclaredMemberNames, FunctionValueCall, HeldValue, MemberWrite, ReceiverBinding } from "../../ports/declared-member-names.port.ts";
import type { CodeGraphReader, GraphEdge, GraphNodeId, GraphSymbol, GraphUnresolvedReference } from "../../ports/code-graph.port.ts";
import type { DeclaredType, DispatchTargets, ImplementedDeclarations, ImplicitChain, ImportOrigins, MethodPlace, ReceiverMethod, ReplacedRoots, UnprovenCause } from "../../ports/import-origins.port.ts";
import type { TraceBudget } from "../../ports/trace-queries.port.ts";
import { createGraphNavigation, placedBetween, placedMember, SUPERTYPE_EDGES } from "../navigation/graph-navigation.ts";
import { containmentTree } from "../navigation/containment-tree.ts";
import { MEMBER_KINDS, type EdgeTarget, type EdgeTargets, type FollowedEdge } from "../navigation/edge-targets.ts";
import type { CallPlace, ReceiverProof } from "../navigation/call-binder.ts";
import { unsettledBy, type DeclarationUses, type UnresolvedIn } from "../navigation/declaration-uses.ts";
import { callEdgesOf, placeKey, valueEdgesOf, type OwnedCall, type ReconciledCalls } from "../navigation/reconciled-calls.ts";
import { causeOfBinding, causeOfProof, causeOfReading, memberSiteOf, outsideDispatchOf, receiverSiteOf, type CallBinding, type CallBindings, type DeclaredBinding, type OutsideDispatch } from "../navigation/call-binding.ts";
import { indexedDeclaration, isWrittenAt, type ModelDeclaration } from "../navigation/declaration-model.ts";
import { provenKey } from "../navigation/proven-calls.ts";
import type { TypedPlace, TypeTarget } from "../../ports/type-bindings.port.ts";
import { buildsValue, comparePositions, containsPosition, declarationSpan, executesInBody, owningBody, type SourceSpan } from "../../domain/shared/owning-body.ts";

type TraceNode = GraphSymbol | ModelDeclaration;

/** What a body passes as a value runs later, if at all; only code can. */
const DEFERRED_KINDS: readonly string[] = ["function", "method"];

/** Declarations a supertype reference can name. */
const TYPE_KINDS: readonly string[] = EDGE_POLICY.ownerKinds;

/** Declarations whose syntax says whether they have a body and whether a subtype can override them. */
const CALLABLE_KINDS: readonly string[] = ["method", "function"];

/** Declarations a construction the language supplies can stand for. */
const CLASS_KINDS: readonly string[] = ["class"];

/** What a trace can start from: what an impact walk seeds, or a property or field whose initializer makes calls. */
export function isTraceRoot(store: CodeGraphReader, unresolvedIn: UnresolvedIn, syntaxCalls: ReadonlySet<GraphNodeId> = new Set()): (symbol: GraphSymbol) => boolean {
  return (symbol) =>
    isSeedable(symbol) ||
    ((FIELD_KINDS as readonly string[]).includes(symbol.kind) &&
      (syntaxCalls.has(symbol.id) || callEdgesOf(store, symbol).length > 0 || unresolvedIn(symbol.file).some((reference) => reference.from === symbol.id && CALL_EDGE_KINDS.includes(reference.kind))));
}

export interface TraceWalkInput {
  store: CodeGraphReader;
  /** The query's one read of each file's unresolved references, shared with root selection. */
  unresolvedIn: UnresolvedIn;
  origins: ImportOrigins;
  /** Where each resolved edge really points, judged by the one owner of that decision. */
  targets: EdgeTargets;
  /** What the calls the index left without a target bind to, through the targets' binder. */
  bindings: CallBindings;
  /** The uses of each declaration the walk reads. */
  uses: DeclarationUses;
  /** Each declaration's calls, the index's and the syntax's aligned. */
  reconciled: ReconciledCalls;
  /** Whether a path is inside the declared scope: a declaration outside it cannot make a call repository code. */
  inScope: (path: string) => boolean;
  /**
   * The in-scope sources that declare each member name in a value position, by name, sorted; read when R6 first needs it.
   * The index holds no node for some of those declarations (an object-literal key outside a top-level initializer, a
   * record component), so a name only they declare still runs repository code.
   */
  memberDeclarations: () => Promise<ReadonlyMap<string, readonly string[]>>;
  /** The writes that may give a member or a variable another function than its declaration states, over the in-scope sources. */
  memberWrites?: () => Promise<readonly PlacedWrite[]>;
  /**
   * What a source's syntax states, read once per file: its callables, for each method the walk expands, and the member
   * calls whose receiver it binds to a function value, for a member call R6 reaches.
   */
  syntaxOf: (file: string) => Promise<DeclaredMemberNames>;
  budget: TraceBudget;
  entered?: ReadonlySet<GraphNodeId>;
  /** What the type checker binds each call to over the declared build outputs, by `provenKey` (`typedCallsOf`), and the declarations of a file it may name; absent without one. */
  typed?: { calls: ReadonlyMap<string, TypeTarget>; declarationsIn: (file: string) => Promise<readonly ModelDeclaration[]> };
  /** The supertype methods each method implements or overrides, as the reading's language packs prove them, read when dispatch first needs it. */
  implemented?: () => Promise<ReadonlyMap<GraphNodeId, ImplementedDeclarations>>;
  /** The roots an entrypoint starts at, of which a class (a UI route's component) runs as a page (R9), and what a component runs as one; absent without such a root. */
  pages?: { roots: ReadonlySet<GraphNodeId>; of: (component: GraphSymbol) => Promise<PagePlan | undefined> };
  signal?: AbortSignal;
}

export type PlacedWrite = MemberWrite & { file: string };

/** What a component runs as a page, beside its constructor and field initializers. */
export interface PagePlan {
  /** The members the framework calls itself, in the order it calls them. */
  lifecycle: readonly string[];
  /** What template rendering calls, in template text order. */
  render?: PagePlan["handlers"];
  /** What event bindings call, in template text order: an own member, the method a proof names, or any other call by its spelling, with why none is named where the template says so. */
  handlers: readonly ({ file: string; line: number; column: number } & ({ member: string } | { runs: TraceNode; value?: LibraryValue } | { calls: string; cause?: CutSubReason }))[];
  /** The declarations its template uses, in template order. */
  children: readonly GraphSymbol[];
  cuts: readonly Cut[];
}

export interface TraceWalk {
  /** One per root, in the order given. */
  roots: readonly WalkedStep[];
  cuts: readonly Cut[];
  expanded: number;
  evidence: readonly Evidence[];
  /** Each class walked as a construction, with the lines its own body runs there; its field initializers are steps of their own. */
  constructions: ReadonlyMap<WalkedStep, readonly number[]>;
}

/**
 * What an external leaf names: a module, or the member path it calls from a global (none for a call nothing roots) and
 * the member. `open` when the call may run anything below its path. Beyond its path, the receiver may inherit the member
 * from any prototype: no syntax proves a receiver's whole prototype chain, so a write of the member on any prototype
 * replaces it.
 */
type LeafRoot = { module: string } | { path: readonly string[]; member: string; open?: true };

/** A call as its source writes it: its spelling and its 1-based line. */
type WrittenCall = Pick<GraphUnresolvedReference, "file" | "line" | "name">;

/** The leaf root of a call on an instance of a type from outside the repository: its module, or `<global>.prototype.<member>`. */
function rootOfHolds(holds: string, member: string): LeafRoot {
  const at = holds.lastIndexOf("#");
  const module = holds.slice(0, at);
  return module === "global" ? instanceOf(holds.slice(at + 1), member) : { module };
}

function instanceOf(global: string, member: string): LeafRoot {
  return { path: [global, "prototype", member], member };
}

/** A call's path from the global after any name that holds the global object itself. */
function fromGlobal(path: readonly string[], globalObjects: ReadonlySet<string>): readonly string[] {
  let start = 0;
  while (start < path.length - 1 && globalObjects.has(path[start]!)) start += 1;
  return path.slice(start);
}

/** A call on a type from outside the repository, `<module>#<name>`, is a leaf under its module; `global#<name>` is a global. */
function externalOf(holds: string, name: string): ExternalCall {
  const module = holds.slice(0, holds.lastIndexOf("#"));
  return module === "global" ? { kind: "global", name } : { kind: "import", module, name };
}

/** The leaf of a call on a receiver outside the repository, in the best shape its answer states (ADR-0133 decision 6), and what the repository must not replace. */
function leafOf(outside: OutsideDispatch | undefined, name: string, spelled: string): { call: ExternalCall; root: LeafRoot } {
  if (outside?.global === true) return { call: { kind: "global", name: spelled }, root: instanceOf(outside.type, name) };
  if (outside?.module !== undefined) return { call: { kind: "import", module: outside.module, name: spelled }, root: { module: outside.module } };
  return { call: { kind: "unnamed", name: spelled }, root: { path: [], member: name } };
}

/** The leaf of a call whose receiver a proof states to hold a value from outside the repository that no provider may replace; none for any other proof. */
function provenLeafOf(proof: ReceiverProof, name: string, spelled: string): { call: ExternalCall; root: LeafRoot } | undefined {
  if (proof.link === "syntax") return proof.holds.kind === "literal" ? { call: { kind: "global", name: spelled }, root: instanceOf(proof.holds.type, name) } : undefined;
  const holds = proof.link === "external" ? proof.holds : (proof.link === "field" || proof.link === "local") && proof.replaceable !== true && "external" in proof.holds ? proof.holds.external : undefined;
  return holds === undefined ? undefined : { call: externalOf(holds, spelled), root: rootOfHolds(holds, name) };
}

type JoinPoint = "unproven" | "none";

/**
 * The library code a call of a value runs. `hands`: a function of the repository may be in what makes the value at the
 * declaration, `hidden` when it may be in what a call of the repository returned there. `through`: the declarations it is
 * read through below that one. `ofReceiver`: the call is of a member of the value, so its library code is the caller's and
 * what the value was handed runs later, if at all.
 */
interface LibraryValue {
  leaf: ExternalCall;
  hands?: "shown" | "hidden";
  ofReceiver?: true;
  through: readonly { node: TraceNode; hands?: "shown" | "hidden" }[];
}

/**
 * What one run of a declaration runs: the function values it calls itself (`executesInBody`) and, for a call of the value
 * the declaration holds, nothing of what built the value (`buildsValue`).
 */
interface ValueRun {
  functions: readonly SourceSpan[];
  calledValue?: SourceSpan;
}

const WHOLE: ValueRun = { functions: [] };

type Child = ({ symbol: GraphSymbol; declaration?: never } | { declaration: ModelDeclaration; symbol?: never }) & {
  place: OrderedPlace;
  via: TraceVia;
  deferred?: true;
  /** A class that stands for the constructor the language supplies it, walked as that construction. */
  construction?: true;
  /** A call that is not virtual runs this declaration itself: no dispatch is read below it (ADR-0087 decision 5). */
  exact?: true;
  /** What a call of a value runs, when the type checker proves a library made it. */
  value?: LibraryValue;
  /** A member the page's own plan calls: it runs there, beside being built. */
  called?: true;
  /** A call on `this`, bare or on `super`: the receiver of the body that makes it is the one the declaration runs on. */
  thisCall?: true;
}

function joinPointOf(child: Child, parent: JoinPoint): JoinPoint {
  if (child.construction) return "none";
  if (child.via === "dispatch") return parent;
  return "unproven";
}

/** A call of a body, by its place; `unlisted` when what leaves the repository there is no call the body makes. */
interface BodyCall {
  file: string;
  line: number;
  column: number;
  name: string;
  deferred?: true;
  unlisted?: true;
}

interface Body {
  children: Child[];
  external: ExternalCall[];
  cuts: Cut[];
  /** Every call the body writes. */
  written: readonly BodyCall[];
  /** For a class walked as a construction, the lines of the calls its own body makes there, sorted. */
  runs?: readonly number[];
}

/**
 * Outbound from the roots in one depth-first pre-order traversal, which alone decides depth, the expansions charge, cuts
 * and `seen`: a declaration is expanded at its first occurrence within the bounds, and an occurrence a bound stops is a
 * cut that leaves it free to expand at a later, shallower one. Every read is cached for this walk only.
 */
export async function walkTrace(roots: readonly TraceNode[], input: TraceWalkInput): Promise<TraceWalk | "aborted"> {
  const { store, unresolvedIn, origins, targets, bindings, uses, reconciled, inScope, memberDeclarations, syntaxOf, budget, pages, signal } = input;
  const binder = targets.binder;
  const navigation = createGraphNavigation(store, () => false);
  const callsFrom = (node: GraphSymbol): readonly GraphUnresolvedReference[] => uses.referencesFrom(node, CALL_EDGE_KINDS);

  /** The declarations of a name a call written in `from` may run. */
  const declarationsNamed = (name: string, from: string): readonly GraphSymbol[] => bindings.namedDeclarations(name, from);
  /** What `x.<name>` written in `from` can run: any declaration of that name a value can be, so only type-only kinds leave it out. */
  const membersNamed = (name: string, from: string): readonly GraphSymbol[] => bindings.namedDeclarations(name, from, true);

  const anchorOf = (symbol: TraceNode): string => declarationAnchor(symbol.file, symbol.name);

  const pathsByFile = new Map<string, ReadonlyMap<GraphNodeId, string>>();
  /** A candidate by its file and the dotted containment path the outline gives it, so two members of one name tell their owners apart. */
  const candidateOf = (symbol: GraphSymbol): string => {
    let paths = pathsByFile.get(symbol.file);
    if (paths === undefined) {
      paths = new Map(branchesOf(containmentTree(store, store.symbolsInFiles([symbol.file]))).map((branch) => [branch.declaration.id, declarationPath(branch)]));
      pathsByFile.set(symbol.file, paths);
    }
    const path = paths.get(symbol.id) ?? symbol.name;
    return [...paths.values()].filter((candidate) => candidate === path).length > 1
      ? placeAt(symbol.file, symbol.startLine, path)
      : declarationAnchor(symbol.file, path);
  };
  /**
   * The place reads `<path>:<line> <spelling>`: the path is repository-relative and the line digits, so the first
   * `:<digits>` followed by a space ends the path, whatever spaces the path or the spelling hold; only a path that
   * itself holds `:<digits> ` reads differently.
   */
  /** A source's callables by name and its function-value calls by place, built once per file for the walk. */
  const syntaxIndexOf = memoizedBy((file: string) => file, async (file): Promise<SyntaxIndex> => {
    const { callables, functionValueCalls } = await syntaxOf(file);
    const byName = new Map<string, DeclaredCallable[]>();
    for (const callable of callables) byName.set(callable.name, [...(byName.get(callable.name) ?? []), callable]);
    return { callables: byName, functionValueCalls: new Set(functionValueCalls.map(functionValueKey)) };
  });
  let replacedRoots: Promise<ReplacedRoots> | undefined;
  /**
   * Whether the repository declares or writes a path that covers what an external leaf calls, writes the member on a
   * prototype the receiver may inherit, or writes through the leaf's package.
   */
  const isReplaced = async (root: LeafRoot): Promise<boolean> => {
    const { paths, globalObjects, packages } = await (replacedRoots ??= origins.replacedRoots(signal));
    if ("module" in root) return [...packages].some((name) => root.module === name || root.module.startsWith(`${name}/`));
    const path = fromGlobal(root.path, globalObjects);
    return paths.some((written) => replacesMember(written, path, root.member, root.open));
  };
  /** The 1-based place a reference is written at, which the binder reads a call by. */
  const placeOf = (reference: GraphUnresolvedReference): CallPlace => ({ file: reference.file, line: reference.line, column: reference.column + 1 });
  /** What the binder proves the receiver of a member call holds; nothing without a binder. */
  const receiverAt = async (body: GraphSymbol, reference: GraphUnresolvedReference, member: string, receiver: string, spelling?: string): Promise<ReceiverProof> =>
    binder === undefined ? { link: "none" } : binder.receiverOf({ body, ...placeOf(reference), member, receiver, ...(spelling === undefined ? {} : { spelling }) });
  /** The call each cut of a walked body stands for, which the type checker may settle (`settledByType`). */
  const cutCalls = new WeakMap<Cut, BodyCall>();
  const cutOfCall = (cut: Cut, { file, line, column, name }: BodyCall): Cut => {
    cutCalls.set(cut, { file, line, column, name });
    return cut;
  };
  const unresolvedAt = (reference: GraphUnresolvedReference, declarations: readonly GraphSymbol[], reason?: CutReason, subReason?: CutSubReason): Cut =>
    cutOfCall(callCut(placeAt(reference.file, reference.line, reference.name), sortedUnique([...reference.candidates, ...declarations.map(candidateOf)]), reason, subReason), reference);
  /**
   * The types a type extends or implements: the index's edges, and a parameterized supertype (`Port<T>`) the index left
   * unresolved, which names every type declaration of its raw name.
   */
  const supertypesOf = memoizedBy((type: GraphSymbol) => type.id, (type): readonly GraphSymbol[] => {
    const edges = navigation.supertypeEdgesOf(type);
    const parameterized = unresolvedIn(type.file)
      .filter((reference) => reference.from === type.id && SUPERTYPE_EDGES.includes(reference.kind) && reference.name.includes("<"))
      .flatMap((reference) => store.declarationsNamed([rawTypeName(reference.name)]).filter((declared) => TYPE_KINDS.includes(declared.kind)));
    return [...edges.flatMap((edge) => navigation.symbolOf(edge.target) ?? []), ...parameterized];
  });
  /** Every type above `type`, through any number of supertypes. */
  const ancestorsOf = memoizedBy((type: GraphSymbol) => type.id, (type): ReadonlySet<GraphNodeId> => {
    const above = new Set<GraphNodeId>();
    for (let frontier = [type]; frontier.length > 0; ) {
      frontier = frontier.flatMap(supertypesOf).filter((next) => next.id !== type.id && !above.has(next.id));
      for (const next of frontier) above.add(next.id);
    }
    return above;
  });
  const isBelow = (type: GraphSymbol, owners: ReadonlySet<GraphNodeId>): boolean => {
    const above = ancestorsOf(type);
    return [...owners].some((owner) => above.has(owner));
  };
  /** The one type that declares `symbol`; none when it has no owner or several. */
  const typeOf = (symbol: GraphSymbol): GraphSymbol | undefined => {
    const owners = navigation.ownersOf(symbol).filter((owner) => TYPE_KINDS.includes(owner.kind));
    return owners.length === 1 ? owners[0] : undefined;
  };
  const inLineage = (type: GraphSymbol, above: GraphSymbol): boolean => above.id === type.id || ancestorsOf(type).has(above.id);
  /**
   * The type `this` denotes in a body of `declaring`'s: the receiver the walk entered the body through when `declaring` is
   * in its lineage, which a call on `this` runs as a value of, and otherwise `declaring` itself.
   */
  const receiverIn = (entered: GraphSymbol | undefined, declaring: GraphSymbol | undefined): GraphSymbol | undefined =>
    entered !== undefined && declaring !== undefined && inLineage(entered, declaring) ? entered : declaring;
  /** Whether a declaration can run on a value of `receiver` or of a type below it: a type of its lineage or one below it declares it. */
  const runsFor = (receiver: GraphSymbol, declaration: GraphSymbol): boolean =>
    navigation.ownersOf(declaration).some((owner) => inLineage(receiver, owner) || isBelow(owner, new Set([receiver.id])));
  /** What a value of `receiver` can run among `declarations`; all of them when it can run none of them or the receiver is not known. */
  const runnableBy = <T extends GraphSymbol>(receiver: GraphSymbol | undefined, declarations: readonly T[], none = false): readonly T[] => {
    if (receiver === undefined) return declarations;
    const kept = declarations.filter((declaration) => runsFor(receiver, declaration));
    return kept.length > 0 || none ? kept : declarations;
  };
  /**
   * The members of the same name, of `kinds`, that any type below `owners` declares: a re-declaration in an interface
   * counts, since a body or a type below it may still replace the call. One whose language pack proves the supertype
   * methods it implements or overrides, without `symbol` among them, is an overload and replaces nothing.
   */
  const implementationsBelow = async (symbol: GraphSymbol, owners: readonly GraphSymbol[], kinds: readonly string[] = ["method"]): Promise<GraphSymbol[]> => {
    const ownerIds = new Set(owners.map((owner) => owner.id));
    const below = store
      .declarationsNamed([symbol.name])
      .filter((method) => kinds.includes(method.kind) && navigation.ownersOf(method).some((type) => !ownerIds.has(type.id) && isBelow(type, ownerIds)));
    if (below.length === 0 || input.implemented === undefined) return below;
    const implemented = await input.implemented();
    return below.filter((method) => {
      const answer = implemented.get(method.id);
      return answer === undefined || answer.kind === "unknown" || placesDeclaration(answer.declarations, symbol);
    });
  };
  const dispatchCut = (symbol: GraphSymbol, implementations: readonly GraphSymbol[], subReason: CutSubReason, cause: readonly string[] = []): Cut =>
    callCut(placeAt(symbol.file, symbol.startLine, symbol.name), sortedUnique(implementations.map(candidateOf)), "dispatch", subReason, cause);
  /** Unresolved heritage may hide a runtime override, even when the binding identifies a declaration. */
  const executionProven = (type: GraphSymbol, member: string): boolean => {
    const lineage = new Set([type.id, ...ancestorsOf(type)]);
    return !store.declarationsNamed([member]).some((declared) => declared.kind === "method" && navigation.ownersOf(declared).some((owner) => !lineage.has(owner.id) && [owner, ...[...ancestorsOf(owner)].flatMap((id) => navigation.symbolOf(id) ?? [])].some((above) =>
      unresolvedIn(above.file).some((reference) => reference.from === above.id && SUPERTYPE_EDGES.includes(reference.kind) && !reference.name.includes("<")) ||
      navigation.supertypeEdgesOf(above).some((edge) => !TYPE_KINDS.includes(navigation.symbolOf(edge.target)?.kind ?? "")))));
  };
  /**
   * The method bodies the proof names, each the one method the index places there; none when one is not placed so.
   */
  const placedBodies = (targets: DispatchTargets): GraphSymbol[] | undefined => {
    if (targets.kind === "unknown") return undefined;
    const placed = targets.bodies.map((body) => placedMethod(body));
    return placed.every((symbol) => symbol !== undefined) ? placed : undefined;
  };
  /** A method a type variable's bound names proves the dependence, never what runs: trace holds it unproven (RFC-0013 R5). */
  const executed = (method: ReceiverMethod): ReceiverMethod => (method.kind === "method" && method.bound === true ? { kind: "unproven" } : method);
  /**
   * The one declaration of `kinds` the index places between a declaration's first token and its name. The index holds a
   * record's methods as functions of no container, so a proof of the method a call names accepts either kind.
   */
  const placedMethod = ({ file, start, nameLine }: Omit<Extract<ReceiverMethod, { kind: "method" }>, "kind">, kinds: readonly string[] = ["method"]): GraphSymbol | undefined => placedBetween(store, file, start, nameLine, kinds);
  const declaredOf = async (symbol: GraphSymbol): Promise<DeclaredCallable | undefined> =>
    (await syntaxIndexOf(symbol.file)).callables.get(symbol.name)?.find(({ start, nameLine }) => start <= symbol.startLine && symbol.startLine <= nameLine);
  /**
   * What dispatch may run instead of the body the walk reads, from the declaration's own syntax: a body-less callable
   * runs whatever implements it, so the sources' declared hierarchy names every body it may run (R7): one is expanded in
   * place, several are a cut listing them, and without that proof, or with no body, it is a cut listing every declaration
   * of its name below its owners, or none; a static, private or final one with a body runs it; an overridable one with a body is a cut
   * only when a type below its owner declares its name, listing those declarations. A declaration its syntax does not
   * state is a cut when an interface owns it.
   */
  const unboundDispatch = async (symbol: GraphSymbol, receiver?: GraphSymbol): Promise<Dispatch | undefined> => {
    if (!CALLABLE_KINDS.includes(symbol.kind)) return undefined;
    const declared = await declaredOf(symbol);
    const owners = navigation.ownersOf(symbol);
    if (declared === undefined) {
      const interfaces = owners.filter((owner) => owner.kind === "interface");
      return interfaces.length === 0 ? undefined : { cut: dispatchCut(symbol, runnableBy(receiver, await implementationsBelow(symbol, interfaces)), "unproven") };
    }
    if (!declared.body) {
      const [targets] = await origins.dispatchTargets([{ file: symbol.file, line: symbol.startLine, name: symbol.name }], signal);
      const placed = targets === undefined ? undefined : placedBodies(targets);
      const bodies = placed === undefined ? undefined : runnableBy(receiver, placed);
      if (bodies === undefined || bodies.length === 0) return { cut: dispatchCut(symbol, runnableBy(receiver, await implementationsBelow(symbol, owners)), (targets?.kind === "unknown" ? targets.reason : undefined) ?? "unproven", targets?.kind === "unknown" ? targets.cause : undefined) };
      return bodies.length === 1 ? { to: bodies[0]!, alternatives: bodies } : { cut: dispatchCut(symbol, bodies, "several-bodies"), alternatives: bodies };
    }
    if (!declared.overridable) return undefined;
    const overriders = runnableBy(receiver, await implementationsBelow(symbol, owners), true);
    return overriders.length === 0 ? undefined : { cut: dispatchCut(symbol, overriders, "overridable") };
  };
  /** The declarations an `unproven` reading offers, each placed by the index; none when it offers none or one is not placed. */
  const offeredBy = (reading: ReceiverMethod): { declarations: readonly GraphSymbol[]; open: boolean } | undefined => {
    if (reading.kind !== "unproven" || reading.candidates === undefined || reading.candidates.length === 0) return undefined;
    const placed = reading.candidates.map((place) => placedMethod(place, CALLABLE_KINDS));
    return placed.every((symbol) => symbol !== undefined) ? { declarations: placed, open: reading.open === true } : undefined;
  };
  /** Whether the language packs prove `method` overrides or implements `other`. */
  const overrides = async (method: GraphSymbol, other: GraphSymbol): Promise<boolean> => {
    const answer = (await input.implemented?.())?.get(method.id);
    return answer?.kind === "declarations" && placesDeclaration(answer.declarations, other);
  };
  /**
   * What a call can run among the declarations its reading offers, which are every repository declaration it can run: those
   * a value of the receiver `this` denotes can run, when the call is on `this`; and, unless an outside type leaves the
   * hierarchy open, the one body when no other declaration runs instead of it, because it overrides them, they are
   * abstract methods of a class above it, they sit with it above the receiver's own lineage, or the dispatch of each names
   * it alone; else the declarations left.
   */
  const runsOnly = async (offered: { declarations: readonly GraphSymbol[]; open: boolean } | undefined, receiver: GraphSymbol | undefined): Promise<{ to: GraphSymbol; candidates?: undefined } | { to?: undefined; candidates: readonly GraphSymbol[] } | undefined> => {
    if (offered === undefined) return undefined;
    const among = runnableBy(receiver, offered.declarations);
    if (offered.open) return { candidates: among };
    const withBody = new Set<GraphNodeId>();
    for (const declaration of among) if ((await declaredOf(declaration))?.body === true) withBody.add(declaration.id);
    const only = withBody.size === 1 ? among.find((declaration) => withBody.has(declaration.id))! : undefined;
    if (only === undefined) return { candidates: among };
    const replaced = async (other: GraphSymbol): Promise<boolean> => {
      if (other.id === only.id || (await overrides(only, other))) return true;
      const declared = await declaredOf(other);
      if (declared === undefined || declared.body) return false;
      const [owner, holder] = [typeOf(other), typeOf(only)];
      if (owner !== undefined && holder !== undefined && isClassKind(owner.kind) && isBelow(holder, new Set([owner.id]))) return true;
      if (receiver !== undefined && owner !== undefined && holder !== undefined && inLineage(receiver, owner) && inLineage(receiver, holder)) return true;
      return (await unboundDispatch(other, receiver))?.to?.id === only.id;
    };
    for (const other of among) if (!(await replaced(other))) return { candidates: among };
    return { to: only };
  };
  /** The constructors that accept the number of arguments the construction at `site` writes; all of them when either count is unknown. */
  const acceptingArguments = async (constructors: readonly GraphSymbol[], site: { file: string; line: number; column: number; name: string }): Promise<readonly GraphSymbol[]> => {
    if (constructors.length < 2 || origins.argumentCounts === undefined || origins.acceptedCounts === undefined) return constructors;
    const [written] = await origins.argumentCounts([{ file: site.file, line: site.line, column: site.column + 1, member: site.name }], signal);
    if (written?.kind !== "count") return constructors;
    const accepted = await origins.acceptedCounts(constructors.map(({ file, startLine, name }) => ({ file, start: startLine, name })), signal);
    const kept = constructors.filter((_, index) => {
      const counts = accepted[index];
      return counts?.kind !== "counts" || (counts.upward === true ? written.count >= counts.count : written.count === counts.count);
    });
    return kept.length > 0 ? kept : constructors;
  };
  /** An edge the reverse families leave for its outside receiver or for a member only the syntax states is kept here for the receiver reading to settle: as an external call, a step, or a cut (ADR-0079, ADR-0093). */
  const heldAtReceiver = (verdict: EdgeTarget): EdgeTarget => {
    if (verdict.kind !== "drop") return verdict;
    if (verdict.root.kind === "outside-receiver") return verdict.root.receiver === undefined ? { kind: "keep" } : { kind: "keep", receiver: verdict.root.receiver, derivation: "name-match" };
    return verdict.root.kind === "syntax-member" ? { kind: "keep", receiver: verdict.root.receiver, derivation: "name-match" } : verdict;
  };
  /** The child a call reaches, marked `exact` when the receiver reading states the call is not virtual. */
  const exactly = (child: Child, receiver: ReceiverMethod | undefined): Child => (receiver?.kind === "method" && receiver.exact === true ? { ...child, exact: true } : child);
  /** Whether the call's own source binds its receiver to a function value, which a library member such as `call` runs. */
  const holdsFunctionValue = async (reference: WrittenCall, receiver: string, member: string): Promise<boolean> =>
    (await syntaxIndexOf(reference.file)).functionValueCalls.has(functionValueKey({ line: reference.line, receiver, member }));
  /**
   * The closed world (RFC-0013 R6), which every branch asks before it cuts a member call for its receiver: `proven` when
   * the call may run none of the repository, since `named`, the declarations its name may run, is empty, `holders`, the
   * sources that state the name in a value position and the function value the call's source binds its receiver to, is
   * empty, and no prototype the repository writes supplies the member.
   */
  const closedWorld = async (reference: WrittenCall, name: string, named: readonly GraphSymbol[]): Promise<{ proven: boolean; holders: readonly string[] }> => {
    if (named.length > 0 || calleeOf(reference.name).form !== "member") return { proven: false, holders: [] };
    const receiver = receiverOf(reference.name);
    const holders = [
      ...((await memberDeclarations()).get(name) ?? []).filter((file) => mayRunDeclarationOf(reference.file, file)).map((file) => declarationAnchor(file, name)),
      ...(receiver !== undefined && (await holdsFunctionValue(reference, receiver, name)) ? [declarationAnchor(reference.file, receiver)] : []),
    ];
    return { proven: holders.length === 0 && !(await isReplaced({ path: [], member: name })), holders };
  };
  const childAt = (symbol: GraphSymbol, line: number | null, column: number | null, spelling: string, via: TraceVia, deferred?: true): Child => ({
    symbol,
    place: { line, column, spelling, target: symbol.id },
    via,
    ...(deferred === undefined ? {} : { deferred }),
  });

  /** The constructors with a body that a class's syntax declares, as the index places them among its members. */
  const constructorsOf = async (type: GraphSymbol): Promise<GraphSymbol[]> => {
    const declarations = (await syntaxOf(type.file)).callables.filter((callable) => callable.construction && callable.body);
    return navigation.membersOf(type).filter((member) => declarations.some((declared) => declared.name === member.name && declared.start <= member.startLine && member.startLine <= declared.nameLine));
  };

  /** Whether a property's or field's initializer makes a call its own execution runs. */
  const initializerCalls = async (member: GraphSymbol): Promise<boolean> =>
    (await reconciled.ownedIn(member.file)).get(member.id)?.some((call) => !call.deferred) === true || callEdgesOf(store, member).length > 0 || callsFrom(member).length > 0;

  /**
   * The members of a class that run code, by their declaration: for a root, methods and the properties or fields whose
   * initializer makes calls; for a construction, every member whose initializer the syntax lists, by what the syntax says it
   * holds where it says so and by the kind of the index otherwise: one that holds a function runs nothing there.
   */
  const membersOf = async (node: GraphSymbol, construction = false): Promise<Child[]> => {
    if (!isClassKind(node.kind)) return [];
    const initializers = (await syntaxOf(node.file)).initializedFields ?? [];
    const members: GraphSymbol[] = [];
    for (const member of navigation.membersOf(node)) {
      const field = (FIELD_KINDS as readonly string[]).includes(member.kind);
      const isBuilt = initializers.some((initializer) => initializer.name === member.name && initializer.start <= member.startLine && member.startLine <= initializer.nameLine);
      if (construction ? isBuilt && (field || ((await heldBy(member))?.holds ?? "function") !== "function") : member.kind === "method" || (field && (await initializerCalls(member)))) members.push(member);
    }
    return members.map((member) => childAt(member, member.startLine, null, member.name, "member"));
  };

  /** What the chaining call a construction of `type` makes without writing it runs, as its language pack proves it, asked once per class. */
  const implicitChainOf = memoizedBy((type: GraphSymbol) => type.id, async (type): Promise<ImplicitChain> => {
    const [chain] = origins.implicitChains === undefined ? [] : await origins.implicitChains([{ file: type.file, line: type.startLine, name: type.name }], signal);
    return chain ?? { kind: "unknown", reason: CAPABILITY_ABSENT };
  });

  /** Whether the class's body holds a call outside its members (an initializer block), between its first and last line. */
  const runsOwnCalls = async (type: GraphSymbol): Promise<boolean> => {
    const within = (line: number | null): boolean => line !== null && type.startLine <= line && line <= type.endLine;
    const { edges, references, contradicted, writtenOnly, ambiguous } = await reconciled.callsOf(type);
    return edges.some(({ edge }) => within(edge.line)) || [...references, ...writtenOnly, ...ambiguous].some((reference) => within(reference.line)) || contradicted.some(({ record }) => within(record.line));
  };

  /**
   * Whether constructing `type` through the constructor the language supplies runs code of the repository: a call its
   * body holds outside its members, a field initializer that makes a call, or the superclass constructor its implicit
   * `super()` runs. `seen` holds the classes already asked on this chain, so a cycle of classes answers no.
   */
  const constructionRuns = async (type: GraphSymbol, seen: Set<GraphNodeId> = new Set()): Promise<boolean> => {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    if (await runsOwnCalls(type)) return true;
    for (const child of await membersOf(type, true)) if (await initializerCalls(child.symbol!)) return true;
    const chain = await implicitChainOf(type);
    if (chain.kind === "none") return false;
    const above = chain.kind === "supplied" ? placedBetween(store, chain.file, chain.start, chain.nameLine, CLASS_KINDS) : undefined;
    return above === undefined || constructionRuns(above, seen);
  };

  /** The class as the step a construction of it runs where the language supplies its constructor; none when that construction runs no code of the repository. */
  const suppliedConstruction = async (type: GraphSymbol, line: number | null, column: number | null, spelling: string, via: TraceVia, deferred?: true): Promise<Child | undefined> =>
    (await constructionRuns(type)) ? { ...childAt(type, line, column, spelling, via, deferred), construction: true } : undefined;

  /**
   * What the chaining call a construction of `type` makes without writing it runs, anchored at the class's first line:
   * the superclass constructor its language pack names, or that superclass walked as the construction the language
   * supplies; nothing when it extends nothing of the repository; a cut at the class's place when the pack proves
   * neither, or names a declaration the index does not place.
   */
  const implicitSuperOf = async (type: GraphSymbol): Promise<Child | Cut | undefined> => {
    const chain = await implicitChainOf(type);
    if (chain.kind === "none") return undefined;
    const unsettled = callCut(placeAt(type.file, type.startLine, type.name), [], "constructor-unsettled", chain.kind === "unknown" ? chain.reason : undefined);
    if (chain.kind === "unknown") return unsettled;
    const above = placedBetween(store, chain.file, chain.start, chain.nameLine, chain.kind === "constructor" ? CALLABLE_KINDS : CLASS_KINDS);
    if (above === undefined) return unsettled;
    return chain.kind === "constructor" ? childAt(above, type.startLine, null, above.name, "call") : suppliedConstruction(above, type.startLine, null, above.name, "call");
  };

  /**
   * What a declaration's execution runs. `construction` walks a class as what constructing it runs beside a written
   * constructor's own body: the calls its body holds outside its members, between its first and last line (so neither a
   * decorator before it nor a member's calls), its field initializers, and, with `implicitSuper`, what its implicit
   * `super()` runs.
   */
  async function bodyOf(node: GraphSymbol, root: boolean, { functions: runs, calledValue }: ValueRun, construction?: { implicitSuper: boolean }, entered?: GraphSymbol): Promise<Body> {
    const within = (line: number | null): boolean => construction === undefined || (line !== null && node.startLine <= line && line <= node.endLine);
    const values = valueEdgesOf(store, node).filter((edge) => within(edge.line));
    const syntax = await syntaxOf(node.file);
    const calls = await reconciled.callsOf(node);
    const isLater = (line: number, column: number): boolean => runs.length === 0 || !executesInBody(declarationSpan(node), syntax.functionValues, { line, column }, runs);
    const isBuilding = (line: number | null, column: number | null): boolean => calledValue !== undefined && line !== null && column !== null && buildsValue(calledValue, syntax.functionValues, { line, column });
    const ownedCalls = (await reconciled.ownedIn(node.file)).get(node.id) ?? [];
    const writtenAt = Map.groupBy(ownedCalls, (call) => {
      const callee = calleeOf(call.name);
      return `${call.line}:${call.column}:${callee.form === "computed" ? "" : callee.name}`;
    });
    const called = calls.edges.filter(({ edge }) => within(edge.line) && !isBuilding(edge.line, edge.column));
    const placed = (references: readonly GraphUnresolvedReference[]): GraphUnresolvedReference[] => references.filter((reference) => within(reference.line) && (reference.kind === "references" || !isBuilding(reference.line, reference.column)));
    const [indexed, missing, ambiguous, deferredOnly] = [placed(calls.references), placed(calls.writtenOnly), placed(calls.ambiguous), placed(calls.deferredOnly)];
    const contradicted = calls.contradicted.filter(({ record }) => within(record.line) && !isBuilding(record.line, record.column));
    const passed = uses.followed(node, values).filter(({ target }) => DEFERRED_KINDS.includes(target.kind));
    const verdicts = (await targets.verdictsOf([...called, ...passed], signal)).map(heldAtReceiver);
    const valueRoots = new Map(
      [...called, ...passed].flatMap(({ target }, index) => {
        const verdict = verdicts[index]!;
        const reached = verdict.kind === "redirect" ? verdict.to : target;
        return (verdict.kind === "keep" || verdict.kind === "redirect") && verdict.receiver !== undefined && ((FIELD_KINDS as readonly string[]).includes(reached.kind) || reached.kind === "function" || navigation.ownersOf(reached).some((owner) => isClassKind(owner.kind))) ? [[index, verdict.receiver] as const] : [];
      }),
    );
    const external: ExternalCall[] = [];
    const children: Child[] = root ? await membersOf(node) : [];
    const cuts: Cut[] = contradicted.map(({ record, target }) => unresolvedAt(record, target === undefined ? [] : [target], "contradicted"));
    if (construction !== undefined) {
      children.push(...await membersOf(node, true));
      const above = construction.implicitSuper ? await implicitSuperOf(node) : undefined;
      if (above !== undefined && "kind" in above) cuts.push(above);
      else if (above !== undefined) children.push(above);
    } else if (!isClassKind(node.kind) && syntax.callables.some((callable) => callable.construction && callable.start <= node.startLine && node.startLine <= callable.nameLine && callable.name === node.name)) {
      /** A language whose constructors chain by keyword runs the inherited one first when the constructor writes no chaining call. */
      const chaining = profileOf(node.file)?.chaining;
      const chains = chaining === undefined || ((await reconciled.ownedIn(node.file)).get(node.id) ?? []).some((call) => call.name === chaining.inherited || call.name === chaining.own);
      for (const owner of navigation.ownersOf(node).filter((owner) => isClassKind(owner.kind))) {
        const initializers = await bodyOf(owner, false, WHOLE, { implicitSuper: !chains });
        children.push(...initializers.children);
        external.push(...initializers.external);
        cuts.push(...initializers.cuts);
      }
    }
    /** An external call is a leaf only while the repository writes nothing over what it names; otherwise `replaced` decides. */
    const leafUnlessReplaced = async (call: ExternalCall, root: LeafRoot, replaced: () => unknown): Promise<void> => {
      if (await isReplaced(root)) await replaced();
      else external.push(call);
    };
    /** The kept edges whose receiver a value holds (ADR-0029 decision 11), settled below by what proves it. */
    const unproven: { edge: GraphEdge; target: GraphSymbol; receiver: string }[] = [];
    for (const [index, { edge, target }] of [...called, ...passed].entries()) {
      const receiver = valueRoots.get(index);
      if (receiver !== undefined) unproven.push({ edge, target, receiver });
    }
    /**
     * A member call nothing settled by its receiver: a cut listing the declarations of its name, or, when no declaration and
     * no source names it and the repository replaces nothing the call was found to name, an external call (R6).
     */
    const settleByName = async (reference: GraphUnresolvedReference, name: string, named: readonly GraphSymbol[], replaced = false, subReason?: CutSubReason): Promise<void> => {
      if (named.length > 0) return void cuts.push(unresolvedAt(reference, named, undefined, subReason));
      const { proven, holders } = await closedWorld(reference, name, named);
      if (proven && !replaced) external.push({ kind: "unnamed", name: reference.name });
      else cuts.push(cutOfCall(callCut(placeAt(reference.file, reference.line, reference.name), sortedUnique([...reference.candidates, ...holders]), undefined, subReason), reference));
    };
    const keptUnder = async (dispatch: OutsideDispatch, name: string, from: string): Promise<readonly GraphSymbol[] | "open"> => {
      const named = bindings.namedDeclarations(name, from, true);
      const verdicts = await Promise.all(named.map((declaration) => bindings.mayRunUnder(dispatch, declaration, signal)));
      const sources = ((await memberDeclarations()).get(name) ?? []).filter((file) => mayRunDeclarationOf(from, file));
      for (const source of sources) {
        const callables = (await syntaxIndexOf(source)).callables.get(name) ?? [];
        const placed = named.filter((declaration) => declaration.file === source);
        if (callables.length === 0 || callables.some((callable) => !placed.some((declaration) => callable.start <= declaration.startLine && declaration.startLine <= callable.nameLine))) return "open";
      }
      return named.filter((_, index) => verdicts[index]);
    };
    const settleOutside = async (reference: GraphUnresolvedReference, name: string, outside: Extract<ReceiverMethod, { kind: "outside" }>, referenced = false): Promise<void> => {
      const spellings = calleeOf(reference.name).form === "bare"
        ? [...new Set((writtenAt.get(`${reference.line}:${reference.column + 1}:${name}`) ?? []).map((call) => call.name))]
        : [reference.name];
      if (spellings.length === 1) reference = { ...reference, name: spellings[0]! };
      const cut = (declarations: readonly GraphSymbol[], anchors: readonly string[] = []): void => {
        cuts.push(cutOfCall(callCut(placeAt(reference.file, reference.line, reference.name), sortedUnique([...reference.candidates, ...declarations.map(candidateOf), ...anchors]), undefined, "receiver-outside"), reference));
      };
      const leaves = outside.exact === true || (await closedWorld(reference, name, membersNamed(name, reference.file))).proven;
      const kept = leaves ? [] : await keptUnder(outsideDispatchOf(outside), name, reference.file);
      if (kept === "open") return cut(membersNamed(name, reference.file));
      const held = leaves ? [] : (await Promise.all(spellings.map(async (spelling) => {
        const receiver = receiverOf(spelling);
        return receiver !== undefined && await holdsFunctionValue(reference, receiver, name) ? declarationAnchor(reference.file, receiver) : undefined;
      }))).filter((anchor): anchor is string => anchor !== undefined);
      if (kept.length > 0 || held.length > 0 || (!leaves && outside.noFunctionValue !== true)) return cut(kept, held);
      if (referenced) return;
      const { call, root } = leafOf(outside, name, reference.name);
      await leafUnlessReplaced(call, root, () => cut([]));
    };
    /**
     * A construction the receiver reading settles as one the language supplies, of the class at the place it names:
     * walked as its construction when it is in scope and runs code of the repository, nothing when it runs none, and a
     * cut when the index places no class there.
     */
    const suppliedAt = async (supplied: Extract<ReceiverMethod, { kind: "supplied" }>, reference: GraphUnresolvedReference, via: TraceVia, deferred?: true): Promise<void> => {
      const type = placedBetween(store, supplied.file, supplied.start, supplied.nameLine, CLASS_KINDS);
      if (type === undefined) return void cuts.push(unresolvedAt(reference, [], "constructor-unsettled"));
      const step = inScope(type.file) ? await suppliedConstruction(type, reference.line, reference.column, reference.name, via, deferred) : undefined;
      if (step !== undefined) children.push(step);
    };
    /**
     * A written `super()` the base binds to a superclass that writes no constructor runs what the language pack names for
     * the class around it: that superclass walked as the construction the language supplies, or its constructor of no
     * arguments; nothing when the class extends nothing of the repository, and a cut where the pack proves neither.
     */
    const chainedToSupplied = async (reference: GraphUnresolvedReference): Promise<void> => {
      const owners = navigation.ownersOf(node).filter((owner) => isClassKind(owner.kind));
      const chain = owners.length === 1 ? await implicitChainOf(owners[0]!) : undefined;
      if (chain?.kind === "none") return;
      const above = chain === undefined || chain.kind === "unknown" ? undefined : placedBetween(store, chain.file, chain.start, chain.nameLine, chain.kind === "constructor" ? CALLABLE_KINDS : CLASS_KINDS);
      if (above === undefined) return void cuts.push(unresolvedAt(reference, [], "constructor-unsettled", chain?.kind === "unknown" ? chain.reason : undefined));
      children.push({ ...childAt(above, reference.line, reference.column, reference.name, "call"), ...(chain!.kind === "supplied" ? { construction: true as const } : {}) });
    };
    const annotated: { reference: GraphUnresolvedReference; name: string; named: readonly GraphSymbol[]; holds: Extract<ReceiverBinding["holds"], { kind: "annotated" }>; type: GraphSymbol | undefined; target: GraphSymbol | undefined; unspelled: boolean }[] = [];
    /** Member calls no other proof settles, which the type the sources declare the receiver to hold may (R3, R5). */
    const typed: { reference: GraphUnresolvedReference; name: string; named: readonly GraphSymbol[]; declared?: DeclaredBinding }[] = [];
    /**
     * The method `member` names on what a call returns, when the call is a resolved edge of this body whose own receiver
     * needs no proof and whose declaration states a nominal class as its return type, or the library or package type it
     * states, whose instance the repository does not hold (RFC-0013 R5).
     */
    const returnedMethod = async (head: Extract<ReceiverBinding["holds"], { kind: "returned" }>, member: string, reference: GraphUnresolvedReference): Promise<GraphSymbol | Extract<DeclaredType, { kind: "global" | "package" }> | undefined> => {
      const placed = called.flatMap(({ edge, target }, index) => {
        const verdict = verdicts[index]!;
        const at = edge.line === head.line && edge.column !== null && edge.column + 1 === head.column && target.name === head.name;
        return at && !valueRoots.has(index) && verdict.kind !== "drop" ? [verdict.kind === "redirect" ? verdict.to : target] : [];
      });
      const callee = placed.length === 1 ? placed[0]! : undefined;
      const returns = callee === undefined ? undefined : (await syntaxIndexOf(callee.file)).callables.get(callee.name)?.find(({ start, nameLine }) => start <= callee.startLine && callee.startLine <= nameLine)?.returns;
      if (callee === undefined || returns === undefined) return undefined;
      const [type] = await origins.declaredTypes([{ file: callee.file, line: returns.line, column: returns.column, spelled: returns.type, owner: { name: callee.name, line: callee.startLine, endLine: callee.endLine } }], signal);
      if (type?.kind === "global" || type?.kind === "package") return type;
      if (type?.kind !== "nominal") return undefined;
      const candidates = store.symbolsInFiles([type.file]).filter((symbol) => isClassKind(symbol.kind) && joinsFact(symbol, { path: type.file, line: type.line, symbol: type.name }));
      return candidates.length === 1 && executionProven(candidates[0]!, member) ? (await bindings.memberOfReceiver(candidates[0]!, member, placeOf(reference))).target : undefined;
    };
    /**
     * A member call settled by what the binder proves its receiver holds (ADR-0041 decision 4), narrowed by execution: a
     * receiver a provider may replace runs no proven class, and an annotation binds only a nominal class (ADR-0029
     * decision 11). `unproved` decides a call the binder proves nothing about.
     */
    const settleReceiver = async (reference: GraphUnresolvedReference, name: string, named: readonly GraphSymbol[], proof: ReceiverProof, target: GraphSymbol | undefined, returned: boolean, unproved: () => void, declaration?: ModelDeclaration): Promise<void> => {
      if (declaration !== undefined && !("replaceable" in proof && proof.replaceable)) {
        children.push({ declaration, place: { line: reference.line, column: reference.column, spelling: reference.name, target: declaration.id }, via: "call" });
        return;
      }
      const why = causeOfProof(proof);
      const step = (method: GraphSymbol | undefined) => (method === undefined ? settleByName(reference, name, named, false, why) : void children.push(childAt(method, reference.line, reference.column, reference.name, "call")));
      const outside = (holds: string) => leafUnlessReplaced(externalOf(holds, reference.name), rootOfHolds(holds, name), () => settleByName(reference, name, named, true, why));
      if (proof.link === "member") return step(proof.method);
      if (proof.link === "external") return outside(proof.holds);
      if (proof.link === "field" || proof.link === "local") {
        if (proof.replaceable === true) return settleByName(reference, name, named, false, why);
        if ("external" in proof.holds) return outside(proof.holds.external);
        return step(proof.type === undefined ? undefined : await binder?.memberOf(proof.type, name, placeOf(reference)));
      }
      if (proof.link === "none") return unproved();
      if (proof.link !== "syntax") return;
      const { holds, type } = proof;
      if ((holds.kind === "token" || holds.kind === "object") && proof.unspelled !== true && proof.replaceable !== true) return step(target);
      if (holds.kind === "returned" && returned) {
        const result = await returnedMethod(holds, name, reference);
        if (result === undefined || "file" in result) return step(result);
        return result.kind === "global" ? leafUnlessReplaced({ kind: "global", name: reference.name }, instanceOf(result.name, name), () => settleByName(reference, name, named, true, why)) : leafUnlessReplaced({ kind: "import", module: result.module, name: reference.name }, { module: result.module }, () => settleByName(reference, name, named, true, why));
      }
      if (holds.kind === "literal") return leafUnlessReplaced({ kind: "global", name: reference.name }, instanceOf(holds.type, name), () => settleByName(reference, name, named, true, why));
      if (holds.kind === "annotated") return void annotated.push({ reference, name, named, holds, type, target, unspelled: returned && proof.unspelled === true });
      if (holds.kind === "constructed" && type === undefined) return settleByName(reference, name, named, false, "receiver-untyped");
      if (holds.kind === "constructed" || holds.kind === "declared") return step(type === undefined ? undefined : await binder?.memberOf(type, name, placeOf(reference)));
      return settleByName(reference, name, named, false, why);
    };
    /**
     * A call the index left without a target, settled by what the base binds it to (ADR-0041 decision 4) and narrowed by
     * execution: a receiver proof by `settleReceiver`, a root outside the repository as a leaf unless the repository
     * replaces it, an unbound member call by its name (R6), and every other unbound call as a cut listing its candidates.
     * `cause` is the state the receiver reading established, which the cut it leaves states (ADR-0130).
     */
    const settleBinding = async (reference: GraphUnresolvedReference, binding: CallBinding, cause?: CallCause): Promise<void> => {
      const callee = calleeOf(reference.name);
      const name = callee.form === "computed" ? reference.name : callee.name;
      if (binding.kind === "declared") return void typed.push({ reference, name: binding.member, named: [], declared: binding });
      if (binding.kind === "declaration") {
        if (binding.link === "own-member") return void children.push(thisMarked(childAt(binding.target, reference.line, reference.column, reference.name, "own-member"), true));
        if (binding.link === "chain" && isClassKind(binding.target.kind)) return chainedToSupplied(reference);
        const instantiated = reference.kind === "instantiates" && isClassKind(binding.target.kind);
        const constructors = instantiated ? await acceptingArguments(await constructorsOf(binding.target), { file: reference.file, line: reference.line, column: reference.column, name: binding.target.name }) : [binding.target];
        if (constructors.length !== 1) return void cuts.push(unresolvedAt(reference, constructors.length > 0 ? constructors : [binding.target], "constructor-unsettled"));
        return void children.push(thisMarked(childAt(constructors[0]!, reference.line, reference.column, reference.name, "call"), !instantiated && isThisCall(reference.name)));
      }
      if ((binding.kind === "receiver" || binding.kind === "unbound") && binding.unproven === true) {
        if ((await closedWorld(reference, name, membersNamed(name, reference.file))).proven) return void external.push({ kind: "unnamed", name: reference.name });
        return void cuts.push(unresolvedAt(reference, binding.candidates, "receiver-unproven", cause ?? causeOfBinding(binding)));
      }
      if (binding.kind === "receiver" && binding.dispatch !== undefined) return settleOutside(reference, name, { kind: "outside", ...binding.dispatch });
      if (binding.kind === "receiver") return settleReceiver(reference, name, binding.candidates, binding.proof, binding.target, false, () => undefined, binding.declaration);
      if (binding.kind === "outside") {
        const { origin } = binding;
        const cut = binding.form === "bare" ? () => void cuts.push(unresolvedAt(reference, declarationsNamed(name, reference.file), undefined, "unproven")) : () => settleByName(reference, name, membersNamed(name, reference.file), true, "unproven");
        if (origin.kind === "external") return leafUnlessReplaced({ kind: "import", module: origin.module, name: reference.name }, { module: origin.module }, cut);
        return leafUnlessReplaced({ kind: "global", name: reference.name }, binding.form === "bare" ? { path: [origin.name], member: name, open: true } : { path: compactSpelling(reference.name).split("."), member: name }, cut);
      }
      if (binding.form === "member") return settleByName(reference, name, binding.candidates, false, cause ?? binding.cause);
      cuts.push(unresolvedAt(reference, binding.candidates, undefined, cause ?? binding.cause));
    };
    /**
     * A resolved call whose receiver is a value or a field the walk has not proven: settled by what the binder proves the
     * receiver holds, otherwise a cut listing the declarations of its name.
     */
    const receiverBindings = [];
    for (const { edge, target, receiver } of unproven) {
      const reference: GraphUnresolvedReference = { from: node.id, file: node.file, line: edge.line!, column: edge.column!, kind: edge.kind, name: target.name, candidates: [] };
      const members = membersNamed(target.name, node.file);
      const named = members.length > 0 ? members : [target];
      const proof = await receiverAt(node, reference, target.name, receiver);
      const binding = await bindings.ofReceiver(proof, target.name, named, placeOf(reference));
      receiverBindings.push({ reference, target, named, proof, binding });
    }
    const pendingReceivers = receiverBindings.filter(({ binding }) => binding.unproven !== true && binding.outside !== true && binding.target === undefined && binding.declaration === undefined && binding.attributed.length === 0);
    const outsideAnswers = pendingReceivers.length === 0 ? [] : await bindings.receiverMethods(pendingReceivers.map(({ reference, target }) => ({ file: node.file, line: reference.line, column: reference.column + 1, member: target.name })), signal);
    const outsideByBinding = new Map(pendingReceivers.map((entry, index) => [entry, outsideAnswers[index]]));
    for (const entry of receiverBindings) {
      const { reference, target, named, proof, binding } = entry;
      if (binding.unproven === true) {
        cuts.push(unresolvedAt(reference, binding.candidates, "receiver-unproven", causeOfBinding(binding)));
        continue;
      }
      const answer = outsideByBinding.get(entry);
      if (answer?.kind === "outside") { await settleOutside(reference, target.name, answer); continue; }
      await settleReceiver(reference, target.name, named, proof, binding.target, true, () => void cuts.push(unresolvedAt(reference, named, undefined, "receiver-untyped")), binding.declaration);
    }
    for (const reference of ambiguous) cuts.push(unresolvedAt(reference, [], "unowned"));
    const references = [...missing, ...deferredOnly].filter((reference) => reference.kind === "references");
    const unsettled = unsettledBy([...indexed, ...missing.filter((reference) => reference.kind !== "references")], called);
    const bound = await bindings.bindCalls(unsettled.map((reference) => ({ body: node, reference })), signal);
    for (const [index, reference] of unsettled.entries()) await settleBinding(reference, bound[index]!);
    /** The calls inside a function value that no record matches (R8). What leaves the repository inside one this run does not run is no call this body makes. */
    const unmatched = deferredOnly.filter((reference) => reference.kind !== "references").map((reference): OwnedCall => ({ kind: reference.kind as OwnedCall["kind"], name: reference.name, line: reference.line, column: reference.column + 1, owners: [], ...(isLater(reference.line, reference.column) ? { deferred: true as const } : {}) }));
    const [now, later] = [await writtenBody(node, unmatched.filter((call) => !call.deferred)), await writtenBody(node, unmatched.filter((call) => call.deferred))];
    children.push(...now.children, ...later.children);
    external.push(...now.external);
    for (const cut of later.cuts) {
      const call = cutCalls.get(cut);
      if (call !== undefined) call.unlisted = true;
    }
    cuts.push(...now.cuts, ...later.cuts);
    /** A reference only its declared type settles, such as `T::new`, runs nothing in the repository when the reading answers generated code. */
    const referencedRead = await bindings.bindCalls(references.map((reference) => ({ body: node, reference })), signal);
    const pendingReferences = referencedRead.flatMap((binding) => (binding.kind === "declared" ? [binding] : []));
    const answered = pendingReferences.length === 0 ? [] : await bindings.receiverMethods(pendingReferences.map(receiverSiteOf), signal);
    let nextAnswer = 0;
    for (const [index, reference] of references.entries()) {
      const read = referencedRead[index]!;
      if (read.kind === "outside") {
        await settleBinding(reference, read);
        continue;
      }
      const answer = read.kind === "declared" ? answered[nextAnswer++] : undefined;
      if (answer?.kind === "outside") { await settleOutside(reference, read.kind === "declared" ? read.member : reference.name, answer, true); continue; }
      if (answer?.kind === "generated") continue;
      if (answer?.kind === "supplied") {
        await suppliedAt(answer, reference, "reference", true);
        continue;
      }
      const binding = read.kind === "declared" ? bindings.settleDeclared(read, answer) : read;
      const target = binding.kind === "declaration" || binding.kind === "receiver" ? binding.target : undefined;
      if (target !== undefined) children.push(childAt(target, reference.line, reference.column, reference.name, "reference", true));
      else cuts.push(callCut(placeAt(node.file, reference.line, reference.name), binding.kind === "unbound" || binding.kind === "receiver" ? binding.candidates.map(candidateOf) : [], (binding.kind === "unbound" || binding.kind === "receiver") && binding.unproven === true ? "receiver-unproven" : undefined, binding.kind === "unbound" ? binding.cause : binding.kind === "receiver" ? causeOfBinding(binding) : undefined));
    }
    if (annotated.length > 0) {
      const owner = { name: node.name, line: node.startLine, endLine: node.endLine };
      const types = await origins.declaredTypes(annotated.map(({ reference, holds }) => ({ file: reference.file, line: holds.line, column: holds.column, spelled: holds.type, owner })), signal);
      for (const [index, { reference, name, named, type: bound, target, unspelled }] of annotated.entries()) {
        const type = types[index];
        const nominal = type?.kind === "nominal" && bound !== undefined && joinsFact(bound, { path: type.file, line: type.line, symbol: type.name }) && executionProven(bound, name) ? target ?? (unspelled ? (await bindings.memberOfReceiver(bound, name, placeOf(reference))).target : undefined) : undefined;
        if (nominal !== undefined) children.push(childAt(nominal, reference.line, reference.column, reference.name, "call"));
        else if (type?.kind === "nominal") await settleByName(reference, name, named, false, "unproven");
        else typed.push({ reference, name, named });
      }
    }
    /**
     * One read of the receivers' declared types for the body: a call the index resolved on a receiver the call reads is a
     * step only at the method that type names, and a cut when the sources may falsify any declared type (R3, R5); a call
     * no other proof settles is a step at the method it names.
     */
    const placedCalls = called.filter(({ edge }) => edge.line !== null && edge.column !== null);
    const receiverSites = [
      ...placedCalls.map(({ edge, target }) => ({ file: node.file, line: edge.line!, column: edge.column! + 1, member: target.name })),
      ...typed.map(({ reference, name }) => memberSiteOf(reference, name)),
    ];
    const read = receiverSites.length === 0 ? [] : await bindings.receiverMethods(receiverSites, signal);
    const found = read.map(executed);
    const formOf = (index: number): DeclaredBinding["form"] => (index < placedCalls.length ? "member" : typed[index - placedCalls.length]!.declared?.form ?? "member");
    const causes = read.map((answer, index) => causeOfReading(answer, formOf(index)));
    const thisCalls = new Set(ownedCalls.filter((call) => isThisCall(call.name)).map((call) => `${call.line}:${call.column}`));
    const causeOf = new Map(placedCalls.map((followed, index) => [followed, causes[index]]));
    const receivers = new Map(placedCalls.map((followed, index): [FollowedEdge, ReceiverMethod] => [followed, found[index] ?? { kind: "unknown" }]));
    const cutOfEdge = (edge: GraphEdge, target: GraphSymbol, cut: Cut): Cut => (edge.line === null || edge.column === null ? cut : cutOfCall(cut, { file: node.file, line: edge.line, column: edge.column, name: target.name }));
    for (const [index, followed] of [...called, ...passed].entries()) {
      if (valueRoots.has(index)) continue;
      const { edge, target } = followed;
      const verdict = verdicts[index]!;
      const value = index >= called.length;
      if (value && (verdict.kind === "redirect" || verdict.kind === "drop") && verdict.misread === true) continue;
      if (verdict.kind === "keep" || verdict.kind === "redirect") {
        const receiver = value ? undefined : receivers.get(followed);
        if (receiver?.kind === "outside") { await settleOutside({ from: node.id, file: node.file, line: edge.line!, column: edge.column!, kind: edge.kind, name: target.name, candidates: [] }, target.name, receiver); continue; }
        const proven = receiver?.kind === "method" ? (placedMethod(receiver, CALLABLE_KINDS) ?? placedMember(store, receiver, target.name, MEMBER_KINDS, target)) : undefined;
        if (receiver?.kind === "generated") continue;
        if (receiver?.kind === "supplied") {
          if (edge.kind === "instantiates") await suppliedAt(receiver, { from: node.id, file: node.file, line: edge.line!, column: edge.column!, kind: edge.kind, name: target.name, candidates: [] }, "call");
          continue;
        }
        let reached = proven ?? (verdict.kind === "redirect" ? verdict.to : target);
        const thisCall = !value && edge.kind !== "instantiates" && edge.line !== null && edge.column !== null && thisCalls.has(`${edge.line}:${edge.column + 1}`);
        if (edge.kind === "instantiates" && isClassKind(reached.kind)) {
          const constructors = await acceptingArguments(await constructorsOf(reached), { file: node.file, line: edge.line ?? node.startLine, column: edge.column ?? 0, name: reached.name });
          if (constructors.length !== 1) {
            cuts.push(unresolvedAt({ from: node.id, file: node.file, line: edge.line ?? node.startLine, column: edge.column ?? 0, name: reached.name, kind: "instantiates", candidates: [] }, constructors.length ? constructors : [reached], "constructor-unsettled"));
            continue;
          }
          reached = constructors[0]!;
        }
        if (receiver !== undefined && receiver.kind !== "unknown" && proven === undefined) {
          const runs = edge.kind === "instantiates" ? undefined : await runsOnly(offeredBy(receiver), thisCall ? entered : undefined);
          if (runs?.to !== undefined) children.push(thisMarked(childAt(runs.to, edge.line, edge.column, target.name, "call"), thisCall));
          else cuts.push(cutOfEdge(edge, target, callCut(placeAt(node.file, edge.line ?? node.startLine, target.name), sortedUnique(runs === undefined ? [candidateOf(target), ...declarationsNamed(target.name, node.file).map(candidateOf)] : runs.candidates.map(candidateOf)), undefined, causeOf.get(followed))));
        } else children.push(value ? childAt(reached, edge.line, edge.column, target.name, "reference", true) : thisMarked(exactly(childAt(reached, edge.line, edge.column, target.name, "call"), receiver), thisCall || (receiver?.kind === "method" && receiver.exact === true)));
      } else if (verdict.root.kind === "local-parameter" || verdict.root.kind === "lexical") {
        cuts.push(cutOfEdge(edge, target, callCut(placeAt(node.file, edge.line ?? node.startLine, target.name), sortedUnique(declarationsNamed(target.name, node.file).map(candidateOf)), undefined, "receiver-untyped")));
      } else {
        const dropped = verdict.root;
        const place = callCut(placeAt(node.file, edge.line ?? node.startLine, target.name), sortedUnique(declarationsNamed(target.name, node.file).map(candidateOf)), undefined, "unproven");
        const suppliers = edge.line === null || edge.column === null ? 0 : input.typed?.calls.get(provenKey(node.file, edge.line, edge.column + 1, target.name))?.runs?.candidates.length ?? 0;
        if (suppliers > 0) cuts.push(place);
        else await leafUnlessReplaced(dropped.kind === "external" ? { kind: "import", module: dropped.module, name: target.name } : { kind: "global", name: target.name }, dropped.kind === "external" ? { module: dropped.module } : { path: ["name" in dropped ? dropped.name : target.name], member: target.name, open: true }, () => cuts.push(place));
      }
    }
    for (const [index, { reference, name, named, declared }] of typed.entries()) {
      const receiver = found[placedCalls.length + index];
      const cause = causes[placedCalls.length + index]!;
      if (receiver?.kind === "outside") { await settleOutside(reference, name, receiver); continue; }
      if (receiver?.kind === "generated") continue;
      if (receiver?.kind === "supplied") {
        if (reference.kind === "instantiates") await suppliedAt(receiver, reference, "call");
        continue;
      }
      const runs = reference.kind === "instantiates" || receiver === undefined ? undefined : await runsOnly(offeredBy(receiver), isThisCall(reference.name) ? entered : undefined);
      if (runs !== undefined) {
        if (runs.to !== undefined) children.push(thisMarked(childAt(runs.to, reference.line, reference.column, reference.name, "call"), isThisCall(reference.name)));
        else cuts.push(unresolvedAt(reference, runs.candidates, undefined, cause));
        continue;
      }
      if (declared !== undefined) {
        const settled = bindings.settleDeclared(declared, receiver);
        if (settled.kind === "declaration" && reference.kind !== "instantiates" && receiver?.kind === "method" && receiver.exact === true) children.push(thisMarked(exactly(childAt(settled.target, reference.line, reference.column, reference.name, "call"), receiver), true));
        else await settleBinding(reference, settled, cause);
        continue;
      }
      const method = receiver?.kind === "method" ? placedMethod(receiver, CALLABLE_KINDS) : undefined;
      if (method !== undefined) children.push(thisMarked(exactly(childAt(method, reference.line, reference.column, reference.name, "call"), receiver), isThisCall(reference.name) || (receiver?.kind === "method" && receiver.exact === true)));
      else await settleByName(reference, name, named, false, cause);
    }
    for (const cut of cuts) {
      const call = cutCalls.get(cut);
      if (call !== undefined && calls.deferredPlaces.has(placeKey(call.line, call.column)) && isLater(call.line, call.column)) call.deferred = true;
    }
    const sorted = children
      .map((child) => (child.deferred === undefined && (child.via === "call" || child.via === "own-member") && calls.deferredPlaces.has(placeKey(child.place.line, child.place.column)) && isLater(child.place.line!, child.place.column!) ? { ...child, deferred: true as const } : child))
      .sort((a, b) => compareOccurrence(a.place, b.place));
    const written = [...called.flatMap(({ edge: { line, column }, target: { name } }) => (line === null || column === null ? [] : [{ line, column, name }])), ...[...indexed, ...missing, ...ambiguous, ...deferredOnly].filter(({ kind }) => kind !== "references")]
      .map(({ line, column, name }): BodyCall => ({ file: node.file, line, column, name, ...(calls.deferredPlaces.has(placeKey(line, column)) && isLater(line, column) ? { deferred: true as const } : {}) }));
    if (construction === undefined) return { children: sorted, external, cuts, written };
    const lines = [...values.map((edge) => edge.line), ...called.map(({ edge }) => edge.line), ...[...indexed, ...missing, ...ambiguous, ...deferredOnly].map((reference) => reference.line), ...contradicted.map(({ record }) => record.line)];
    return { children: sorted, external, cuts, written, runs: [...new Set(lines.filter((line) => line !== null))].sort((a, b) => a - b) };
  }

  async function syntaxBody(declaration: ModelDeclaration, { calledValue }: ValueRun): Promise<Body> {
    const { functionValues } = await syntaxOf(declaration.file);
    return writtenBody(declaration, ((await reconciled.heldIn(declaration.file)).get(declaration.id) ?? []).filter((call) => (!declaration.deferredFactory || call.deferred) && (calledValue === undefined || call.kind === "references" || !buildsValue(calledValue, functionValues, { line: call.line, column: call.column - 1 }))));
  }

  /** What the class a `new` names runs as the one constructor its arguments select, or as the construction the language supplies; none when that runs no code of the repository. */
  const constructedBy = async (type: GraphSymbol, file: string, call: OwnedCall): Promise<Child | "unsettled" | undefined> => {
    const constructors = await acceptingArguments(await constructorsOf(type), { file, line: call.line, column: call.column - 1, name: type.name });
    if (constructors.length > 1) return "unsettled";
    return constructors.length === 1 ? childAt(constructors[0]!, call.line, call.column - 1, call.name, "call") : suppliedConstruction(type, call.line, call.column - 1, call.name, "call");
  };

  /** What calls only the syntax states run in `declaration`: a step where the base binds one, a leaf where it leaves the repository, and a cut where nothing settles it. */
  async function writtenBody(declaration: TraceNode, written: readonly OwnedCall[]): Promise<Body> {
    const calls = written.map((call) => ({ body: declaration, reference: { file: declaration.file, line: call.line, column: call.column - 1, kind: call.kind, name: call.name, candidates: [] } }));
    const bound = calls.length === 0 ? [] : await bindings.boundCalls(calls, signal);
    const body: Body = { children: [], external: [], cuts: [], written: calls.map(({ reference }, index) => ({ ...reference, ...(written[index]!.deferred ? { deferred: true as const } : {}) })) };
    for (const [index, binding] of bound.entries()) {
      const call = written[index]!;
      const deferred = call.kind === "references" || call.deferred ? true : undefined;
      const cut = (candidates: readonly GraphSymbol[], reason?: CutReason, subReason?: CutSubReason): void => {
        const made = cutOfCall(callCut(placeAt(declaration.file, call.line, call.name), sortedUnique(candidates.map(candidateOf)), reason, subReason), calls[index]!.reference);
        if (deferred !== undefined) cutCalls.get(made)!.deferred = deferred;
        body.cuts.push(made);
      };
      const target = binding.kind === "declaration" ? (binding.link === "bound-receiver" ? undefined : binding.target) : binding.kind === "receiver" ? binding.declaration ?? binding.target : undefined;
      if (target !== undefined && !(binding.kind === "receiver" && "replaceable" in binding.proof && binding.proof.replaceable)) {
        const symbol = indexedDeclaration(target);
        const via = call.kind === "references" ? "reference" : binding.kind === "declaration" && binding.link === "own-member" ? "own-member" : "call";
        const place = { line: call.line, column: call.column - 1, spelling: call.name, target: target.id };
        const child = symbol === undefined ? { declaration: target as ModelDeclaration, place, via } as const
          : call.kind === "instantiates" && isClassKind(symbol.kind) ? await constructedBy(symbol, declaration.file, call)
          : childAt(symbol, call.line, call.column - 1, call.name, via);
        if (child === "unsettled") cut(await constructorsOf(symbol!), "constructor-unsettled");
        else if (child !== undefined) body.children.push(deferred === undefined ? child : { ...child, deferred });
      } else if (binding.kind === "outside") {
        const root: LeafRoot = binding.origin.kind === "external" ? { module: binding.origin.module } : { path: [binding.origin.name], member: call.callee ?? call.name, open: true };
        if (await isReplaced(root)) cut([], undefined, "unproven");
        else body.external.push(binding.origin.kind === "external" ? { kind: "import", module: binding.origin.module, name: call.name } : { kind: "global", name: call.name });
      } else {
        const callee = calleeOf(call.name);
        const name = call.callee ?? (callee.form === "computed" ? call.name : callee.name);
        const proven = binding.kind === "receiver" ? provenLeafOf(binding.proof, name, call.name) : undefined;
        const leaf = proven ?? leafOf(binding.kind === "receiver" ? binding.dispatch : undefined, name, call.name);
        if ((proven !== undefined || (await closedWorld({ file: declaration.file, line: call.line, name: call.name }, name, membersNamed(name, declaration.file))).proven) && !(await isReplaced(leaf.root))) body.external.push(leaf.call);
        else if (binding.kind === "declaration") cut([binding.target], undefined, "unproven");
        else cut(binding.candidates, binding.unproven === true ? "receiver-unproven" : undefined, binding.kind === "unbound" ? binding.cause : causeOfBinding(binding));
      }
    }
    return body;
  }

  /** The innermost declaration of a name that holds a line, of the ones that hold code or a value. */
  const placedAt = async ({ file, line, name }: TypedPlace): Promise<ModelDeclaration | undefined> =>
    (await input.typed!.declarationsIn(file)).filter((declaration) => declaration.name === name && !isClassKind(declaration.kind) && declaration.startLine <= line && line <= declaration.endLine)
      .toSorted((a, b) => comparePositions(declarationSpan(b).start, declarationSpan(a).start))[0];

  /** The members any class below the one that declares a value declares again, any of which a call of the value may run. */
  const redeclaredBelow = async (node: TraceNode): Promise<readonly GraphSymbol[]> => {
    const symbol = indexedDeclaration(node);
    return symbol === undefined ? [] : implementationsBelow(symbol, navigation.ownersOf(symbol), MEMBER_KINDS);
  };

  /**
   * The library code the type checker proves a call runs, with each declaration of the repository the value called is read
   * through; none when a class below one of them declares it again. One the trace cannot place is left out only when the
   * library was handed no function there, or in `body` itself, whose own step has it.
   */
  const typedRunOf = async ({ file, line, column, name }: BodyCall, body: TraceNode): Promise<LibraryValue | undefined> => {
    const callee = calleeOf(name);
    const member = callee.form === "computed" ? undefined : callee.name;
    const runs = member === undefined ? undefined : input.typed?.calls.get(provenKey(file, line, column + 1, member))?.runs;
    if (runs?.outside === undefined || member === undefined) return undefined;
    const { outside, ofReceiver } = runs;
    if (await isReplaced("module" in outside ? { module: outside.module } : instanceOf(outside.global, member))) return undefined;
    const through: LibraryValue["through"][number][] = [];
    for (const place of runs.through ?? []) {
      const placed = await placedAt(place);
      if (placed !== undefined && (await redeclaredBelow(placed)).length > 0) return undefined;
      if (placed !== undefined && inScope(place.file)) through.push({ node: indexedDeclaration(placed) ?? placed, ...(place.hands === undefined ? {} : { hands: place.hands }) });
      else if (place.hands !== undefined && !(place.file === body.file && body.startLine <= place.line && place.line <= body.endLine)) return undefined;
    }
    return { leaf: "module" in outside ? { kind: "import", module: outside.module, name } : { kind: "global", name }, through, ...(ofReceiver === undefined ? {} : { ofReceiver }) };
  };
  /** What the first declaration a value is read through owes, and that declaration; nothing when it is read through none. */
  const firstOf = ({ leaf, ofReceiver, through: [first, ...rest] }: LibraryValue): { node: TraceNode; value: LibraryValue } | undefined =>
    first === undefined ? undefined : { node: first.node, value: { leaf, through: rest, ...(first.hands === undefined ? {} : { hands: first.hands }), ...(ofReceiver === undefined ? {} : { ofReceiver }) } };
  const valueStep = ({ node, value }: { node: TraceNode; value: LibraryValue }, place: { line: number | null; column: number | null; spelling: string }): Child => {
    const symbol = indexedDeclaration(node);
    return { ...(symbol === undefined ? { declaration: node as ModelDeclaration } : { symbol }), place: { ...place, target: node.id }, via: "call", value };
  };

  /**
   * A body with the calls its syntax and the index leave open settled by the library code the type checker proves they run,
   * asked last so that it adds a proof and replaces none: a cut call, and a call of a declaration that holds a library's value.
   */
  async function settledByType(node: TraceNode, body: Body): Promise<Body> {
    if (input.typed === undefined) return body;
    const settled: Body = { ...body, children: [], cuts: [], external: [...body.external] };
    const settle = async (call: BodyCall): Promise<boolean> => {
      const run = await typedRunOf(call, node);
      if (run === undefined) return false;
      const first = firstOf(run);
      if (first !== undefined) settled.children.push({ ...valueStep(first, { line: call.line, column: call.column, spelling: call.name }), ...(call.deferred === undefined ? {} : { deferred: call.deferred }) });
      if ((first === undefined || run.ofReceiver === true) && call.unlisted !== true) settled.external.push(run.leaf);
      return true;
    };
    for (const child of body.children) {
      const { line, column, spelling } = child.place;
      const run = (child.via === "call" || child.via === "own-member") && line !== null && column !== null && (await holdsValue(child.symbol ?? child.declaration!)) ? await typedRunOf({ file: node.file, line, column, name: spelling }, node) : undefined;
      const value = run === undefined ? undefined : run.through[0]?.node.id === (child.symbol ?? child.declaration!).id ? firstOf(run)!.value : run;
      if (value?.ofReceiver === true) settled.external.push(value.leaf);
      settled.children.push(value === undefined ? child : { ...child, value });
    }
    for (const cut of body.cuts) {
      const call = cutCalls.get(cut);
      if (call === undefined || !(await settle(call))) settled.cuts.push(cut);
    }
    /** A call that leaves the repository on a value a library made of one of its functions reaches that function too. */
    for (const call of body.written) {
      const run = settled.children.some(({ place }) => place.line === call.line && place.column === call.column && place.spelling === call.name) ? undefined : await typedRunOf(call, node);
      const first = run?.ofReceiver === true ? firstOf(run) : undefined;
      if (first !== undefined) settled.children.push({ ...valueStep(first, { line: call.line, column: call.column, spelling: call.name }), ...(call.deferred === undefined ? {} : { deferred: call.deferred }) });
    }
    settled.children.sort((a, b) => compareOccurrence(a.place, b.place));
    return settled;
  }

  /**
   * A page's plan with each call its template makes settled as the same call written in its class: a member the class
   * runs, the library code the type checker proves it runs, or a cut at the binding. A field is called for the value it
   * holds, which its own step does not state.
   */
  async function settledPlan(plan: PagePlan, body: Body, component: GraphSymbol): Promise<PagePlan> {
    const members = new Set(body.children.flatMap((child) => {
      const { name, kind } = child.symbol ?? child.declaration;
      return child.via === "member" && !(FIELD_KINDS as readonly string[]).includes(kind) ? [name] : [];
    }));
    const external = new Map<string, ExternalCall>();
    const settled = async (calls: PagePlan["handlers"]): Promise<PagePlan["handlers"]> => {
      const kept: PagePlan["handlers"][number][] = [];
      for (const call of calls) {
        if ("runs" in call || ("member" in call && members.has(call.member))) {
          kept.push(call);
          continue;
        }
        const { file, line, column } = call;
        const name = "member" in call ? call.member : call.calls;
        const run = await typedRunOf({ file, line, column: column - 1, name }, component);
        if (run === undefined) body.cuts.push(callCut(placeAt(file, line, name), [], "page-unplanned", "member" in call ? undefined : call.cause));
        else {
          const first = run.through.some(({ hands }) => hands !== undefined) ? firstOf(run) : undefined;
          const isMember = first !== undefined && body.children.some((child) => child.via === "member" && (child.symbol ?? child.declaration).id === first.node.id);
          if (first === undefined || isMember || run.ofReceiver === true) external.set(JSON.stringify(run.leaf), run.leaf);
          if (isMember && run.ofReceiver === true) continue;
          if (isMember) kept.push({ file, line, column, member: first.node.name });
          else if (first !== undefined && !kept.some((other) => "runs" in other && other.runs.id === first.node.id)) kept.push({ file, line, column, runs: first.node, value: first.value });
        }
      }
      return kept;
    };
    const render = await settled(plan.render ?? []);
    const handlers = await settled(plan.handlers);
    body.external.push(...external.values());
    body.cuts.push(...plan.cuts);
    return { ...plan, render, handlers };
  }

  /** Whether the syntax states a declaration as an accessor. */
  const isAccessor = async (node: TraceNode): Promise<boolean> => (await syntaxOf(node.file)).declarations.some(({ name, kind, span }) => kind === "accessor" && name === node.name && isWrittenAt(declarationSpan(node), span));
  /** What the syntax states a declaration holds, for a call that runs it. */
  const heldBy = async (node: TraceNode): Promise<HeldValue | undefined> => (await syntaxOf(node.file)).heldValues?.find(({ name, span }) => name === node.name && isWrittenAt(declarationSpan(node), span));
  /** The classes a write on an object may change an instance of: the one around `this`, or the ones of the type the object's name states. */
  const writtenClasses = memoizedBy((write: PlacedWrite) => JSON.stringify([write.file, write.on]), ({ file, on }): readonly GraphSymbol[] =>
    on.kind === "class" ? store.symbolsInFiles([file]).filter((symbol) => isClassKind(symbol.kind) && symbol.startLine <= on.line && on.line <= symbol.endLine).toSorted((a, b) => b.startLine - a.startLine).slice(0, 1)
      : on.kind === "type" ? store.declarationsNamed([on.name]).filter((symbol) => isClassKind(symbol.kind)) : []);
  /**
   * Where the sources may give a declaration another value than the one it states: a write of its name on an instance of
   * its class or of one above or below it, or on an object written out for a member of one; a write of members it does not
   * name on such an instance; and a write of the variable itself. A write of an accessor runs its setter.
   */
  const rewrittenAt = memoizedBy((node: TraceNode) => node.id, async (node): Promise<readonly string[]> => {
    const symbol = indexedDeclaration(node);
    const { memberWrites, declarations } = await syntaxOf(node.file);
    if (input.memberWrites === undefined || memberWrites === undefined || (await isAccessor(node)) || (symbol !== undefined && (await declaredOf(symbol))?.body === false)) return [];
    const owner = symbol === undefined ? undefined : typeOf(symbol);
    const isMember = owner !== undefined || symbol === undefined || declarations.some(({ name, kind, span }) => kind === "method" && name === node.name && span.start.line === node.startLine);
    const reaches = (write: PlacedWrite): boolean => {
      if (write.on.kind === "top-level") return !isMember && write.file === node.file;
      if (write.on.kind === "literal") return isMember && owner === undefined;
      return owner !== undefined && writtenClasses(write).some((written) => inLineage(written, owner) || inLineage(owner, written));
    };
    return sortedUnique((await input.memberWrites()).filter((write) => (write.member === undefined || write.member === node.name) && reaches(write)).map(({ file, line }) => placeAt(file, line, "reassignment")));
  });
  const holdsValue = async (node: TraceNode): Promise<boolean> => (FIELD_KINDS as readonly string[]).includes(node.kind) || (await heldBy(node)) !== undefined;

  const expandedAt = new Map<string, WalkedStep>();
  const evidence: Evidence[] = [];
  const rootExpansions = new Set<WalkedStep>();
  const stopped = { depth: new Set<string>(), expansions: new Set<string>() };
  const cuts: Cut[] = [];
  const constructions = new Map<WalkedStep, readonly number[]>();
  const undecidedAdvice = new Map<string, Set<string>>();
  const unreadAdvice = new Set<string>();
  const adviceCauses: UnprovenCause[] = [];
  const adviceRead = new Map<string, boolean>();
  /** The steps expanded for a call that is not virtual, by declaration, whose dispatch a later virtual call still owes. */
  const dispatchOwed = new Map<string, { step: WalkedStep; depth: number }>();
  let expansions = 0;

  /** The receivers each declaration's dispatch was read for; `""` stands for any value of its owner. */
  const dispatchRead = new Map<string, Set<string>>();
  const noteDispatchRead = (id: string, receiver: GraphSymbol | undefined): void => void dispatchRead.set(id, (dispatchRead.get(id) ?? new Set<string>()).add(receiver?.id ?? ""));
  const dispatchReadFor = (id: string, receiver: GraphSymbol | undefined): boolean => {
    const read = dispatchRead.get(id);
    return read !== undefined && (read.has("") || (receiver !== undefined && (read.has(receiver.id) || [...ancestorsOf(receiver)].some((above) => read.has(above)))));
  };

  /** The dispatch a declaration first expanded without it owes, read on that expansion once a virtual call reaches it. */
  async function readOwedDispatch(id: string, symbol: GraphSymbol, receiver: GraphSymbol | undefined): Promise<void> {
    const owed = dispatchOwed.get(id);
    if (owed === undefined) return;
    dispatchOwed.delete(id);
    const dispatch = await unboundDispatch(symbol, receiver);
    noteDispatchRead(id, receiver);
    if (dispatch?.cut !== undefined) {
      cuts.push(dispatch.cut);
      owed.step.unsettled = true;
    }
    if (dispatch?.alternatives !== undefined) owed.step.alternatives = dispatch.alternatives.map(declarationOf);
    if (dispatch?.to === undefined) return;
    const walked = stepOf(dispatch.to, { via: "dispatch" });
    owed.step.children.push(walked);
    await visit(walked, dispatch.to, owed.depth + 1, undefined, undefined, receiverIn(receiver, typeOf(dispatch.to)), "unproven");
  }

  async function visit(step: WalkedStep, node: TraceNode, depth: number, construction?: true, exact?: true, receiver?: GraphSymbol, joinPoint: JoinPoint = "none", value?: LibraryValue, called?: true): Promise<void> {
    if (signal?.aborted) return;
    const symbol = indexedDeclaration(node);
    const declaration = symbol ?? node;
    if ("bindingEvidence" in node) evidence.push(...node.bindingEvidence ?? []);
    /** Building a class makes the value a member holds, and a call of a member of the value runs nothing of what made it; every other way to reach a declaration runs it. */
    const holding = step.via === "member" && called === undefined ? undefined : await heldBy(node);
    const held = value?.ofReceiver === true ? undefined : holding;
    const runs = held?.runs ?? [];
    const callsValue = step.via === "call" || step.via === "own-member" || step.via === "template";
    /** A value made of nothing but data runs the library's code alone, and what it is read through. */
    if (value !== undefined && value.hands === undefined) {
      if (value.ofReceiver === undefined) step.external = [value.leaf];
      await visitNext(step, value, depth, joinPoint);
      return;
    }
    if (callsValue && value === undefined && held?.holds !== "function" && (FIELD_KINDS as readonly string[]).includes(declaration.kind)) {
      step.unsettled = true;
      cuts.push(callCut(placeAt(declaration.file, declaration.startLine, declaration.name), sortedUnique((await redeclaredBelow(node)).map(candidateOf)), "function-value"));
      return;
    }
    /** A member that is itself the one function called has nothing that builds it. */
    const calledValue = holding !== undefined && (value !== undefined || (callsValue && holding.holds === "function" && runs.length > 1)) ? holding.span : undefined;
    const whole = runs.length === 0 ? declaration.id : `${declaration.id}()`;
    const run = calledValue === undefined ? whole : `${whole} called`;
    const first = expandedAt.get(run) ?? expandedAt.get(whole);
    const ownsMembers = symbol !== undefined && (depth === 0 || step.via === "template");
    const page = ownsMembers && pages !== undefined && isClassKind(symbol.kind) && (step.via === "template" || pages.roots.has(symbol.id));
    const owesMembers = ownsMembers && isClassKind(symbol.kind) && (first === undefined || !rootExpansions.has(first));
    /** A body entered through a receiver no earlier expansion covers runs its `this` calls on that receiver: it is expanded again. */
    const owed = exact === undefined && symbol !== undefined && dispatchOwed.has(declaration.id);
    const entersUncovered = exact === undefined && symbol !== undefined && !owed && !dispatchReadFor(declaration.id, receiver);
    const owesAdvice = symbol !== undefined && CALLABLE_KINDS.includes(symbol.kind) && construction === undefined && joinPoint !== "none" && origins.advice !== undefined && !adviceRead.has(declaration.id) && profileOf(symbol.file) !== undefined && (await declaredOf(symbol))?.construction !== true;
    if (first !== undefined && !owesMembers && !entersUncovered && !owesAdvice) {
      step.seen = first;
      if (value !== undefined && value.ofReceiver === undefined) step.external = [value.leaf];
      if (owed) await readOwedDispatch(declaration.id, symbol!, receiver);
      return;
    }
    if (budget.depth !== undefined && depth >= budget.depth) { stopped.depth.add(anchorOf(declaration)); return; }
    if (budget.expansions !== undefined && expansions >= budget.expansions) { stopped.expansions.add(anchorOf(declaration)); return; }
    expansions += 1;
    if (first === undefined) expandedAt.set(run, step);
    if (runs.length > 0) step.runs = runs;
    if (calledValue !== undefined) step.calledValue = calledValue;
    if (ownsMembers) rootExpansions.add(step);
    step.expanded = true;
    const entered = symbol !== undefined && CALLABLE_KINDS.includes(symbol.kind) ? receiver ?? typeOf(symbol) : undefined;
    const valueRun: ValueRun = { functions: runs, ...(calledValue === undefined ? {} : { calledValue }) };
    const body = await settledByType(node, symbol === undefined ? await syntaxBody(node as ModelDeclaration, valueRun) : await bodyOf(symbol, ownsMembers, valueRun, construction && !ownsMembers ? { implicitSuper: true } : undefined, entered));
    if (body.runs !== undefined) constructions.set(step, body.runs);
    if ("bindingConflict" in node && node.bindingConflict) body.cuts.push(callCut(placeAt(node.file, node.startLine, node.name), (node.bindingEvidence ?? []).map(({ path, line, via }) => placeAt(path, line, via ?? node.name)), undefined, "binding-conflict"));
    if (value !== undefined && value.ofReceiver === undefined) body.external.push(value.leaf);
    if (calledValue !== undefined && value?.hands === "hidden") body.cuts.push(callCut(placeAt(declaration.file, declaration.startLine, declaration.name), [], "function-value"));
    else if (value === undefined && callsValue && held !== undefined && held.holds !== "function") {
      const below = await redeclaredBelow(node);
      if (below.length > 0 || returnsUnread(held, body)) body.cuts.push(callCut(placeAt(declaration.file, declaration.startLine, declaration.name), sortedUnique(below.map(candidateOf)), "function-value"));
    }
    if (step.via !== undefined && (step.via !== "member" || called !== undefined) && !isClassKind(declaration.kind)) {
      const rewritten = await rewrittenAt(node);
      if (rewritten.length > 0) body.cuts.push(callCut(placeAt(declaration.file, declaration.startLine, declaration.name), [], "function-value", undefined, rewritten));
    }
    if (page) {
      const plan = await pages!.of(symbol);
      if (plan === undefined) {
        if (depth === 0) body.cuts.push(callCut(placeAt(symbol.file, symbol.startLine, symbol.name), [], "page-unplanned"));
      } else body.children = pageOrder(body.children, await settledPlan(plan, body, symbol));
    }
    if (exact !== undefined && symbol !== undefined && first === undefined) dispatchOwed.set(declaration.id, { step, depth });
    const dispatch = symbol === undefined || exact !== undefined ? undefined : await unboundDispatch(symbol, receiver);
    if (symbol !== undefined && exact === undefined) noteDispatchRead(declaration.id, receiver);
    if (dispatch?.cut !== undefined) body.cuts.push(dispatch.cut);
    if (dispatch?.alternatives !== undefined) step.alternatives = dispatch.alternatives.map(declarationOf);
    if (dispatch?.to !== undefined) body.children.push(childAt(dispatch.to, null, null, dispatch.to.name, "dispatch"));
    if (owesAdvice && symbol !== undefined && origins.advice !== undefined) {
      const answer = (await origins.advice([{ file: symbol.file, line: symbol.startLine, name: symbol.name }], signal))[0];
      const anchor = placeAt(symbol.file, symbol.startLine, symbol.name);
      const note = (place: string): void => { const anchors = undecidedAdvice.get(place) ?? new Set<string>(); anchors.add(anchor); undecidedAdvice.set(place, anchors); step.unsettled = true; };
      if (answer?.kind === "read") {
        for (const place of answer.undecided) note(place);
        for (const place of answer.unread) { unreadAdvice.add(place); step.unsettled = true; }
        adviceCauses.push(...answer.causes ?? []);
      } else if (answer?.kind === "unknown" && answer.reason !== CAPABILITY_ABSENT) body.cuts.push(callCut(anchor, [], "advice-undecided"));
      adviceRead.set(declaration.id, step.unsettled || (answer?.kind === "unknown" && answer.reason !== CAPABILITY_ABSENT));
    } else if (joinPoint !== "none" && adviceRead.get(declaration.id)) step.unsettled = true;
    step.external = body.external;
    step.unsettled ||= body.cuts.length > 0;
    cuts.push(...body.cuts);
    for (const child of body.children) {
      const { line, column } = child.place;
      const next = child.symbol ?? child.declaration;
      const walked = stepOf(next, {
        ...(line === null || child.via === "member" || child.via === "dispatch" || child.via === "template" ? {} : { at: { line, ...(column === null ? {} : { column: column + 1 }) } }),
        via: child.via,
        ...(child.deferred === undefined ? {} : { deferred: child.deferred }),
      });
      step.children.push(walked);
      const childReceiver = child.symbol === undefined ? undefined : child.via === "dispatch" ? receiverIn(receiver, typeOf(child.symbol)) : child.thisCall === true ? receiverIn(entered, typeOf(child.symbol)) : undefined;
      await visit(walked, next, depth + 1, child.construction, child.exact, childReceiver, joinPointOf(child, joinPoint), child.value, child.called);
    }
    if (value !== undefined) await visitNext(step, value, depth, joinPoint);
  }

  /** The step below a declaration a library's value is read through: the next one, which has what makes the value. */
  async function visitNext(step: WalkedStep, value: LibraryValue, depth: number, joinPoint: JoinPoint): Promise<void> {
    const next = firstOf(value);
    if (next === undefined) return;
    const walked = stepOf(next.node, { via: "call" });
    step.children.push(walked);
    await visit(walked, next.node, depth + 1, undefined, undefined, undefined, joinPoint, next.value);
  }

  const walked: WalkedStep[] = [];
  for (const root of roots) {
    const step = stepOf(root, {});
    walked.push(step);
    const symbol = indexedDeclaration(root);
    await visit(step, root, 0, undefined, undefined, undefined, symbol !== undefined && input.entered?.has(symbol.id) ? "unproven" : "none");
  }
  if (signal?.aborted) return "aborted";
  const boundCuts = (kind: "depth" | "caller-budget", anchors: ReadonlySet<string>, limit: number | undefined): Cut[] => [...anchors].sort().map((anchor) => boundCut(kind, anchor, limit as number));
  const adviceCuts: Cut[] = [
    ...[...undecidedAdvice].map(([place, anchors]): Cut => ({ kind: "unresolved-link", at: [place, ...[...anchors].sort()], reason: "advice-undecided", reach: { kind: "anything", runtime: "java" } })),
    ...[...unreadAdvice].map((place): Cut => ({ kind: "unresolved-link", at: [place], reason: "advice-undecided", reach: { kind: "anything", runtime: "java" } })),
  ];
  const unreadSources = repositoryWideCut(adviceCauses, "advice-undecided");
  if (unreadSources !== undefined) adviceCuts.push(unreadSources);
  adviceCuts.sort((a, b) => compareText(a.at[0]!, b.at[0]!));
  return {
    roots: walked,
    cuts: [...cuts, ...adviceCuts, ...boundCuts("depth", stopped.depth, budget.depth), ...boundCuts("caller-budget", stopped.expansions, budget.expansions)],
    expanded: expansions,
    evidence: distinctEvidence(evidence),
    constructions,
  };
}

/**
 * A page's children in the order it runs them (R9): its constructor, its field initializers and what its class body
 * calls, in source order; its lifecycle hooks in the framework's order; render calls then event handlers, each in
 * template order; the declarations its template uses; then its other members, in source order.
 */
function pageOrder(children: readonly Child[], plan: PagePlan): Child[] {
  const handlerRank = new Map<string, readonly [number, number]>();
  const runs: { child: Child; rank: readonly [number, number] }[] = [];
  for (const [phase, calls] of [[2, plan.render ?? []], [3, plan.handlers]] as const) for (const [index, call] of calls.entries()) {
    if ("runs" in call) {
      const { runs: node, value } = call;
      const symbol = indexedDeclaration(node);
      const place = { line: null, column: null, spelling: node.name, target: node.id };
      runs.push({ child: { ...(symbol === undefined ? { declaration: node as ModelDeclaration } : { symbol }), place, via: "template", ...(value === undefined ? {} : { value }) }, rank: [phase, index] });
    } else if ("member" in call && !handlerRank.has(call.member)) handlerRank.set(call.member, [phase, index]);
  }
  const rankOf = (child: Child): readonly [number, number] => {
    const { via, place } = child;
    const symbol = child.symbol ?? child.declaration;
    const line = place.line ?? symbol.startLine;
    if (via !== "member" || symbol.name === "constructor" || (FIELD_KINDS as readonly string[]).includes(symbol.kind)) return [0, line];
    const hook = plan.lifecycle.indexOf(symbol.name);
    if (hook >= 0) return [1, hook];
    const handler = handlerRank.get(symbol.name);
    return handler ?? [5, line];
  };
  const isCalled = ({ via, symbol, declaration }: Child): boolean => via === "member" && (handlerRank.has((symbol ?? declaration).name) || plan.lifecycle.includes((symbol ?? declaration).name));
  const ranked = children.map((child) => ({ child: isCalled(child) ? { ...child, called: true as const } : child, rank: rankOf(child) }));
  const used = plan.children.map((symbol, index) => ({ child: { symbol, place: { line: null, column: null, spelling: symbol.name, target: symbol.id }, via: "template" as const }, rank: [4, index] as const }));
  return [...ranked, ...runs, ...used].sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1]).map(({ child }) => child);
}

/**
 * What dispatch decides for a body-less or overridable callable: the one body it runs, or a cut; `alternatives` when the
 * declared hierarchy names every body it may run.
 */
/**
 * A call the walk cannot follow, at its place in a walked body, with the declarations it may run: a call no rule settles
 * is `receiver-unproven` when it lists candidates and `callee-unknown` when it lists none, unless its situation names another reason.
 */
function callCut(place: string, candidates: readonly string[], reason: CutReason = candidates.length > 0 ? "receiver-unproven" : "callee-unknown", subReason?: CutSubReason, cause: readonly string[] = []): Cut {
  return { kind: "unresolved-link", at: [place, ...candidates], reason, ...(subReason === undefined ? {} : { subReason }), ...(cause.length === 0 ? {} : { cause: sortedUnique(cause) }), reach: { kind: "call-at", place } };
}

type Dispatch = { to: GraphSymbol; alternatives: readonly GraphSymbol[]; cut?: undefined } | { to?: undefined; cut: Cut; alternatives?: readonly GraphSymbol[] };

interface SyntaxIndex {
  callables: ReadonlyMap<string, readonly DeclaredCallable[]>;
  functionValueCalls: ReadonlySet<string>;
}

function functionValueKey({ line, receiver, member }: FunctionValueCall): string {
  return `${line}:${receiver}.${member}`;
}

/** `derive`, computed once per key for the life of one walk. */
function memoizedBy<A, K, V>(keyOf: (argument: A) => K, derive: (argument: A) => V): (argument: A) => V {
  const known = new Map<K, V>();
  return (argument) => {
    const key = keyOf(argument);
    if (!known.has(key)) known.set(key, derive(argument));
    return known.get(key)!;
  };
}

/** A call written on `this` or `super`, or without a receiver. */
function isThisCall(spelling: string): boolean {
  const [receiver, member, ...rest] = compactSpelling(spelling).split(".");
  return member === undefined || (rest.length === 0 && (receiver === "this" || receiver === "super"));
}

/** Whether one of `places` names `declaration`: its name line sits inside the declaration's lines of the same file. */
function placesDeclaration(places: readonly MethodPlace[], declaration: GraphSymbol): boolean {
  return places.some((place) => place.file === declaration.file && declaration.startLine <= place.nameLine && place.nameLine <= declaration.endLine);
}

function thisMarked(child: Child, thisCall: boolean): Child {
  return thisCall ? { ...child, thisCall: true } : child;
}

function rawTypeName(name: string): string {
  return name.slice(0, name.indexOf("<")).split(".").at(-1)!;
}

/**
 * Whether a call of a declaration runs a function its body does not show: what an expression or a function of the
 * repository gives that is no function written there. What a library's call returns runs what it was handed.
 */
function returnsUnread({ holds, maker }: HeldValue, body: Body): boolean {
  if (holds !== "made") return holds !== "function";
  return maker !== undefined && body.children.some(({ place, via, deferred }) => via === "call" && deferred === undefined && place.line === maker.line && place.column === maker.column);
}

function declarationOf(symbol: TraceNode): TraceDeclaration {
  const declaration = indexedDeclaration(symbol) ?? symbol;
  return { key: declaration.id, file: declaration.file, symbol: declaration.name, kind: declaration.kind, start: declaration.startLine, end: declaration.endLine };
}

function stepOf(symbol: TraceNode, occurrence: Pick<WalkedStep, "at" | "via" | "deferred">): WalkedStep {
  return { declaration: declarationOf(symbol), ...occurrence, expanded: false, unsettled: false, children: [], external: [] };
}
