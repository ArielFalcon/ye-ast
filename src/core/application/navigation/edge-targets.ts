import { CALL_EDGE_KINDS, FIELD_KINDS, EDGE_POLICY, edgeVerdict, FOLLOWED_EDGE_KINDS, holdsValue, rootOfName, type EdgeVerdict, type ReceiverSettlement, type RootOrigin } from "../../domain/impact/edge-policy.ts";
import { NOT_DECLARED_KINDS } from "../../domain/impact/importers-fact.ts";
import { mayRunDeclarationOf } from "../../domain/languages/call-targets.ts";
import { hasTyping } from "../../domain/languages/profiles.ts";
import { compactSpelling } from "../../domain/shared/call-place.ts";
import type { CodeGraphReader, GraphEdge, GraphNodeId, GraphSymbol } from "../../ports/code-graph.port.ts";
import type { DeclaredMemberNames } from "../../ports/declared-member-names.port.ts";
import type { ImportOrigins, ResolvedNameSite, RootBinding, UseSite } from "../../ports/import-origins.port.ts";
import type { ImportOrigin } from "../../domain/relations/resolved-reference.ts";
import type { ModuleDependencies, ModuleDependency } from "../../domain/impact/module-dependency.ts";
import type { TypeTarget } from "../../ports/type-bindings.port.ts";
import { createGraphNavigation, isInside, placedBetween, placedMember } from "./graph-navigation.ts";
import { declarationAt, importBindings } from "./import-bindings.ts";
import { provenKey, typedDeclaration } from "./proven-calls.ts";
import { CALLABLE_KINDS, createCallBindings, syntaxMemberOf, type CallBindings, type OutsideDispatch, type UnboundCall } from "./call-binding.ts";
import { bindingKey, createCallBinder, receiverBindingsByPlace, type CallBinder, type ReceiverProofs, type ReceiverSyntax } from "./call-binder.ts";
import type { DeclarationModel, ModelDeclaration } from "./declaration-model.ts";

export { SYNTAX_ONLY, type ReceiverProofs } from "./call-binder.ts";

/**
 * What the edges the graph resolved really reach, read from the root of the name each spells at its position through
 * the source file's own bindings (`ImportOrigins.rootOrigins`) and, for a root an import binds, the declaration the
 * module statements and the graph's `imports` edges join it to (`importBindings`). A root spelled alone that a declaration
 * of its file's own scope binds at the edge's place (a local, a destructured, caught or iterated binding, a local class, a
 * type parameter) reaches that declaration, never the one an outer binding of the name names (`lexicalVerdictsOf`). An
 * edge whose root proof reads past its root (`RootOrigin.pastRoot`) is kept: the root says where the chain starts, not what the call runs. A kept edge of a
 * TypeScript source into a member of a class or interface whose receiver is a value names that receiver (`EdgeTarget.receiver`): the
 * index matched such a call by name, and the language types structurally, so another object may stand there (ADR-0029
 * decision 11). The one owner of that decision for every family that reads graph edges as dependences.
 */
export interface EdgeTargets {
  /** One verdict per edge, in the order received; an edge the graph placed nowhere is kept. */
  verdictsOf(edges: readonly FollowedEdge[], signal?: AbortSignal): Promise<readonly EdgeTarget[]>;
  /**
   * The edges the graph matched elsewhere that the source's bindings prove reach one of `nodes`, each with that node as
   * its target, node by node in the order given: a name an import binds to it, or a name of it the graph matched to a
   * homonym declaration where it is in scope. Every candidate of every node is judged in one `verdictsOf`.
   */
  redirectedInto(nodes: readonly GraphSymbol[], signal?: AbortSignal): Promise<readonly FollowedEdge[]>;
  /**
   * The kept call edges into homonyms of `nodes` whose receiver reading proves no step (`UnprovenCall`) and that may run
   * one of `nodes` instead (ADR-0089 decision 1), node by node in the order given: a node among the reading's candidates
   * is `hidden-caller`, and, where the reading offers none, a node the call can run by its kind, its language, the
   * argument count it accepts (ADR-0084) and, under an outside receiver, its dispatch (ADR-0079 decision 5) is
   * `name-only`, save from a call that spells its callee alone and whose target is in its own file. A kept edge names no
   * node of its target's file and name, which a cut names by the target's own anchor.
   * `kept` tells whether the edge's own target is among the candidates, none of which an outside receiver offers.
   */
  unprovenInto(nodes: readonly GraphSymbol[], signal?: AbortSignal): Promise<readonly UnprovenCallInto[]>;
  /**
   * The kept call edges into graph homonyms of `members` whose receiver the base binds to one of them, each with that
   * member: calls of a member only the syntax states, which the index matched to a declaration of the same name elsewhere
   * (ADR-0093 decision 3).
   */
  syntaxMemberInto(members: readonly ModelDeclaration[], signal?: AbortSignal): Promise<readonly { member: ModelDeclaration; followed: FollowedEdge }[]>;
  /** Per local name `file`'s imports bind, the declaration the join proves it reaches, when it proves exactly one. */
  importedDeclarations(file: string): Promise<ReadonlyMap<string, GraphSymbol>>;
  /** The binder of member calls' receivers this read's proofs settle; absent without syntax or proofs. */
  binder: CallBinder | undefined;
  /** What the calls the index left without a target bind to, through `binder`; absent without it. */
  bindings: CallBindings | undefined;
}

export interface EdgeTargetsDeps {
  declarations: DeclarationModel;
  origins: ImportOrigins;
  store: CodeGraphReader;
  /**
   * The module statements that bind a root to a declaration: already read, or one file's asked when it is first needed.
   * Without them no edge is redirected.
   */
  modules?: ModuleDependencies | { statementsIn(file: string): Promise<readonly ModuleDependency[]> } | undefined;
  /** What a source's syntax states, read once per file; without it no kept edge names a receiver. */
  syntaxOf?: ((file: string) => Promise<DeclaredMemberNames>) | undefined;
  /**
   * The relations' origins and member proofs, read when an edge's receiver first needs them; with them every kept edge
   * that names a receiver is settled (`EdgeTarget.derivation`).
   */
  proofs?: (() => Promise<ReceiverProofs>) | undefined;
  /**
   * The declaration the type checker binds each call to, by `provenKey` (`typedCallsOf`), consulted before any other
   * proof (ADR-0037 decision 10); without it every edge is settled as ADR-0036 settles it.
   */
  typed?: ReadonlyMap<string, TypeTarget> | undefined;
  /** Whether a declaration's file is in the read's scope, for the candidates of an unbound call; every file by default. */
  inScope?: ((path: string) => boolean) | undefined;
}

/** The syntax of a source no reader parses: it states nothing. */
export const NOTHING_DECLARED: DeclaredMemberNames = { names: [], declarations: [], functionValueCalls: [], callables: [], receiverBindings: [], functionValues: [] };

/** A graph edge with both of its ends. */
export interface FollowedEdge {
  edge: GraphEdge;
  source: GraphSymbol;
  target: GraphSymbol;
}

/** One edge of the store, for naming it in a set; a handle inside one store, never output. */
export function edgeKey({ source, target, kind, line, column }: GraphEdge): string {
  return JSON.stringify([source, target, kind, line, column]);
}

/**
 * What an edge reaches (`EdgeVerdict`); a dropped one carries the root that binds its name outside the repository's
 * declarations. `receiver` is the value a kept call into a member of a class or interface is made on: the field's name for `this.f.m`, the parameter's or
 * variable's root for `v.m`, and empty for a call result or another expression. With the relations' proofs such an edge is
 * `proven` when a source proof binds the receiver to the class of the member it reaches, and a `name-match` otherwise. A
 * kept call the type checker binds to the edge's own target is `typed`, as is a call it moves to the declaration it binds;
 * either still names its receiver, since a typed binding proves the dependence, never what runs (ADR-0045 decision 5).
 */
export type EdgeTarget =
  | Exclude<EdgeVerdict<GraphSymbol>, { kind: "keep" | "drop" | "redirect" }>
  | { kind: "keep"; receiver?: string; derivation?: ReceiverSettlement; unproven?: UnprovenCall }
  | { kind: "redirect"; to: GraphSymbol; derivation?: "typed"; receiver?: string }
  | { kind: "drop"; root: ImportOrigin | LexicalRoot | OutsideReceiver | SyntaxMember };

/**
 * A call whose receiver's declared type is the type outside the repository `type`, under which the edge's target cannot
 * run (ADR-0079 decision 5), or which runs that type's member without dispatch (ADR-0087 decision 5).
 */
export interface OutsideReceiver {
  kind: "outside-receiver";
  type: string;
  receiver?: string;
}

/**
 * A kept call edge of a nominal language whose receiver reading proves no step (ADR-0089): the repository declarations
 * the call can run when the reading offers them (`candidates`, none for a member generated code supplies), or the outside
 * receiver under which the edge's target may run (`dispatch`); neither when the reading settles nothing. A family that
 * follows edges as dependences does not follow one whose target is not among the candidates, nor one under a `dispatch`:
 * the language binds that call outside the repository, and what may run there is said apart (`UnprovenCallInto`).
 */
export interface UnprovenCall {
  kind: "unproven";
  candidates?: readonly GraphSymbol[];
  dispatch?: OutsideDispatch;
  /** Nothing the sources state of the receiver offers the edge's target: the index matched it by its name alone. */
  matched?: true;
}

/** A kept call edge whose reading proves no step and may run `node` instead of its target. */
export interface UnprovenCallInto {
  node: GraphSymbol;
  followed: FollowedEdge;
  reason: "hidden-caller" | "name-only";
  kept: boolean;
}

/** Whether an answer names two declarations alike: by their file and name. */
const sameAnchor = (a: GraphSymbol, b: GraphSymbol): boolean => a.file === b.file && a.name === b.name;

/**
 * Whether a family that follows edges as dependences follows a kept edge: not when its receiver's type lies outside the
 * repository, nor when the reading's candidates exclude its target and every declaration an answer names as it names the
 * target.
 */
export function followsUnproven({ unproven }: Extract<EdgeTarget, { kind: "keep" }>, target: GraphSymbol): boolean {
  return unproven?.dispatch === undefined && (unproven?.candidates === undefined || unproven.candidates.some((candidate) => sameAnchor(candidate, target)));
}

/** How a family that follows a kept edge knows it: as it was settled, or by its name alone where nothing else offers its target. */
export function settlementOf({ derivation, unproven }: Extract<EdgeTarget, { kind: "keep" }>): ReceiverSettlement | undefined {
  return derivation ?? (unproven?.matched === true ? "name-match" : undefined);
}

/** A call on a receiver the base binds to a member only the syntax states, under which the edge's target, a graph declaration of the member's name, cannot run (ADR-0093 decision 3). */
export interface SyntaxMember {
  kind: "syntax-member";
  declaration: ModelDeclaration;
  receiver: string;
}

/** A root spelled alone that a declaration of its own file's scope binds, and the graph places no declaration of. */
export interface LexicalRoot {
  kind: "lexical";
  name: string;
}

/** The repository types a call's receiver may have, and whether its own is among them. */
interface StatedTypes {
  types: readonly GraphSymbol[];
  whole: boolean;
}
/** The receiver of a structural call whose root nothing in its file binds: a member of a value the language or the host supplies. */
const UNNAMED = Symbol("unnamed receiver");
const UNSTATED: StatedTypes = { types: [], whole: false };

const KEEP: EdgeTarget = { kind: "keep" };
const TYPED: EdgeTarget = { kind: "keep", derivation: "typed" };
const IMPORT = "imports";
/** The declarations a structural language's member reading may name: a method, or a field or property holding a function. */
export const MEMBER_KINDS: readonly string[] = [...CALLABLE_KINDS, ...FIELD_KINDS];
/** The members that hold a value a call may be made on; the index holds a final field a class initializes as a constant. */
const FIELD_VALUE_KINDS: readonly string[] = [...FIELD_KINDS, "constant", "variable"];
/** The types whose members a value receiver may stand for. */
const TYPE_KINDS: readonly string[] = EDGE_POLICY.ownerKinds;

export function createEdgeTargets({ origins, store, modules, syntaxOf, proofs, typed, inScope, declarations }: EdgeTargetsDeps): EdgeTargets {
  const verdicts = new Map<string, EdgeTarget>();
  const navigation = createGraphNavigation(store, () => false);
  const syntaxIndexes = new Map<string, Promise<ReceiverSyntax>>();
  const syntaxIn = (read: (file: string) => Promise<DeclaredMemberNames>, file: string): Promise<ReceiverSyntax> => {
    let held = syntaxIndexes.get(file);
    if (held === undefined) {
      held = read(file).then(({ receiverBindings, calls }) => {
        const callees = Map.groupBy(calls ?? [], (call) => `${call.line}:${call.column}`);
        return { receiverBindings: receiverBindingsByPlace(receiverBindings), callees: new Map([...callees].map(([place, at]) => [place, at.map((call) => compactSpelling(call.name))])) };
      });
      syntaxIndexes.set(file, held);
    }
    return held;
  };
  const binder = syntaxOf === undefined || proofs === undefined ? undefined : createCallBinder({ store, navigation, declarations, syntaxIn: (file) => syntaxIn(syntaxOf, file), proofs, importedDeclarations: (file) => bindingsOf(file), callablesIn: async (file) => (await syntaxOf(file)).callables });
  const bindings = binder === undefined ? undefined : createCallBindings({ store, navigation, origins, binder, declarations, importedDeclarations: (file) => bindingsOf(file), ...(inScope === undefined ? {} : { inScope }) });
  /** Per file, the declaration each local name its imports bind reaches, when the join proves exactly one. */
  const bound = new Map<string, ReadonlyMap<string, GraphSymbol>>();
  let extracted: ReadonlyMap<string, readonly ModuleDependency[]> | undefined;
  const candidatesRead = new Map<GraphNodeId, Promise<readonly FollowedEdge[]>>();

  async function bindingsOf(file: string): Promise<ReadonlyMap<string, GraphSymbol>> {
    let held = bound.get(file);
    if (held === undefined) {
      const dependencies = modules === undefined ? [] : "dependencies" in modules ? (extracted ??= Map.groupBy(modules.dependencies, (dependency) => dependency.file)).get(file) ?? [] : await modules.statementsIn(file);
      const byLocal = new Map<string, GraphSymbol[]>();
      for (const [binding, declaration] of await importBindings(store, file, dependencies, declarations)) {
        if (binding.local !== undefined) byLocal.set(binding.local, [...(byLocal.get(binding.local) ?? []), declaration]);
      }
      held = new Map([...byLocal].flatMap(([local, declarations]) => (new Set(declarations.map(({ id }) => id)).size === 1 ? [[local, declarations[0]!] as const] : [])));
      bound.set(file, held);
    }
    return held;
  }

  async function verdictsOf(edges: readonly FollowedEdge[], signal?: AbortSignal): Promise<readonly EdgeTarget[]> {
    const placed = [...new Map(edges.filter(({ edge }) => edge.line !== null && edge.column !== null && !verdicts.has(edgeKey(edge))).map((followed) => [edgeKey(followed.edge), followed])).values()];
    const fresh: FollowedEdge[] = [];
    const typedKept: { followed: FollowedEdge; verdict: Extract<EdgeTarget, { kind: "keep" | "redirect" }> }[] = [];
    for (const followed of placed) {
      const verdict = typedVerdictOf(followed);
      if (verdict === undefined) fresh.push(followed);
      else if (verdict.kind === "keep" || verdict.kind === "redirect") typedKept.push({ followed, verdict });
      else verdicts.set(edgeKey(followed.edge), verdict);
    }
    const typedReceivers = typedKept.length === 0 ? [] : await receiversOf(typedKept.map(({ followed }) => followed), signal);
    for (const [index, { followed, verdict }] of typedKept.entries()) {
      const receiver = typedReceivers[index];
      verdicts.set(edgeKey(followed.edge), typeof receiver !== "string" ? verdict : { ...verdict, receiver });
    }
    if (fresh.length > 0) {
      const roots = await origins.rootOrigins(fresh.map(({ edge, source, target }) => ({ file: source.file, line: edge.line!, column: edge.column! + 1, kind: edge.kind, name: target.name })), signal);
      const lexical = await lexicalVerdictsOf(fresh, roots, signal);
      const kept: FollowedEdge[] = [];
      for (const [index, followed] of fresh.entries()) {
        const { edge, source, target } = followed;
        const root = rootOfName(roots[index], { kind: edge.kind, name: target.name });
        const shadowed = lexical.get(index);
        if (shadowed !== undefined) {
          verdicts.set(edgeKey(edge), shadowed);
          continue;
        }
        const proven = root === undefined || root.pastRoot === true || root.status !== "complete" || root.value.kind !== "repository" || root.bare !== true ? undefined : root.value.declared !== undefined ? await declarationAt(declarations, root.value.file, root.value.declared) : (await bindingsOf(source.file)).get(target.name);
        const verdict = root === undefined || root.pastRoot === true ? undefined : edgeVerdict<GraphNodeId>(root, proven?.id, target);
        if (verdict?.kind === "redirect") verdicts.set(edgeKey(edge), { kind: "redirect", to: proven! });
        else if (verdict?.kind === "drop" && root!.status === "complete") verdicts.set(edgeKey(edge), { kind: "drop", root: root!.value });
        else kept.push(followed);
      }
      const receivers = await receiversOf(kept, signal);
      const declared = await declaredMethodsOf(kept, signal);
      for (const [index, followed] of kept.entries()) {
        const receiver = receivers[index];
        const method = declared.get(followed);
        if (typeof receiver !== "string") {
          if (method !== undefined && !("id" in method)) verdicts.set(edgeKey(followed.edge), method.kind === "unproven" ? { kind: "keep", unproven: method } : { kind: "drop", root: method });
          else if (method !== undefined && method.id !== followed.target.id) verdicts.set(edgeKey(followed.edge), { kind: "redirect", to: method });
          else verdicts.set(edgeKey(followed.edge), method === undefined && receiver === UNNAMED ? { kind: "keep", unproven: { kind: "unproven", matched: true } } : KEEP);
        } else {
          const verdict: EdgeTarget = binder === undefined || bindings === undefined ? { kind: "keep", receiver } : await receiverVerdict(followed, receiver, binder, bindings);
          if (verdict.kind === "keep" && verdict.derivation === "name-match" && method !== undefined && !("id" in method)) {
            if (method.kind === "outside-receiver") verdicts.set(edgeKey(followed.edge), { kind: "drop", root: { ...method, receiver } });
            else if (method.dispatch !== undefined) verdicts.set(edgeKey(followed.edge), { ...verdict, unproven: method });
            else verdicts.set(edgeKey(followed.edge), verdict);
          } else verdicts.set(edgeKey(followed.edge), verdict);
        }
      }
    }
    return edges.map(({ edge }) => verdicts.get(edgeKey(edge)) ?? KEEP);
  }

  /**
   * Per edge whose root is spelled alone and no origin proves, what the declaration of the file's own scope that binds the
   * root at the edge's place reaches: the edge stays when its target is that declaration, moves to the one the graph
   * places there otherwise, and reaches nothing the graph holds when the graph places none or several. An import of the
   * name, or any binding but a declaration, leaves the edge to the root's verdict.
   */
  async function lexicalVerdictsOf(edges: readonly FollowedEdge[], roots: readonly (RootOrigin | undefined)[], signal?: AbortSignal): Promise<ReadonlyMap<number, EdgeTarget>> {
    const asked = edges.flatMap((followed, index) => (roots[index]?.bare === true && roots[index].status !== "complete" ? [{ ...followed, index }] : []));
    if (asked.length === 0) return new Map();
    const bindings = await origins.rootBindings(asked.map(({ edge, source, target }): UseSite => ({ file: source.file, line: edge.line!, column: edge.column! + 1, spelled: target.name, owner: { name: source.name, line: source.startLine, endLine: source.endLine } })), signal);
    const found = new Map<number, EdgeTarget>();
    for (const [k, { source, target, index }] of asked.entries()) {
      const binding = bindings[k];
      if (binding?.kind !== "local" && binding?.kind !== "declared") continue;
      const declared = navigation.symbolsInFile(source.file).filter((symbol) => symbol.name === binding.root && !NOT_DECLARED_KINDS.includes(symbol.kind) && binding.lines.some((line) => symbol.startLine <= line && line <= symbol.endLine));
      if (declared.some((symbol) => symbol.id === target.id)) continue;
      found.set(index, declared.length === 1 ? { kind: "redirect", to: declared[0]! } : { kind: "drop", root: { kind: "lexical", name: binding.root } });
    }
    return found;
  }

  /**
   * What the type checker binds an edge's call to: its own target keeps it, another declaration the graph holds takes it,
   * and a declaration outside the repository drops it. A call bound to nothing the graph places is settled as before.
   */
  function typedVerdictOf({ edge, source, target }: FollowedEdge): EdgeTarget | undefined {
    if (typed === undefined || !CALL_EDGE_KINDS.includes(edge.kind)) return undefined;
    const bound = typed.get(provenKey(source.file, edge.line!, edge.column! + 1, target.name));
    if (bound === undefined) return undefined;
    if (bound.kind === "external") return { kind: "drop", root: { kind: "external", module: bound.module } };
    if (bound.kind === "ambient") return { kind: "drop", root: { kind: "ambient", name: bound.name } };
    const declared = typedDeclaration(store, bound);
    if (declared === undefined) return undefined;
    return declared.id === target.id ? TYPED : { kind: "redirect", to: declared, derivation: "typed" };
  }

  /**
   * Per kept edge, the receiver it is called on when that receiver is a value (a parameter or a variable, by the binder's
   * scoping), a field read through `this` (`this.f.m`) or no name at all (a call result, `f().m`, empty), rather than a
   * class, a function, an import or `this` itself. The receiver the source's syntax binds at the call decides first,
   * whatever it holds; the root's binding decides otherwise, and `UNNAMED` a root that no declaration or import binds.
   */
  async function receiversOf(edges: readonly FollowedEdge[], signal?: AbortSignal): Promise<readonly (string | typeof UNNAMED | undefined)[]> {
    const read = syntaxOf;
    if (read === undefined) return [];
    const asked: (FollowedEdge & { index: number })[] = [];
    for (const [index, followed] of edges.entries()) {
      if (!hasTyping(followed.source.file, "structural")) continue;
      const member = (FIELD_KINDS as readonly string[]).includes(followed.target.kind) || navigation.ownersOf(followed.target).some((owner) => TYPE_KINDS.includes(owner.kind));
      const bound = !member && followed.target.kind === "function" && (await syntaxIn(read, followed.source.file)).receiverBindings.has(bindingKey(followed.edge.line!, followed.edge.column! + 1, followed.target.name));
      if (member || bound) asked.push({ ...followed, index });
    }
    if (asked.length === 0) return [];
    const bindings = await origins.rootBindings(asked.map(({ edge, source, target }): UseSite => ({ file: source.file, line: edge.line!, column: edge.column! + 1, spelled: target.name, owner: { name: source.name, line: source.startLine, endLine: source.endLine } })), signal);
    /** The body's own binding, or a declaration of the file the index holds as no class, function or other non-value node. */
    const isValue = (file: string, binding: RootBinding | undefined): binding is Extract<RootBinding, { kind: "local" | "declared" }> =>
      binding?.kind === "local" ||
      (binding?.kind === "declared" && !navigation.symbolsInFile(file).some((symbol) => symbol.name === binding.root && !holdsValue(symbol.kind) && binding.lines.some((line) => symbol.startLine <= line && line <= symbol.endLine)));
    const receivers: (string | typeof UNNAMED | undefined)[] = [];
    for (const [k, { edge, source, target, index }] of asked.entries()) {
      const bound = (await syntaxIn(read, source.file)).receiverBindings.get(bindingKey(edge.line!, edge.column! + 1, target.name));
      const binding = bindings[k];
      if (bound !== undefined) receivers[index] = bound === "ambiguous" ? "" : bound.receiver;
      else if (binding?.kind === "this") receivers[index] = binding.member === undefined || binding.member === target.name ? undefined : binding.member;
      else if (isValue(source.file, binding)) receivers[index] = binding.root;
      else if (binding === undefined || binding.kind === "unknown" || binding.kind === "ambient") receivers[index] = UNNAMED;
    }
    return receivers;
  }

  /**
   * What the base binds an edge on a value receiver to (ADR-0041 decision 4): `proven` at the declaration it binds, a
   * redirect from a homonym or a method above it, `proven` where its receiver's type offers that one declaration, and a
   * `name-match` otherwise. Dependence is the binding the language makes at compile time, so a declared type proves it
   * even where what runs is unproven.
   */
  async function receiverVerdict({ edge, source, target }: FollowedEdge, receiver: string, settle: CallBinder, bind: CallBindings): Promise<EdgeTarget> {
    const place = { file: source.file, line: edge.line!, column: edge.column! + 1 };
    const proof = await settle.receiverOf({ body: source, ...place, member: target.name, receiver });
    const binding = await bind.ofReceiver(proof, target.name, [target], place);
    const member = syntaxMemberOf(binding);
    if (member !== undefined) return { kind: "drop", root: { kind: "syntax-member", declaration: member, receiver } };
    if (binding.target !== undefined && binding.target.id !== target.id) return { kind: "redirect", to: binding.target, receiver };
    const offered = binding.candidates.length === 1 && binding.candidates[0]!.id === target.id && binding.attributed.length > 0;
    return { kind: "keep", receiver, derivation: binding.target !== undefined || offered ? "proven" : "name-match" };
  }

  /**
   * Per call edge of any language, the method the receiver reading names at its place (ADR-0044 decision 1, ADR-0090), the
   * outside receiver whose type the edge's target cannot run under or whose member the call runs without dispatch, or
   * what an `unproven` reading or an outside receiver the target may run under leaves open (`UnprovenCall`); none where the
   * reading names the target itself, or proves nothing anywhere in the repository. A structural language's method is the one
   * method, field or property of the target's name the graph holds at its lines; `unproven` where it holds none or
   * several, none of which is the edge's own target.
   */
  async function declaredMethodsOf(edges: readonly FollowedEdge[], signal?: AbortSignal): Promise<ReadonlyMap<FollowedEdge, GraphSymbol | OutsideReceiver | UnprovenCall>> {
    const asked = bindings === undefined ? [] : edges.filter(({ edge, target }) => edge.kind === "calls" || (edge.kind === "instantiates" && CALLABLE_KINDS.includes(target.kind)));
    if (bindings === undefined || asked.length === 0) return new Map();
    const found = await bindings.receiverMethods(asked.map(({ edge, source, target }) => ({ file: source.file, line: edge.line!, column: edge.column! + 1, member: target.name })), signal);
    const methods = new Map<FollowedEdge, GraphSymbol | OutsideReceiver | UnprovenCall>();
    /** The edges whose target the reading does not single out: what the sources state of the receiver decides whether anything but the name does. */
    const open: { followed: FollowedEdge; generated?: true; candidates?: readonly GraphSymbol[] }[] = [];
    for (const [index, followed] of asked.entries()) {
      const { edge, source, target } = followed;
      const answer = found[index];
      const call = callOf(followed);
      const settled = bindings.settleDeclared({ kind: "declared", member: target.name, form: "member", call }, answer);
      if (answer?.kind === "method" && !hasTyping(source.file, "nominal")) {
        const member = placedMember(store, answer, target.name, MEMBER_KINDS, target);
        methods.set(followed, member ?? { kind: "unproven" });
      } else if (settled.kind === "declaration") methods.set(followed, settled.target);
      else if (settled.kind === "receiver" && settled.dispatch !== undefined) {
        const runs = settled.dispatch.exact !== true && (await bindings.mayRunUnder(settled.dispatch, target, signal));
        methods.set(followed, runs ? { kind: "unproven", dispatch: settled.dispatch } : { kind: "outside-receiver", type: settled.dispatch.type });
      } else if (answer?.kind === "generated") open.push({ followed, generated: true });
      else if (answer?.kind === "unproven" && answer.repositoryWide !== true) {
        if (answer.candidates === undefined) open.push({ followed });
        else {
          const placed = answer.candidates.flatMap(({ file, start, nameLine }) => placedBetween(store, file, start, nameLine, CALLABLE_KINDS) ?? []);
          const candidates = (await namesOf(followed))?.[0] === "super" ? await runnableThroughSuper(placed) : placed;
          if (candidates.length === 1 && candidates.length < placed.length) methods.set(followed, candidates[0]!);
          else if (candidates.every((candidate) => sameAnchor(candidate, target)) || !candidates.some((candidate) => sameAnchor(candidate, target))) methods.set(followed, { kind: "unproven", candidates });
          else open.push({ followed, candidates });
        }
      } else if (edge.kind === "instantiates") open.push({ followed });
    }
    /** A record's constructors are callables of their file: a construction that writes another number of arguments runs none the edge names. */
    const constructions = open.filter(({ followed, generated }) => followed.edge.kind === "instantiates" && generated === undefined);
    const accepting = constructions.length === 0 ? [] : await bindings.accepting(constructions.map(({ followed }) => ({ call: callOf(followed), among: [followed.target] })), signal);
    for (const [index, { followed }] of constructions.entries()) if (accepting[index]!.length === 0) methods.set(followed, { kind: "unproven", candidates: [] });
    const undecided = open.filter(({ followed, generated }) => followed.edge.kind !== "instantiates" || generated === true);
    const stated = await statedReceiverTypes(undecided.map(({ followed }) => followed), signal);
    const placedTypes = await placedHierarchies(stated.flatMap(({ types }) => types), signal);
    for (const [index, { followed, generated, candidates }] of undecided.entries()) {
      const { target } = followed;
      const { types, whole: stating } = stated[index]!;
      const whole = stating && types.every(({ id }) => placedTypes.has(id));
      const offered = types.some((type) => binder?.declares(type, target) === true);
      if (generated === true && offered) continue;
      /** A member none of the receiver's possible types declares comes from outside, so only a type below one of them may run the target. */
      const elsewhere = candidates === undefined && !offered && (generated === true ? whole || (await hasBody(target)) : whole && !types.some((type) => navigation.ownersOf(target).some((owner) => owner.id === type.id || navigation.typesAround(type, "down").some((below) => below.type.id === owner.id))));
      methods.set(followed, { kind: "unproven", ...(elsewhere ? { candidates: [] } : { ...(candidates === undefined ? {} : { candidates }), ...(offered ? {} : { matched: true as const }) }) });
    }
    return methods;
  }

  const callOf = ({ edge, source, target }: FollowedEdge): UnboundCall => ({ body: source, reference: { from: source.id, file: source.file, line: edge.line!, column: edge.column!, name: target.name, kind: edge.kind, candidates: [] } });

  /** The names a call spells before its member, when one call of the member starts at the edge's place. */
  async function namesOf({ edge, source, target }: FollowedEdge): Promise<readonly string[] | undefined> {
    const callees = syntaxOf === undefined ? [] : (await syntaxIn(syntaxOf, source.file)).callees.get(`${edge.line}:${edge.column! + 1}`) ?? [];
    const spelled = callees.filter((callee) => callee === target.name || callee.endsWith(`.${target.name}`));
    return spelled.length === 1 ? spelled[0]!.split(".").slice(0, -1) : undefined;
  }

  /** Of the members a superclass offers a call on `super`, those with a body: the call runs one of them, never an abstract one (JLS 15.12.3). */
  async function runnableThroughSuper(offered: readonly GraphSymbol[]): Promise<readonly GraphSymbol[]> {
    const bodies = await Promise.all(offered.map(hasBody));
    return bodies.includes(true) ? offered.filter((_, index) => bodies[index]) : offered;
  }

  /** The types whose supertypes, and theirs, the sources all place in the repository or outside it. */
  async function placedHierarchies(types: readonly GraphSymbol[], signal?: AbortSignal): Promise<ReadonlySet<GraphNodeId>> {
    if (origins.declaredSupertypes === undefined || types.length === 0) return new Set();
    const lineages = new Map(types.map((type) => [type.id, [type, ...navigation.typesAround(type, "up").map((above) => above.type)]]));
    const asked = [...new Map([...lineages.values()].flat().map((type) => [type.id, type])).values()];
    const stated = await origins.declaredSupertypes(asked.map(({ file, startLine, name }) => ({ file, line: startLine, name })), signal);
    const settled = new Set(asked.filter((_, index) => { const answer = stated[index]; return answer?.kind === "supertypes" && answer.supertypes.every(({ kind }) => kind !== "unknown"); }).map(({ id }) => id));
    return new Set([...lineages].filter(([, lineage]) => lineage.every(({ id }) => settled.has(id))).map(([id]) => id));
  }

  /** Whether the syntax states a body for a method; generated code and a proxy never run one the sources write. */
  async function hasBody({ file, name, startLine }: GraphSymbol): Promise<boolean> {
    return (await syntaxOf?.(file))?.callables.some((callable) => callable.body && callable.name === name && callable.start <= startLine && startLine <= callable.nameLine) === true;
  }

  /**
   * Per call edge of a nominal language, the repository types the sources state its receiver by, placed by the file's own
   * scoping: the type written where a variable or parameter is declared, the types a field's declaration names, the types
   * around the call for one on `this`, `super` or nothing, and the type itself for a static call. `whole` when the
   * receiver's type is one of them; otherwise the sources state none (a call result, an inferred type) or not all.
   */
  async function statedReceiverTypes(edges: readonly FollowedEdge[], signal?: AbortSignal): Promise<readonly StatedTypes[]> {
    if (syntaxOf === undefined || edges.length === 0) return edges.map(() => UNSTATED);
    const read = syntaxOf;
    const receivers = await Promise.all(edges.map(async (followed) => {
      const { edge, source, target } = followed;
      const binding = (await syntaxIn(read, source.file)).receiverBindings.get(bindingKey(edge.line!, edge.column! + 1, target.name));
      return { names: await namesOf(followed), written: binding !== undefined && binding !== "ambiguous" && binding.holds.kind === "annotated" ? binding.holds : undefined };
    }));
    const roots = await origins.rootBindings(edges.map(({ edge, source, target }): UseSite => ({ file: source.file, line: edge.line!, column: edge.column! + 1, spelled: target.name, owner: { name: source.name, line: source.startLine, endLine: source.endLine } })), signal);
    /** Where a type is written: at the variable's declaration, or as the first name of a static call. */
    const written = await typesNamedAt(edges.map(({ edge, source, target }, index): ResolvedNameSite => {
      const type = receivers[index]!.written;
      return type === undefined ? { file: source.file, line: edge.line!, column: edge.column! + 1, kind: "calls", name: target.name } : { file: source.file, line: type.line, column: type.column, kind: "references", name: type.type };
    }), signal);
    return Promise.all(edges.map(async ({ source }, index): Promise<StatedTypes> => {
      const { names, written: annotated } = receivers[index]!;
      const root = roots[index];
      const type = written[index];
      const typed: StatedTypes = type === undefined ? UNSTATED : { types: [type.type], whole: type.strict };
      if (annotated !== undefined) return typed;
      if (names === undefined) return UNSTATED;
      const around = navigation.symbolsInFile(source.file).filter((symbol) => TYPE_KINDS.includes(symbol.kind) && (symbol.id === source.id || isInside(source, symbol)));
      if (names.length === 0 || (names.length === 1 && (names[0] === "this" || names[0] === "super"))) {
        const imported = names.length === 0 && root?.kind === "located" ? await declarationAt(declarations, root.file, root.path) : undefined;
        return { types: [...around, ...(imported === undefined ? [] : navigation.ownersOf(imported))], whole: false };
      }
      if (names.length === 2 && names[0] === "this") return typesOfField(around, names[1]!, signal);
      if (names.length !== 1) return UNSTATED;
      return root?.kind === "this" ? typesOfField(around, names[0]!, signal) : typed;
    }));
  }

  /**
   * The repository type the name at each site is rooted at: `strict` where the file's scoping proves it is no other,
   * and otherwise the one it binds unless a type the sources do not show shadows it, which offers a member but rules
   * none out; none where it binds none.
   */
  async function typesNamedAt(sites: readonly ResolvedNameSite[], signal?: AbortSignal): Promise<readonly ({ type: GraphSymbol; strict: boolean } | undefined)[]> {
    const roots = sites.length === 0 ? [] : await origins.rootOrigins(sites, signal);
    const strict = await Promise.all(sites.map(async (_, index) => {
      const root = roots[index];
      return root?.status === "complete" && root.value.kind === "repository" && root.value.declared !== undefined ? declarationAt(declarations, root.value.file, root.value.declared) : undefined;
    }));
    const left = sites.flatMap((site, index) => (strict[index] === undefined && roots[index]?.status !== "complete" ? [{ site, index }] : []));
    const bound = left.length === 0 ? [] : await origins.rootBindings(left.map(({ site: { file, line, column, name } }): UseSite => ({ file, line, column, spelled: name, owner: { name: "", line: 0, endLine: 0 } })), signal);
    const lenient = new Map(await Promise.all(left.map(async ({ index }, k) => { const binding = bound[k]; return [index, binding?.kind === "located" ? await declarationAt(declarations, binding.file, binding.path) : undefined] as const; })));
    return sites.map((_, index) => {
      const type = strict[index] ?? lenient.get(index);
      return type === undefined ? undefined : { type, strict: strict[index] !== undefined };
    });
  }

  /** The repository types the declaration of a field names, of the nearest of `around` or of the types above them that declares it. */
  async function typesOfField(around: readonly GraphSymbol[], field: string, signal?: AbortSignal): Promise<StatedTypes> {
    const lineage = around.flatMap((type) => [type, ...navigation.typesAround(type, "up").map((above) => above.type)]);
    const declared = lineage.map((type) => navigation.membersOf(type).filter((member) => member.name === field && FIELD_VALUE_KINDS.includes(member.kind))).find((fields) => fields.length > 0) ?? [];
    if (declared.length !== 1) return UNSTATED;
    const [holder] = declared;
    const edges = store.outgoingEdges([holder!.id], ["references"]).filter(({ line, column }) => line !== null && column !== null);
    navigation.load(edges.map(({ target }) => target));
    const named = edges.flatMap(({ target, line, column }): ResolvedNameSite[] => { const type = navigation.symbolOf(target); return type === undefined ? [] : [{ file: holder!.file, line: line!, column: column! + 1, kind: "references", name: type.name }]; });
    const types = (await typesNamedAt(named, signal)).filter((type) => type !== undefined);
    const unplaced = store.unresolvedReferences([holder!.file]).some(({ from, kind }) => from === holder!.id && kind === "references");
    return { types: types.map(({ type }) => type), whole: types.length > 0 && types.length === named.length && types.every(({ strict }) => strict) && !unplaced };
  }

  return {
    verdictsOf,
    importedDeclarations: bindingsOf,
    binder,
    bindings,
    async redirectedInto(nodes, signal) {
      const candidatesOf: { node: GraphSymbol; found: readonly FollowedEdge[] }[] = [];
      for (const node of nodes) candidatesOf.push({ node, found: await candidatesInto(node) });
      const judged = await verdictsOf(candidatesOf.flatMap(({ found }) => found), signal);
      const moved: FollowedEdge[] = [];
      let index = 0;
      for (const { node, found } of candidatesOf) {
        for (const { edge, source } of found) {
          const verdict = judged[index++]!;
          if (verdict.kind === "redirect" && verdict.to.id === node.id) moved.push({ edge, source, target: node });
        }
      }
      return moved;
    },
    async syntaxMemberInto(members, signal) {
      const homonyms = store.declarationsNamed([...new Set(members.map(({ name }) => name))]);
      const placed = store.incomingEdges(homonyms.map(({ id }) => id), CALL_EDGE_KINDS).filter(({ line, column }) => line !== null && column !== null);
      const symbols = new Map(store.symbolsByIds([...new Set(placed.flatMap(({ source, target }) => [source, target]))]).map((symbol) => [symbol.id, symbol]));
      const found = placed.flatMap((edge): FollowedEdge[] => {
        const source = symbols.get(edge.source);
        const target = symbols.get(edge.target);
        return source === undefined || target === undefined ? [] : [{ edge, source, target }];
      });
      const judged = await verdictsOf(found, signal);
      return found.flatMap((followed, index) => {
        const verdict = judged[index]!;
        const root = verdict.kind === "drop" ? verdict.root : undefined;
        const member = root?.kind === "syntax-member" ? members.find(({ id }) => id === root.declaration.id) : undefined;
        return member === undefined ? [] : [{ member, followed }];
      });
    },
    async unprovenInto(nodes, signal) {
      const candidatesOf: { node: GraphSymbol; found: readonly FollowedEdge[] }[] = [];
      for (const node of nodes) candidatesOf.push({ node, found: (await candidatesInto(node)).filter(({ edge, target }) => CALL_EDGE_KINDS.includes(edge.kind) && target.name === node.name) });
      const judged = await verdictsOf(candidatesOf.flatMap(({ found }) => found), signal);
      const open: { node: GraphSymbol; followed: FollowedEdge; unproven: UnprovenCall }[] = [];
      let index = 0;
      for (const { node, found } of candidatesOf) {
        for (const followed of found) {
          const verdict = judged[index++]!;
          if (verdict.kind === "keep" && verdict.unproven !== undefined) open.push({ node, followed, unproven: verdict.unproven });
        }
      }
      const into: UnprovenCallInto[] = [];
      const byName = open.filter(({ unproven }) => unproven.candidates === undefined);
      const uncounted = bindings === undefined ? byName.map(() => false) : await bindings.takesNoCount(byName.map(({ node, followed: { edge, source, target } }) => ({ call: { body: source, reference: { from: source.id, file: source.file, line: edge.line!, column: edge.column!, name: target.name, kind: edge.kind, candidates: [] } }, declaration: node })), signal);
      const countedOut = new Set(byName.filter((_, at) => uncounted[at] === true));
      for (const entry of open) {
        const { node, followed, unproven } = entry;
        const kept = followsUnproven({ kind: "keep", unproven }, followed.target);
        if (unproven.candidates !== undefined) {
          if (unproven.candidates.some((candidate) => candidate.id === node.id)) into.push({ node, followed, reason: "hidden-caller", kept });
          continue;
        }
        if (countedOut.has(entry)) continue;
        if (!CALLABLE_KINDS.includes(node.kind) || !mayRunDeclarationOf(followed.source.file, node.file) || (await namesItsOwnFile(followed))) continue;
        if (unproven.dispatch !== undefined && (bindings === undefined || !(await bindings.mayRunUnder(unproven.dispatch, node, signal)))) continue;
        into.push({ node, followed, reason: "name-only", kept: unproven.dispatch === undefined });
      }
      return into;
    },
  };

  /** Whether a call spells its callee alone and the edge's target is a declaration of its own file, which that name names (RFC-0016 S12). */
  async function namesItsOwnFile({ edge, source, target }: FollowedEdge): Promise<boolean> {
    if (syntaxOf === undefined || target.file !== source.file) return false;
    return (await syntaxIn(syntaxOf, source.file)).callees.get(`${edge.line}:${edge.column! + 1}`)?.includes(target.name) === true;
  }

  /** The edges the graph matched elsewhere that may name `node`: through an import of it, or to a homonym declaration. */
  async function candidatesInto(node: GraphSymbol): Promise<readonly FollowedEdge[]> {
    let held = candidatesRead.get(node.id);
    if (held === undefined) {
      held = readCandidatesInto(node);
      candidatesRead.set(node.id, held);
    }
    return held;
  }

  async function readCandidatesInto(node: GraphSymbol): Promise<readonly FollowedEdge[]> {
    const candidates = new Map<string, FollowedEdge>();
    const collect = (edges: readonly GraphEdge[], named: (target: GraphSymbol) => boolean): void => {
      const placed = edges.filter((edge) => edge.target !== node.id && edge.line !== null && edge.column !== null);
      const symbols = new Map(store.symbolsByIds([...new Set(placed.flatMap((edge) => [edge.source, edge.target]))]).map((symbol) => [symbol.id, symbol]));
      for (const edge of placed) {
        const source = symbols.get(edge.source);
        const target = symbols.get(edge.target);
        if (source !== undefined && target !== undefined && named(target)) candidates.set(edgeKey(edge), { edge, source, target });
      }
    };
    const importing = store.symbolsByIds([...new Set(store.incomingEdges([node.id], [IMPORT]).map((edge) => edge.source))]);
    for (const file of new Set(importing.map((symbol) => symbol.file))) {
      const locals = new Set([...(await bindingsOf(file))].filter(([, declaration]) => declaration.id === node.id).map(([local]) => local));
      if (locals.size > 0) collect(store.outgoingEdges(store.symbolsInFiles([file]).map((symbol) => symbol.id), FOLLOWED_EDGE_KINDS), (target) => locals.has(target.name));
    }
    const homonyms = store.declarationsNamed([node.name]).filter((symbol) => symbol.id !== node.id);
    collect(store.incomingEdges(homonyms.map((symbol) => symbol.id), FOLLOWED_EDGE_KINDS), () => true);
    return [...candidates.values()];
  }
}
