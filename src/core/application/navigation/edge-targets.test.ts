import { test } from "node:test";
import assert from "node:assert/strict";
import type { MemberUseOrigin } from "../../domain/relations/member-use.ts";
import type { GraphNodeId } from "../../ports/code-graph.port.ts";
import type { ReceiverBinding } from "../../ports/declared-member-names.port.ts";
import type { ImportOrigins, OutsideSupertypes, ReceiverMethod } from "../../ports/import-origins.port.ts";
import { createDeclarationModel } from "./declaration-model.ts";
import { createEdgeTargets, followsUnproven, NOTHING_DECLARED, settlementOf, type FollowedEdge } from "./edge-targets.ts";
import { fakeCodeGraph, type FakeEdge, type FakeNode } from "./fake-code-graph.testing.ts";

interface World {
  nodes: readonly FakeNode[];
  edges: readonly FakeEdge[];
  /** What `receiverMethods` answers per member; unknown otherwise. */
  receivers?: Readonly<Record<string, ReceiverMethod>>;
  receiverBindings?: readonly ReceiverBinding[];
  memberUses?: readonly MemberUseOrigin[];
  /** The declaration a written type name binds, and whether the file's scoping proves it is no other; nothing by default. */
  written?: Readonly<Record<string, { file: string; path: string; strict: boolean }>>;
  /** Whether the sources place every supertype; they do by default. */
  unplaced?: true;
  /** The files whose methods the syntax states a body for. */
  bodies?: readonly string[];
}

/** What the language pack answers of argument counts and outside supertypes; nothing by default. */
interface Signatures {
  /** The count every call writes, and the count each declaration accepts by its file. */
  counts?: { written: number; accepted: Readonly<Record<string, number>> };
  /** The outside supertypes of each declaration, by its file. */
  outside?: Readonly<Record<string, OutsideSupertypes>>;
}

function edgeTargetsOf(world: World & Signatures) {
  const store = fakeCodeGraph(world.nodes, world.edges);
  const { counts, outside } = world;
  const origins = {
    rootOrigins: async (sites) => sites.map(({ name }) => { const type = world.written?.[name]; return type?.strict === true ? { status: "complete", value: { kind: "repository", file: type.file, declared: type.path }, evidence: [] } : { status: "unknown", reason: "unresolved", evidence: [] }; }),
    rootBindings: async (sites) => sites.map(({ spelled }) => { const type = world.written?.[spelled]; return type === undefined ? { kind: "unknown" } : { kind: "located", root: spelled, file: type.file, path: type.path }; }),
    declaredSupertypes: async (sites) => sites.map(() => (world.unplaced ? { kind: "unknown" } : { kind: "supertypes", supertypes: [] })),
    receiverMethods: async (sites) => sites.map((site) => world.receivers?.[site.member] ?? { kind: "unknown" }),
    ...(counts === undefined ? {} : { argumentCounts: async (sites) => sites.map(() => ({ kind: "count", count: counts.written })), acceptedCounts: async (sites) => sites.map(({ file }) => ({ kind: "counts", count: counts.accepted[file]! })) }),
    ...(outside === undefined ? {} : { outsideSupertypes: async (sites) => sites.map(({ file }) => outside[file] ?? { kind: "unknown" }) }),
  } as Pick<ImportOrigins, "rootOrigins" | "rootBindings" | "receiverMethods" | "argumentCounts" | "acceptedCounts" | "outsideSupertypes" | "declaredSupertypes"> as ImportOrigins;
  return { store, targets: createEdgeTargets({
    origins,
    store,
    declarations: createDeclarationModel({ store, declarationsIn: async () => [] }),
    syntaxOf: async (file) => ({ ...NOTHING_DECLARED, callables: world.bodies?.includes(file) ? world.nodes.filter((node) => node.file === file && node.kind === "method").map((node) => ({ name: node.name ?? node.id, start: node.start, nameLine: node.start, body: true, overridable: true })) : [], receiverBindings: world.receiverBindings ?? [], calls: (world.receiverBindings ?? []).map(({ line, column, receiver, member }) => ({ kind: "calls" as const, line, column, name: `${receiver}.${member}`, owners: [] })) }),
    proofs: async () => ({ fields: [], locals: [], memberUses: world.memberUses ?? [] }),
  }) };
}

/** The verdict `EdgeTargets` gives the one call edge out of `from`, as the reverse families read it. */
async function verdictOf(world: World, from: string) {
  const { store, targets } = edgeTargetsOf(world);
  const [source] = store.symbolsByIds([from as GraphNodeId]);
  const [edge] = store.outgoingEdges([source!.id], ["calls"]);
  const followed: FollowedEdge = { edge: edge!, source: source!, target: store.symbolsByIds([edge!.target])[0]! };
  const [verdict] = await targets.verdictsOf([followed]);
  return verdict!.kind === "redirect" ? ["redirect", verdict!.to.id] : verdict!.kind === "keep" ? ["keep", settlementOf(verdict!)] : [verdict!.kind];
}

const A = "src/main/java/p/A.java";
const D = "src/main/java/p/D.java";
const USE = "src/main/java/p/Use.java";
const JAVA: World = {
  nodes: [{ id: "A", kind: "class", file: A, start: 3, end: 7 }, { id: "A.go", kind: "method", name: "go", file: A, start: 4, end: 6 }, { id: "D", kind: "class", file: D, start: 3, end: 7 }, { id: "D.go", kind: "method", name: "go", file: D, start: 4, end: 6 }, { id: "run", kind: "method", file: USE, start: 4, end: 7 }],
  edges: [{ from: "A", to: "A.go", kind: "contains" }, { from: "D", to: "D.go", kind: "contains" }, { from: "run", to: "D.go", kind: "calls", line: 6, column: 8 }],
};

test("a Java call edge is redirected to the method the receiver reading names, and kept where that reading names its target, by its name alone where it settles nothing (R1)", async () => {
  assert.deepEqual(await verdictOf({ ...JAVA, receivers: { go: { kind: "method", file: A, start: 4, nameLine: 4 } } }, "run"), ["redirect", "A.go"]);
  assert.deepEqual(await verdictOf({ ...JAVA, receivers: { go: { kind: "method", file: D, start: 4, nameLine: 4 } } }, "run"), ["keep", undefined]);
  assert.deepEqual(await verdictOf({ ...JAVA, receivers: { go: { kind: "unproven" } } }, "run"), ["keep", "name-match"]);
  assert.deepEqual(await verdictOf({ ...JAVA, receivers: { go: { kind: "unproven", repositoryWide: true } } }, "run"), ["keep", undefined]);
});

/** The verdict on `held.go()`, whose receiver's declaration writes the type `Held`, by what the reading answers of it. */
const heldBy = (answer: ReceiverMethod, held: { file: string; path: string; strict: boolean }, more: Partial<World> = {}): World => ({
  ...JAVA, receivers: { go: answer }, written: { Held: held },
  receiverBindings: [{ line: 6, column: 9, receiver: "held", member: "go", holds: { kind: "annotated", type: "Held", line: 5, column: 3 } }], ...more,
});

test("an unproven Java call is known by the type its receiver's declaration writes: kept as resolved where that type declares the target, and no call of it where it declares none", async () => {
  const unproven = { kind: "unproven" } as const;
  const none = { follows: false, into: [] };

  assert.deepEqual(await verdictOf(heldBy(unproven, { file: D, path: "D", strict: true }), "run"), ["keep", undefined]);
  assert.deepEqual(await verdictOf(heldBy(unproven, { file: D, path: "D", strict: false }), "run"), ["keep", undefined]);
  assert.deepEqual(await unprovenOf(heldBy(unproven, { file: A, path: "A", strict: true }), []), none);
});

test("a type another could shadow, a supertype the sources do not place, or a target declared below the type rules nothing out: the call is a name match", async () => {
  const unproven = { kind: "unproven" } as const;
  const below = { edges: [...JAVA.edges, { from: "D", to: "A", kind: "extends" }] };

  assert.deepEqual(await verdictOf(heldBy(unproven, { file: A, path: "A", strict: false }), "run"), ["keep", "name-match"]);
  assert.deepEqual(await verdictOf(heldBy(unproven, { file: A, path: "A", strict: true }, { unplaced: true }), "run"), ["keep", "name-match"]);
  assert.deepEqual(await verdictOf(heldBy(unproven, { file: A, path: "A", strict: true }, below), "run"), ["keep", "name-match"]);
});

test("a call generated code supplies runs no method the sources write a body for, and is a name match to one without a body where the receiver's type is not told", async () => {
  const generated = { ...JAVA, receivers: { go: { kind: "generated" } } } as const;

  assert.deepEqual(await unprovenOf({ ...generated, bodies: [D] }, []), { follows: false, into: [] });
  assert.deepEqual(await verdictOf(generated, "run"), ["keep", "name-match"]);
  assert.deepEqual(await verdictOf(heldBy({ kind: "generated" }, { file: D, path: "D", strict: false }), "run"), ["keep", undefined]);
});

const API = "src/api.ts";
const OTHER = "src/other.ts";
const SITE = "src/use.ts";
const TS: World = {
  nodes: [{ id: "Api", kind: "class", file: API, start: 1, end: 9 }, { id: "Api.load", kind: "method", name: "load", file: API, start: 2, end: 4 }, { id: "Sub", kind: "class", file: API, start: 11, end: 15 }, { id: "Sub.load", kind: "method", name: "load", file: API, start: 12, end: 14 }, { id: "Other", kind: "class", file: OTHER, start: 1, end: 5 }, { id: "Other.load", kind: "method", name: "load", file: OTHER, start: 2, end: 4 }, { id: "run", kind: "function", file: SITE, start: 3, end: 6 }],
  edges: [{ from: "Api", to: "Api.load", kind: "contains" }, { from: "Sub", to: "Sub.load", kind: "contains" }, { from: "Sub", to: "Api", kind: "extends" }, { from: "Other", to: "Other.load", kind: "contains" }, { from: "run", to: "Other.load", kind: "calls", line: 4, column: 4 }],
};
const proofOf = (member: string, line: number, receiver = "Api", receiverLine = 1): MemberUseOrigin => ({ owner: { path: SITE, symbol: "run", line: 3 }, receiver: { path: API, symbol: receiver, line: receiverLine }, member: { path: API, symbol: member, line }, reference: { file: SITE, line: 4, column: 5, name: "api.load", kind: "calls" } });
const constructed = (name: string): ReceiverBinding => ({ line: 4, column: 5, receiver: "api", member: "load", holds: { kind: "constructed", name, line: 3, column: 15 } });

test("an outside value receiver drops a name match only when the target cannot run under it", async () => {
  const world = { ...TS, receiverBindings: [constructed("Missing")], receivers: { load: { kind: "outside" as const, type: "Map", holds: "instance" as const } } };
  const verdict = async (supertypes: OutsideSupertypes) => {
    const { store, targets } = edgeTargetsOf({ ...world, outside: { [OTHER]: supertypes } });
    const [source] = store.symbolsByIds(["run" as GraphNodeId]);
    const [edge] = store.outgoingEdges([source!.id], ["calls"]);
    return (await targets.verdictsOf([{ source: source!, edge: edge!, target: store.symbolsByIds([edge!.target])[0]! }]))[0];
  };
  assert.deepEqual(await verdict({ kind: "types", types: [] }), { kind: "drop", root: { kind: "outside-receiver", type: "Map", receiver: "api" } });
  assert.deepEqual(await verdict({ kind: "types", types: ["kit#Base"] }), { kind: "keep", receiver: "api", derivation: "name-match", unproven: { kind: "unproven", dispatch: { type: "Map", holds: "instance" } } });
  assert.deepEqual(await verdictOf({ ...world, memberUses: [proofOf("Api.load", 2)] }, "run"), ["redirect", "Api.load"]);
});

test("a call edge on a value receiver is redirected to the method a member proof places (R3)", async () => {
  assert.deepEqual(await verdictOf({ ...TS, receiverBindings: [constructed("Api")], memberUses: [proofOf("Api.load", 2)] }, "run"), ["redirect", "Api.load"]);
});

test("a call edge on a value of a class its file declares is proven at the method that class declares nearest, and redirected there from a method of a class above it (R2)", async () => {
  const world = (holds: string, target: string): World => ({
    nodes: [{ id: "Api", kind: "class", file: SITE, start: 1, end: 5 }, { id: "Api.load", kind: "method", name: "load", file: SITE, start: 2, end: 4 }, { id: "Sub", kind: "class", file: SITE, start: 7, end: 11 }, { id: "Sub.load", kind: "method", name: "load", file: SITE, start: 8, end: 10 }, { id: "Plain", kind: "class", file: SITE, start: 13, end: 13 }, { id: "run", kind: "function", file: SITE, start: 15, end: 18 }],
    edges: [{ from: "Api", to: "Api.load", kind: "contains" }, { from: "Sub", to: "Sub.load", kind: "contains" }, { from: "Sub", to: "Api", kind: "extends" }, { from: "Plain", to: "Api", kind: "extends" }, { from: "run", to: target, kind: "calls", line: 17, column: 4 }],
    receiverBindings: [{ line: 17, column: 5, receiver: "api", member: "load", holds: { kind: "declared", name: holds, line: holds === "Sub" ? 7 : 13 } }],
  });

  assert.deepEqual(await verdictOf(world("Sub", "Api.load"), "run"), ["redirect", "Sub.load"]);
  assert.deepEqual(await verdictOf(world("Plain", "Sub.load"), "run"), ["redirect", "Api.load"]);
  assert.deepEqual(await verdictOf(world("Plain", "Api.load"), "run"), ["keep", "proven"]);
});

test("a call edge on a value of a class that declares several methods of its name stays a name match without a selection, as does a class that declares none", async () => {
  const world = (holds: string): World => ({
    nodes: [{ id: "Over", kind: "class", file: SITE, start: 1, end: 6 }, { id: "Over.load1", kind: "method", name: "load", file: SITE, start: 2, end: 2 }, { id: "Over.load2", kind: "method", name: "load", file: SITE, start: 3, end: 5 }, { id: "Empty", kind: "class", file: SITE, start: 8, end: 8 }, { id: "run", kind: "function", file: SITE, start: 10, end: 13 }],
    edges: [{ from: "Over", to: "Over.load1", kind: "contains" }, { from: "Over", to: "Over.load2", kind: "contains" }, { from: "run", to: "Over.load2", kind: "calls", line: 12, column: 4 }],
    receiverBindings: [{ line: 12, column: 5, receiver: "api", member: "load", holds: { kind: "declared", name: holds, line: holds === "Over" ? 1 : 8 } }],
  });

  assert.deepEqual(await verdictOf(world("Over"), "run"), ["keep", "name-match"]);
  assert.deepEqual(await verdictOf(world("Empty"), "run"), ["keep", "name-match"]);
});

const E = "src/main/java/p/E.java";
const HOMONYMS: World = {
  nodes: [...JAVA.nodes, { id: "E", kind: "class", file: E, start: 3, end: 7 }, { id: "E.go", kind: "method", name: "go", file: E, start: 4, end: 6 }, { id: "E.gone", kind: "field", name: "go", file: E, start: 7, end: 7 }, { id: "D.go1", kind: "method", name: "go", file: D, start: 5, end: 5 }],
  edges: [...JAVA.edges, { from: "E", to: "E.go", kind: "contains" }],
};
const placeOf = (file: string) => ({ file, start: 4, nameLine: 4 });

/** Whether the reverse families follow the edge out of `run`, and what the kept edges whose reading proves no step may run among `nodes`. */
async function unprovenOf(world: World & Signatures, nodes: readonly string[]) {
  const { store, targets } = edgeTargetsOf(world);
  const [source] = store.symbolsByIds(["run" as GraphNodeId]);
  const [edge] = store.outgoingEdges([source!.id], ["calls"]);
  const target = store.symbolsByIds([edge!.target])[0]!;
  const [verdict] = await targets.verdictsOf([{ edge: edge!, source: source!, target }]);
  const into = await targets.unprovenInto(store.symbolsByIds(nodes as GraphNodeId[]));
  return { follows: verdict!.kind === "keep" && followsUnproven(verdict!, target), into: into.map(({ node, reason, kept }) => [node.id, reason, kept]) };
}

test("an unproven reading with candidates keeps its edge only when they hold its target, and attributes the call to every other reached candidate (ADR-0089)", async () => {
  const offering = (...files: string[]): World => ({ ...HOMONYMS, receivers: { go: { kind: "unproven", candidates: files.map(placeOf) } } });

  assert.deepEqual(await unprovenOf(offering(A, D), ["A.go", "D.go", "E.go"]), { follows: true, into: [["A.go", "hidden-caller", true]] });
  assert.deepEqual(await unprovenOf(offering(A), ["A.go", "D.go", "E.go"]), { follows: false, into: [["A.go", "hidden-caller", false]] });
});

test("an unproven reading that offers a declaration of the target's own file and name keeps its edge, and one that offers none does not", async () => {
  const offering = (candidates: readonly { file: string; start: number; nameLine: number }[]): World => ({ ...HOMONYMS, receivers: { go: { kind: "unproven", candidates } } });

  assert.deepEqual(await unprovenOf(offering([placeOf(A), { file: D, start: 5, nameLine: 5 }]), ["A.go", "D.go1"]), { follows: true, into: [["A.go", "hidden-caller", true], ["D.go1", "hidden-caller", true]] });
  assert.deepEqual(await unprovenOf(offering([]), ["A.go", "D.go1"]), { follows: false, into: [] });
});

test("an unproven reading without candidates names each other reached method of the name that accepts the call's argument count, by name only", async () => {
  const uncounted: World = { ...HOMONYMS, receivers: { go: { kind: "unproven" } } };

  assert.deepEqual(await unprovenOf({ ...uncounted, counts: { written: 0, accepted: { [A]: 0, [D]: 0, [E]: 2 } } }, ["A.go", "D.go", "D.go1", "E.go"]), { follows: true, into: [["A.go", "name-only", true], ["D.go1", "name-only", true]] });
  assert.deepEqual(await unprovenOf(uncounted, ["A.go", "D.go1", "E.go", "E.gone"]), { follows: true, into: [["A.go", "name-only", true], ["D.go1", "name-only", true], ["E.go", "name-only", true]] });
});

test("an outside receiver the target may run under is not followed and names only the reached methods that may run under it, and a method reading or a reading that proves nothing in the repository names none", async () => {
  const outside: World & Signatures = { ...HOMONYMS, receivers: { go: { kind: "outside", type: "x.Lib" } }, outside: { [D]: { kind: "types", types: ["x.Lib"] }, [A]: { kind: "types", types: [] }, [E]: { kind: "types", types: ["x.Lib"] } } };

  assert.deepEqual(await unprovenOf(outside, ["A.go", "E.go"]), { follows: false, into: [["E.go", "name-only", false]] });
  assert.deepEqual(await unprovenOf({ ...HOMONYMS, receivers: { go: { kind: "method", file: D, start: 4, nameLine: 4 } } }, ["A.go", "E.go"]), { follows: true, into: [] });
  assert.deepEqual(await unprovenOf({ ...HOMONYMS, receivers: { go: { kind: "unproven", repositoryWide: true } } }, ["A.go", "E.go"]), { follows: true, into: [] });
});

const STORE = "src/store.ts";
const OTHER_STORE = "src/other-store.ts";
const SUB = "src/sub.ts";
const STRUCTURAL: World = {
  nodes: [{ id: "Store", kind: "class", file: STORE, start: 1, end: 6 }, { id: "Store.save", kind: "method", name: "save", file: STORE, start: 2, end: 4 }, { id: "Store.saveField", kind: "property", name: "save", file: STORE, start: 5, end: 5 }, { id: "Other.save2", kind: "method", name: "save", file: OTHER_STORE, start: 2, end: 2 }, { id: "Store.reset", kind: "method", name: "reset", file: STORE, start: 7, end: 7 }, { id: "Other", kind: "class", file: OTHER_STORE, start: 1, end: 6 }, { id: "Other.save", kind: "method", name: "save", file: OTHER_STORE, start: 2, end: 4 }, { id: "run", kind: "method", file: SUB, start: 4, end: 6 }],
  edges: [{ from: "Store", to: "Store.save", kind: "contains" }, { from: "Store", to: "Store.saveField", kind: "contains" }, { from: "Other", to: "Other.save", kind: "contains" }, { from: "run", to: "Other.save", kind: "calls", line: 5, column: 4 }],
};

test("a call edge of a structural language is moved by a method reading, not followed under an outside receiver its target cannot run under, kept by an unproven one, and a name match where an unknown one leaves a root nothing binds (ADR-0090)", async () => {
  const reading = (go: ReceiverMethod): World => ({ ...STRUCTURAL, receivers: { save: go } });

  assert.deepEqual(await verdictOf(reading({ kind: "method", file: STORE, start: 2, nameLine: 2 }), "run"), ["redirect", "Store.save"]);
  assert.deepEqual(await unprovenOf({ ...reading({ kind: "outside", type: "kit#Base", holds: "instance" }), outside: { [OTHER_STORE]: { kind: "types", types: [] } } }, ["Store.save"]), { follows: false, into: [] });
  assert.deepEqual(await unprovenOf(reading({ kind: "unproven" }), ["Store.save"]), { follows: true, into: [["Store.save", "name-only", true]] });
  assert.deepEqual(await verdictOf(reading({ kind: "unknown", reason: "capability-absent" }), "run"), ["keep", "name-match"]);
});

test("a structural language's method reading names the one member of the target's name the graph holds at its lines, keeps an edge whose target is there, and is unproven where none is", async () => {
  const reading = (file: string, start: number): World => ({ ...STRUCTURAL, receivers: { save: { kind: "method", file, start, nameLine: start } } });

  assert.deepEqual(await verdictOf(reading(STORE, 5), "run"), ["redirect", "Store.saveField"]);
  assert.deepEqual(await verdictOf(reading(OTHER_STORE, 2), "run"), ["keep", undefined]);
  assert.deepEqual(await unprovenOf(reading(OTHER_STORE, 2), ["Store.save"]), { follows: true, into: [] });
  assert.deepEqual(await unprovenOf(reading(STORE, 7), ["Store.save"]), { follows: true, into: [["Store.save", "name-only", true]] });
});
