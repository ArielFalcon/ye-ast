import { kindOfChangedFile } from "../../domain/change/changed-file.ts";
import { CALL_EDGE_KINDS, CLASS_KINDS, EDGE_POLICY, isClassKind, isConstructedKind } from "../../domain/impact/edge-policy.ts";
import { hasTyping, profileOf } from "../../domain/languages/profiles.ts";
import type { CodeGraphReader, GraphEdge, GraphNodeId, GraphSymbol } from "../../ports/code-graph.port.ts";
import type { DeclaredMemberNames } from "../../ports/declared-member-names.port.ts";
import type { ImplicitChain, ImportOrigins } from "../../ports/import-origins.port.ts";
import { CALLABLE_KINDS, type CallBindings } from "./call-binding.ts";
import type { EdgeTargets, FollowedEdge } from "./edge-targets.ts";
import { isInside, placedBetween, type GraphNavigation } from "./graph-navigation.ts";
import type { ReconciledCalls } from "./reconciled-calls.ts";
import type { ReverseCalls } from "./reverse-calls.ts";
import { edgesInto } from "./graph-edges.ts";

/** A place that runs a constructor. `proven`: ye-ast bound it there itself; otherwise it stands as the edge the index holds into the class. */
export interface Construction extends FollowedEdge {
  proven?: true;
}

/** A construction that runs one of several constructors of its class, which its arguments do not tell apart. */
export interface ConstructionChoice {
  construction: Construction;
  among: readonly GraphSymbol[];
}

export interface ConstructionReading {
  edges: readonly Construction[];
  choices: readonly ConstructionChoice[];
  /** The places that may run `node`, or a constructor no source writes. */
  unsettled: readonly { node: GraphSymbol; file: string; line: number; name: string }[];
}

/**
 * The places that run a reached constructor. The index ends a construction at the class, and no edge states what a class
 * that writes no constructor runs of its superclass's, so from the constructor both are read here:
 * - a construction of its class whose number of arguments that constructor alone accepts, or a constant of its enum;
 * - a constructor of a subclass that runs it, by the call it writes or by the one the language supplies;
 * - a construction of a subclass that writes no constructor, when the one the language supplies runs it.
 * The calls that a language's receiver reading binds to one constructor (`super(...)`, `this(...)`, `X::new`) are
 * `ReverseCalls`'.
 */
export interface Constructions {
  into(nodes: readonly GraphSymbol[], signal?: AbortSignal): Promise<ConstructionReading>;
}

export interface ConstructionsDeps {
  store: CodeGraphReader;
  navigation: GraphNavigation;
  targets: Pick<EdgeTargets, "verdictsOf" | "redirectedInto">;
  bindings: Pick<CallBindings, "accepting">;
  reverse: Pick<ReverseCalls, "into">;
  origins: Pick<ImportOrigins, "implicitChains" | "acceptedCounts">;
  /** Whether a declaration's syntax states it is a constructor. */
  constructs(node: GraphSymbol): Promise<boolean>;
  ownedIn: ReconciledCalls["ownedIn"];
}

/** What a class runs of a constructor above it without a construction of that constructor's class. */
interface Inheriting {
  /** The subclasses that write no constructor and whose supplied one runs it. */
  supplied: GraphSymbol[];
  /** The calls subclass constructors make of it, written or supplied by the language. */
  chained: Construction[];
  /** The declarations whose supplied call may run it. */
  open: GraphSymbol[];
}

/** Whether `node` is a constructor by what the syntax of its file states. */
export function statedConstructors(syntaxOf: (file: string) => Promise<DeclaredMemberNames>): (node: GraphSymbol) => Promise<boolean> {
  return async (node) => (await syntaxOf(node.file)).callables.some((callable) => callable.construction && callable.name === node.name && callable.start <= node.startLine && node.startLine <= callable.nameLine);
}

const isTest = (file: string): boolean => kindOfChangedFile(file) === "test";
/** The index names an anonymous class between angle brackets. Its construction is one of the class it extends. */
const isAnonymous = ({ name }: GraphSymbol): boolean => name.startsWith("<");

export function createConstructions({ store, navigation, targets, bindings, reverse, origins, constructs, ownedIn }: ConstructionsDeps): Constructions {
  const constructorsRead = new Map<GraphNodeId, Promise<readonly GraphSymbol[]>>();
  /** The constructors a class writes, the signatures of an overloaded one included. */
  function constructorsOf(type: GraphSymbol): Promise<readonly GraphSymbol[]> {
    let read = constructorsRead.get(type.id);
    if (read === undefined) {
      const members = navigation.membersOf(type).filter(({ kind }) => CALLABLE_KINDS.includes(kind));
      read = Promise.all(members.map(constructs)).then((stated) => members.filter((_, index) => stated[index]));
      constructorsRead.set(type.id, read);
    }
    return read;
  }

  async function kept(edges: readonly GraphEdge[], target: GraphSymbol, signal?: AbortSignal): Promise<FollowedEdge[]> {
    navigation.load(edges.map((edge) => edge.source));
    const followed = edges.flatMap((edge): FollowedEdge[] => {
      const source = navigation.symbolOf(edge.source);
      return source === undefined || isTest(source.file) ? [] : [{ edge, source, target }];
    });
    const verdicts = await targets.verdictsOf(followed, signal);
    return followed.filter((_, index) => verdicts[index]!.kind === "keep");
  }

  const constructionsRead = new Map<GraphNodeId, Promise<readonly Construction[]>>();
  /** The constructions of a class: the edges the index holds into it, those a binding moves to it, and the written ones it records nothing of. */
  function constructionsOf(type: GraphSymbol, signal?: AbortSignal): Promise<readonly Construction[]> {
    let read = constructionsRead.get(type.id);
    if (read === undefined) {
      const proven = (edges: readonly FollowedEdge[]): Construction[] => edges.filter(({ edge, source }) => CALL_EDGE_KINDS.includes(edge.kind) && !isTest(source.file)).map((followed) => ({ ...followed, proven: true }));
      read = type.kind === "enum" ? constantsOf(type, signal) : (async () => [
        ...(await kept(edgesInto(store, [type.id], CALL_EDGE_KINDS), type, signal)),
        ...proven(await targets.redirectedInto([type], signal)),
        ...proven((await reverse.into([type], signal)).edges),
      ])();
      constructionsRead.set(type.id, read);
    }
    return read;
  }

  /** The constants of an enum, each a construction of it: one with a class body is the type the hierarchy places below the enum. */
  async function constantsOf(type: GraphSymbol, signal?: AbortSignal): Promise<readonly Construction[]> {
    const bodied = await kept(edgesInto(store, [type.id], ["extends"]), type, signal);
    const constants = [...navigation.membersOf(type).filter(({ kind }) => (EDGE_POLICY.bodiedMemberKinds as readonly string[]).includes(kind)), ...bodied.map(({ source }) => source)];
    return constants.map((constant) => callFrom(constant, type, constant.startLine, constant.startColumn, "instantiates"));
  }

  /** A constructor and the functions it holds, one of which may make its chaining call (ECMA-262 13.3.7.1); never those of a class it declares. */
  function bodiesIn(constructor: GraphSymbol): readonly GraphSymbol[] {
    const inside = navigation.symbolsInFile(constructor.file).filter((symbol) => symbol.id !== constructor.id && isInside(symbol, constructor));
    const classes = inside.filter(({ kind }) => isClassKind(kind));
    return [constructor, ...inside.filter((symbol) => !classes.some((type) => isInside(symbol, type)))];
  }

  async function subclassesOf(type: GraphSymbol, signal?: AbortSignal): Promise<readonly GraphSymbol[]> {
    if (type.kind === "enum") return [];
    const edges = await kept(edgesInto(store, [type.id], ["extends"]), type, signal);
    return [...new Map(edges.map(({ source }) => [source.id, source])).values()].filter((source) => isClassKind(source.kind) && !isAnonymous(source));
  }

  const callFrom = (source: GraphSymbol, target: GraphSymbol, line: number, column: number, kind: "calls" | "instantiates" = "calls"): Construction => ({
    edge: { source: source.id, target: target.id, kind, line, column, confidence: null, provenance: null, synthesizedBy: null, resolvedFrom: null },
    source, target, proven: true,
  });

  async function inheriting(constructor: GraphSymbol, type: GraphSymbol, signal?: AbortSignal): Promise<Inheriting> {
    const found: Inheriting = { supplied: [], chained: [], open: [] };
    const seen = new Set([type.id]);
    const pending = [type];
    for (let above = pending.pop(); above !== undefined; above = pending.pop()) {
      const chaining: { subclass: GraphSymbol; written: number; implicit: readonly GraphSymbol[] }[] = [];
      for (const subclass of await subclassesOf(above, signal)) {
        const profile = profileOf(subclass.file);
        if (profile === undefined || seen.has(subclass.id)) continue;
        seen.add(subclass.id);
        const written = await constructorsOf(subclass);
        const calls = await ownedIn(subclass.file);
        const { keyword, supplied } = profile.inheritedConstruction;
        if (supplied === "forwards-arguments") {
          for (const from of written.flatMap(bodiesIn)) for (const call of calls.get(from.id) ?? []) if (call.name === keyword) found.chained.push(callFrom(from, constructor, call.line, call.column - 1));
          if (written.length === 0) { found.supplied.push(subclass); pending.push(subclass); }
          continue;
        }
        const implicit = written.filter((from) => !(calls.get(from.id) ?? []).some(({ name }) => name === profile.chaining?.inherited || name === profile.chaining?.own));
        if (written.length === 0 || implicit.length > 0) chaining.push({ subclass, written: written.length, implicit });
      }
      const runs = await suppliedCallsRun(chaining.map(({ subclass }) => subclass), above, constructor, above.id === type.id, signal);
      for (const [index, { subclass, written, implicit }] of chaining.entries()) {
        if (runs[index] === "unknown") found.open.push(...(written === 0 ? [subclass] : implicit));
        if (runs[index] !== "constructor") continue;
        if (written === 0) { found.supplied.push(subclass); pending.push(subclass); }
        else for (const from of implicit) found.chained.push(callFrom(from, constructor, from.startLine, from.startColumn));
      }
    }
    return found;
  }

  /** Per subclass of `above`, whether the call the language supplies its constructors runs `constructor`: `direct`, a constructor of `above`, or through the one the language supplies `above`. */
  async function suppliedCallsRun(subclasses: readonly GraphSymbol[], above: GraphSymbol, constructor: GraphSymbol, direct: boolean, signal?: AbortSignal): Promise<readonly ("constructor" | "other" | "unknown")[]> {
    if (subclasses.length === 0) return [];
    const chains: readonly ImplicitChain[] = (await origins.implicitChains?.(subclasses.map(({ file, startLine, name }) => ({ file, line: startLine, name })), signal)) ?? subclasses.map(() => ({ kind: "unknown" }));
    const open = chains.some(({ kind }) => kind === "unknown");
    const [accepted] = open && direct ? ((await origins.acceptedCounts?.([{ file: constructor.file, start: constructor.startLine, name: constructor.name }], signal)) ?? []) : [];
    const undecided = accepted?.kind === "counts" && accepted.count > 0 ? "other" : "unknown";
    return chains.map((chain) => {
      if (chain.kind === "none") return "other";
      if (chain.kind === "unknown") return undecided;
      const run = placedBetween(store, chain.file, chain.start, chain.nameLine, chain.kind === "constructor" ? CALLABLE_KINDS : CLASS_KINDS);
      return run === undefined ? "unknown" : run.id === (direct ? constructor.id : above.id) ? "constructor" : "other";
    });
  }

  return {
    async into(nodes, signal) {
      const edges: Construction[] = [];
      const choices: ConstructionChoice[] = [];
      const unsettled: ConstructionReading["unsettled"][number][] = [];
      for (const node of nodes) {
        const type = navigation.ownersOf(node).find(({ kind }) => isConstructedKind(kind));
        if (type === undefined) continue;
        const constructors = await constructorsOf(type);
        if (!constructors.some(({ id }) => id === node.id)) continue;
        const into = (construction: Construction): Construction => ({ ...construction, target: node });
        const constructions = await constructionsOf(type, signal);
        /** A structural language's class has one constructor, whatever signatures it writes. */
        const selected = hasTyping(type.file, "structural") ? constructions.map(() => [node]) : await bindings.accepting(constructions.map(({ edge, source }) => ({
          call: { body: source, reference: { from: source.id, file: source.file, line: edge.line ?? source.startLine, column: edge.column ?? 0, name: type.name, kind: edge.kind, candidates: [] } }, among: constructors,
        })), signal);
        for (const [index, construction] of constructions.entries()) {
          const among = selected[index]!;
          if (among.length === 0) unsettled.push({ node, file: construction.source.file, line: construction.edge.line ?? construction.source.startLine, name: type.name });
          else if (!among.some(({ id }) => id === node.id)) continue;
          else if (among.length === 1) edges.push(into(construction));
          else choices.push({ construction, among });
        }
        const { supplied, chained, open } = await inheriting(node, type, signal);
        edges.push(...chained);
        for (const subclass of supplied) edges.push(...(await constructionsOf(subclass, signal)).map(into));
        for (const { file, startLine, name } of open) unsettled.push({ node, file, line: startLine, name });
      }
      return { edges, choices, unsettled };
    },
  };
}
