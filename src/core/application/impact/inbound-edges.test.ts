import { test } from "node:test";
import assert from "node:assert/strict";
import { declarationAnchor } from "../../domain/impact/impact-cuts.ts";
import { relation, type RelationKind, type Relation, type SymbolRef } from "../../domain/relations/relation.ts";
import type { FieldOrigin, LocalOrigin } from "../../domain/relations/field-origin.ts";
import type { MemberUseOrigin } from "../../domain/relations/member-use.ts";
import type { GraphSymbol } from "../../ports/code-graph.port.ts";
import { createInboundEdges, type InboundEdges } from "./inbound-edges.ts";
import { fakeCodeGraph, fakeNode, type FakeEdge, type FakeNode, type FakeUnresolved } from "../navigation/fake-code-graph.testing.ts";
import { walkImpact } from "./walk.ts";

const isTestFile = (path: string): boolean => path.includes("/test/");

interface Setup {
  inbound: InboundEdges;
  symbol(id: string): GraphSymbol;
  callers(id: string, contractChanged?: boolean): string[];
  throughMember(id: string): string[];
  throughDispatch(id: string): string[];
  basis(id: string): string[];
  scored(id: string, contractChanged?: boolean): [string, number, string | undefined][];
}

function setup(
  nodes: FakeNode[],
  edges: FakeEdge[],
  relations: readonly Relation[] = [],
  unresolved: readonly FakeUnresolved[] = [],
): Setup {
  const graph = fakeCodeGraph(nodes, edges, unresolved);
  const inbound = createInboundEdges(graph, isTestFile, relations);
  const symbol = (id: string): GraphSymbol => {
    const [found] = graph.symbolsByIds([id as GraphSymbol["id"]]);
    assert.ok(found, id);
    return found;
  };
  return {
    inbound,
    symbol,
    callers: (id, contractChanged = false) => inbound.callersOf(symbol(id), contractChanged).map((edge) => edge.from.id),
    throughMember: (id) => inbound.callersOf(symbol(id), false, "member").map((edge) => edge.from.id),
    throughDispatch: (id) => inbound.callersOf(symbol(id), false, "dispatch").map((edge) => edge.from.id),
    basis: (id) => inbound.callersOf(symbol(id), false).map((edge) => edge.basis),
    scored: (id, contractChanged = false) => inbound.callersOf(symbol(id), contractChanged).map((edge) => [edge.from.id, edge.confidence, edge.bridge]),
  };
}

const A = "src/A.java";
const B = "src/B.java";

test("a call or an instantiation from code is a caller with the score of its edge", () => {
  const s = setup(
    [fakeNode("target", "method", A, 1), fakeNode("caller", "method", B, 5), fakeNode("maker", "function", B, 9)],
    [{ from: "caller", to: "target", kind: "calls", confidence: 0.9 }, { from: "maker", to: "target", kind: "instantiates", confidence: 0.5 }],
  );
  assert.deepEqual(s.scored("target"), [["caller", 0.9, undefined], ["maker", 0.5, undefined]]);
});

test("an edge with no score counts 1, unless it is heuristic, and then 0.3", () => {
  const s = setup(
    [fakeNode("target", "method", A, 1), fakeNode("sure", "method", B, 5), fakeNode("guess", "method", B, 9)],
    [{ from: "sure", to: "target", kind: "calls" }, { from: "guess", to: "target", kind: "calls", provenance: "heuristic", synthesizedBy: "callback" }],
  );
  assert.deepEqual(s.scored("target"), [["sure", 1, undefined], ["guess", 0.3, undefined]]);
});

test("two edges from one caller make one caller with the stronger score", () => {
  const s = setup(
    [fakeNode("target", "method", A, 1), fakeNode("caller", "method", B, 5)],
    [{ from: "caller", to: "target", kind: "calls", confidence: 0.4 }, { from: "caller", to: "target", kind: "references", confidence: 0.9 }],
  );
  assert.deepEqual(s.scored("target"), [["caller", 0.9, undefined]]);
});

test("each reported basis retains only its own locations without losing callers or confidence", () => {
  const s = setup(
    [fakeNode("target", "class", A, 1), fakeNode("mixed", "method", B, 5, 15), fakeNode("reference", "method", B, 20, 25), fakeNode("constructor", "method", B, 30, 35)],
    [
      { from: "mixed", to: "target", kind: "references", line: 6, confidence: 0.9 },
      { from: "mixed", to: "target", kind: "instantiates", line: 8, confidence: 0.5 },
      { from: "reference", to: "target", kind: "references", line: 21 },
      { from: "constructor", to: "target", kind: "instantiates", line: 31 },
    ],
  );
  assert.deepEqual(s.inbound.callersOf(s.symbol("target"), false).map(({ from, basis, lines, confidence }) => [from.id, basis, lines, confidence]), [
    ["mixed", "reference", [6], 0.9], ["reference", "reference", [21], 1], ["constructor", "call", [31], 1],
  ]);
});

test("callers come in position order", () => {
  const s = setup(
    [fakeNode("target", "method", A, 1), fakeNode("late", "method", B, 30), fakeNode("early", "method", B, 3), fakeNode("other", "method", "src/0.java", 99)],
    ["late", "early", "other"].map((from) => ({ from, to: "target", kind: "calls" })),
  );
  assert.deepEqual(s.callers("target"), ["other", "early", "late"]);
});

test("a type that references a DTO is a caller, a field that references it is not", () => {
  const s = setup(
    [fakeNode("Dto", "interface", A, 1), fakeNode("use", "function", B, 5), fakeNode("alias", "type_alias", B, 9), fakeNode("field", "field", B, 12)],
    ["use", "alias", "field"].map((from) => ({ from, to: "Dto", kind: "references" })),
  );
  assert.deepEqual(s.callers("Dto"), ["use", "alias"]);
});

test("a use through this of a member, made inside the class that declares it, is a caller of that member", () => {
  const nodes = [
    fakeNode("Store", "class", B, 1, 30),
    fakeNode("resource", "property", B, 3, 5),
    fakeNode("total", "property", B, 7, 8),
    fakeNode("load", "method", B, 10, 12),
    fakeNode("lookalike", "method", B, 14, 16),
    fakeNode("Other", "class", B, 40, 50),
    fakeNode("elsewhere", "method", B, 42, 44),
  ];
  const edges = [...["resource", "total", "load", "lookalike"].map((to) => ({ from: "Store", to, kind: "contains" })), { from: "Other", to: "elsewhere", kind: "contains" }];
  const unresolved = [
    { from: "total", name: "this.resource.value", kind: "calls", file: B, line: 8 },
    { from: "load", name: "this.resource", kind: "references", file: B, line: 11 },
    { from: "lookalike", name: "this.resources.value", kind: "calls", file: B, line: 15 },
    { from: "elsewhere", name: "this.resource.value", kind: "calls", file: B, line: 43 },
  ];
  const s = setup(nodes, edges, [], unresolved);
  assert.deepEqual(s.callers("resource"), ["total", "load"]);
});

test("a subtype is a caller of its supertype", () => {
  const s = setup(
    [fakeNode("Base", "class", A, 1, 9), fakeNode("Sub", "class", B, 1, 9), fakeNode("Impl", "class", B, 20, 29)],
    [{ from: "Sub", to: "Base", kind: "extends" }, { from: "Impl", to: "Base", kind: "implements" }],
  );
  assert.deepEqual(s.callers("Base"), ["Sub", "Impl"]);
});

test("navigation, imports, containment and type edges are no calls", () => {
  const s = setup(
    [fakeNode("target", "method", A, 1), fakeNode("n", "method", B, 5), fakeNode("i", "method", B, 9), fakeNode("c", "method", B, 12), fakeNode("t", "method", B, 15)],
    [{ from: "n", to: "target", kind: "navigates" }, { from: "i", to: "target", kind: "imports" }, { from: "c", to: "target", kind: "contains" }, { from: "t", to: "target", kind: "type_of" }],
  );
  assert.deepEqual(s.callers("target"), []);
});

test("template, event and interface-bridge edges codegraph synthesizes are not followed", () => {
  const s = setup(
    [fakeNode("target", "method", A, 1), fakeNode("tpl", "method", B, 5), fakeNode("evt", "method", B, 9), fakeNode("bridge", "method", B, 12), fakeNode("cb", "method", B, 15)],
    [
      { from: "tpl", to: "target", kind: "calls", provenance: "heuristic", synthesizedBy: "angular-template" },
      { from: "evt", to: "target", kind: "calls", provenance: "heuristic", synthesizedBy: "angular-event" },
      { from: "bridge", to: "target", kind: "calls", provenance: "heuristic", synthesizedBy: "interface-impl" },
      { from: "cb", to: "target", kind: "calls", provenance: "heuristic", synthesizedBy: "callback" },
    ],
  );
  assert.deepEqual(s.callers("target"), ["cb"]);
});

test("code in a test file is never a caller", () => {
  const s = setup(
    [fakeNode("target", "method", A, 1), fakeNode("test", "method", "src/test/java/ATest.java", 5), fakeNode("real", "method", B, 5)],
    ["test", "real"].map((from) => ({ from, to: "target", kind: "calls" })),
  );
  assert.deepEqual(s.callers("target"), ["real"]);
});

test("a method stands for the type that declares it, and only a method does", () => {
  const s = setup(
    [fakeNode("Order", "class", A, 1, 20), fakeNode("total", "method", A, 5, 8), fakeNode("Inner", "class", A, 10, 12), fakeNode("TestOrder", "class", "src/test/java/T.java", 1, 3)],
    [{ from: "Order", to: "total", kind: "contains" }, { from: "Order", to: "Inner", kind: "contains" }, { from: "TestOrder", to: "total", kind: "contains" }],
  );
  assert.deepEqual(s.inbound.ownersOf(s.symbol("total")).map((owner) => owner.id), ["Order"]);
  assert.deepEqual(s.inbound.ownersOf(s.symbol("Inner")), []);
});

const HIERARCHY_NODES: FakeNode[] = [
  fakeNode("Repo", "interface", "src/Repo.java", 1, 9),
  fakeNode("Repo.save", "method", "src/Repo.java", 3, 3, "save"),
  fakeNode("Repo.find", "method", "src/Repo.java", 4, 4, "find"),
  fakeNode("Mem", "class", "src/Mem.java", 1, 9),
  fakeNode("Mem.save", "method", "src/Mem.java", 3, 3, "save"),
  fakeNode("Mem.find", "method", "src/Mem.java", 4, 4, "find"),
  fakeNode("Db", "class", "src/Db.java", 1, 9),
  fakeNode("Db.save", "method", "src/Db.java", 3, 3, "save"),
  fakeNode("use", "method", "src/Use.java", 3),
];
const HIERARCHY_EDGES: FakeEdge[] = [
  { from: "Mem", to: "Repo", kind: "implements", confidence: 0.8 },
  { from: "Db", to: "Repo", kind: "implements", confidence: 0.9 },
  { from: "Repo", to: "Repo.save", kind: "contains" },
  { from: "Repo", to: "Repo.find", kind: "contains" },
  { from: "Mem", to: "Mem.save", kind: "contains" },
  { from: "Mem", to: "Mem.find", kind: "contains" },
  { from: "Db", to: "Db.save", kind: "contains" },
  { from: "use", to: "Repo.save", kind: "calls", confidence: 0.9 },
];

test("an implementation is called by whoever calls the method it implements, through that method", () => {
  const s = setup(HIERARCHY_NODES, HIERARCHY_EDGES);
  assert.deepEqual(s.scored("Mem.save"), [["Repo.save", 0.8, "up"]]);
  assert.deepEqual(s.scored("Db.save"), [["Repo.save", 0.9, "up"]]);
  assert.deepEqual(s.callers("Repo.save"), ["use"]);
});

test("a changed declaration is also called by the methods that implement it, and a reached caller is not", () => {
  const s = setup(HIERARCHY_NODES, HIERARCHY_EDGES);
  assert.deepEqual(s.scored("Repo.save", true), [["Db.save", 0.9, "down"], ["Mem.save", 0.8, "down"], ["use", 0.9, undefined]]);
  assert.deepEqual(s.callers("Repo.save", false), ["use"]);
});

test("a changed implementation is called through the method it implements as well", () => {
  const s = setup(HIERARCHY_NODES, HIERARCHY_EDGES);
  assert.deepEqual(s.callers("Mem.save", true), ["Repo.save"]);
});

test("a method is bridged only to methods of its own name", () => {
  const s = setup(HIERARCHY_NODES, HIERARCHY_EDGES);
  assert.deepEqual(s.callers("Mem.find"), ["Repo.find"]);
  assert.deepEqual(s.callers("Repo.find", true), ["Mem.find"]);
});

test("the bridge climbs more than one level and keeps the weakest edge on the way", () => {
  const nodes = [
    fakeNode("Top", "interface", "src/Top.java", 1, 9),
    fakeNode("Top.run", "method", "src/Top.java", 2, 2, "run"),
    fakeNode("Mid", "class", "src/Mid.java", 1, 9),
    fakeNode("Leaf", "class", "src/Leaf.java", 1, 9),
    fakeNode("Leaf.run", "method", "src/Leaf.java", 2, 2, "run"),
  ];
  const edges: FakeEdge[] = [
    { from: "Mid", to: "Top", kind: "implements", confidence: 0.9 },
    { from: "Leaf", to: "Mid", kind: "extends", confidence: 0.6 },
    { from: "Top", to: "Top.run", kind: "contains" },
    { from: "Leaf", to: "Leaf.run", kind: "contains" },
  ];
  assert.deepEqual(setup(nodes, edges).scored("Leaf.run"), [["Top.run", 0.6, "up"]]);
});

test("an interface with more than forty implementations bridges to every one", () => {
  const impls = Array.from({ length: 45 }, (_, i) => `Impl${String(i).padStart(2, "0")}`);
  const nodes = [
    fakeNode("Port", "interface", "src/Port.java", 1, 9),
    fakeNode("Port.go", "method", "src/Port.java", 2, 2, "go"),
    ...impls.flatMap((id, i) => [fakeNode(id, "class", `src/${id}.java`, 1, 9), fakeNode(`${id}.go`, "method", `src/${id}.java`, 2, 2, "go"), fakeNode(`unused${i}`, "method", "src/u.java", i + 1)]),
  ];
  const edges: FakeEdge[] = [
    { from: "Port", to: "Port.go", kind: "contains" },
    ...impls.flatMap((id) => [{ from: id, to: "Port", kind: "implements" }, { from: id, to: `${id}.go`, kind: "contains" }]),
  ];
  assert.equal(setup(nodes, edges).callers("Port.go", true).length, 45);
});

test("a hierarchy that loops back on itself still ends", () => {
  const nodes = [
    fakeNode("X", "class", "src/X.java", 1, 9),
    fakeNode("X.run", "method", "src/X.java", 2, 2, "run"),
    fakeNode("Y", "class", "src/Y.java", 1, 9),
    fakeNode("Y.run", "method", "src/Y.java", 2, 2, "run"),
  ];
  const edges: FakeEdge[] = [{ from: "X", to: "Y", kind: "extends" }, { from: "Y", to: "X", kind: "extends" }, { from: "X", to: "X.run", kind: "contains" }, { from: "Y", to: "Y.run", kind: "contains" }];
  assert.deepEqual(setup(nodes, edges).callers("X.run", true), ["Y.run"]);
});

test("an implementation in a test file is not bridged to", () => {
  const nodes = [...HIERARCHY_NODES, fakeNode("Fake", "class", "src/test/java/Fake.java", 1, 9), fakeNode("Fake.save", "method", "src/test/java/Fake.java", 3, 3, "save")];
  const edges = [...HIERARCHY_EDGES, { from: "Fake", to: "Repo", kind: "implements" }, { from: "Fake", to: "Fake.save", kind: "contains" }];
  assert.deepEqual(setup(nodes, edges).callers("Repo.save", true), ["Db.save", "Mem.save", "use"]);
});

const TOP_LEVEL_NODES: FakeNode[] = [
  fakeNode("target", "function", A, 1, 3),
  fakeNode("main.ts", "file", "src/main.ts", 1, 30),
  fakeNode("boot", "function", "src/main.ts", 2, 9),
  fakeNode("inner", "function", "src/main.ts", 4, 6),
  fakeNode("App", "class", "src/main.ts", 12, 20),
  fakeNode("LIMIT", "constant", "src/main.ts", 22),
];

test("code a file runs at its top level reaches its top-level functions and classes, not its nested code or values", () => {
  const s = setup(TOP_LEVEL_NODES, [{ from: "main.ts", to: "target", kind: "calls", confidence: 0.9 }]);
  assert.deepEqual(s.scored("target"), [["boot", 0.9, undefined], ["App", 0.9, undefined]]);
});

test("a class nothing calls is reached through the top-level code of the files that import it", () => {
  const nodes = [...TOP_LEVEL_NODES, fakeNode("Svc", "class", A, 1, 9), fakeNode("Fn", "function", A, 20, 22)];
  const edges: FakeEdge[] = [{ from: "main.ts", to: "Svc", kind: "imports", confidence: 0.9 }, { from: "main.ts", to: "Fn", kind: "imports" }];
  const s = setup(nodes, edges);
  assert.deepEqual(s.callers("Svc"), ["boot", "App"]);
  assert.deepEqual(s.callers("Fn"), []);
});

test("a class a file uses at its top level is reached through that file alone, not through every file that imports it", () => {
  const nodes = [...TOP_LEVEL_NODES, fakeNode("Svc", "class", A, 1, 9), fakeNode("other.ts", "file", "src/other.ts", 1, 9), fakeNode("elsewhere", "function", "src/other.ts", 2, 4)];
  const edges: FakeEdge[] = [{ from: "main.ts", to: "Svc", kind: "instantiates" }, { from: "other.ts", to: "Svc", kind: "imports" }];
  assert.deepEqual(setup(nodes, edges).callers("Svc"), ["boot", "App"]);
});

test("a class with a caller is not also reached through its importers", () => {
  const nodes = [...TOP_LEVEL_NODES, fakeNode("Svc", "class", A, 1, 9), fakeNode("user", "method", B, 5)];
  const edges: FakeEdge[] = [{ from: "main.ts", to: "Svc", kind: "imports" }, { from: "user", to: "Svc", kind: "instantiates" }];
  assert.deepEqual(setup(nodes, edges).callers("Svc"), ["user"]);
});

test("top-level code of a test file never reaches a symbol", () => {
  const nodes = [fakeNode("Svc", "class", A, 1, 9), fakeNode("spec", "file", "src/test/x.ts", 1, 9), fakeNode("check", "function", "src/test/x.ts", 2, 4)];
  assert.deepEqual(setup(nodes, [{ from: "spec", to: "Svc", kind: "imports" }]).callers("Svc"), []);
});

const ref = (path: string, symbol: string, line: number): SymbolRef => ({ path, symbol, line });
const SVC = "src/app/svc.ts";
const CMP = "src/app/cmp.ts";

test("a class that injects or uses another in its template is a certain caller of it, one row per relation kind", () => {
  const kinds: RelationKind[] = ["injects", "uses-component", "uses-directive", "uses-pipe"];
  const s = setup(
    [fakeNode("Target", "class", SVC, 3, 9), ...kinds.map((kind, index) => fakeNode(kind, "class", CMP, 10 * (index + 1), 10 * (index + 1) + 5))],
    [],
    kinds.map((kind, index) => relation(kind, ref(CMP, kind, 10 * (index + 1) + 1), ref(SVC, "Target", 4))),
  );
  assert.deepEqual(s.scored("Target"), kinds.map((kind) => [kind, 1, undefined]));
  assert.deepEqual(s.basis("Target"), ["relation", "relation", "relation", "relation"]);
});

test("a relation joins its classes by file, a line inside the span and the simple name, never by position alone", () => {
  const s = setup(
    [
      fakeNode("Target", "class", SVC, 3, 9, "Svc"),
      fakeNode("Good", "class", CMP, 10, 20, "Good"),
      fakeNode("Late", "class", CMP, 30, 40, "Late"),
      fakeNode("Named", "class", CMP, 50, 60, "Named"),
      fakeNode("Moved", "class", "src/app/moved.ts", 10, 20, "Moved"),
    ],
    [],
    [
      relation("injects", ref(CMP, "Good", 12), ref(SVC, "Svc", 4)),
      relation("injects", ref(CMP, "Late", 25), ref(SVC, "Svc", 4)),
      relation("injects", ref(CMP, "Wrong", 55), ref(SVC, "Svc", 4)),
      relation("injects", ref("src/app/other.ts", "Moved", 12), ref(SVC, "Svc", 4)),
      relation("injects", ref(CMP, "Named", 55), ref(SVC, "Svc", 12)),
      relation("injects", ref(CMP, "Named", 55), ref(SVC, "Other", 4)),
      relation("injects", ref(CMP, "Named", 55), ref(CMP, "Svc", 4)),
    ],
  );
  assert.deepEqual(s.callers("Target"), ["Good"]);
});

test("a read of a constant is a caller from the declaration that writes it, else from the innermost declaration that holds the read, never from its type", () => {
  const read = (from: SymbolRef, line: number) => ({ ...relation("references", from, ref(A, "CACHE", 2)), at: { path: B, line } });
  const s = setup(
    [
      fakeNode("Store", "class", A, 1, 9, "Store"),
      fakeNode("CACHE", "constant", A, 2, 2, "CACHE"),
      fakeNode("Reader", "class", B, 1, 30, "Reader"),
      fakeNode("read", "method", B, 3, 5, "read"),
      fakeNode("KEY", "constant", B, 7, 7, "KEY"),
      fakeNode("Inner", "class", B, 10, 20, "Inner"),
      fakeNode("run", "method", B, 12, 14, "run"),
    ],
    [],
    [read(ref(B, "read", 3), 4), read(ref(B, "KEY", 7), 7), read(ref(B, "Anonymous", 13), 13), read(ref(B, "Reader", 1), 25)],
  );
  assert.deepEqual(s.callers("CACHE"), ["Reader", "read", "KEY", "run"]);
  assert.deepEqual(s.basis("CACHE"), ["reference", "reference", "reference", "reference"]);
});

test("a method, a test file, or a missing class is no end of a relation", () => {
  const s = setup(
    [
      fakeNode("Target", "class", SVC, 3, 9, "Svc"),
      fakeNode("Fn", "function", CMP, 10, 20, "Fn"),
      fakeNode("TestCmp", "class", "src/app/test/cmp.ts", 1, 9, "TestCmp"),
      fakeNode("Real", "class", CMP, 30, 40, "Real"),
      fakeNode("Method", "method", SVC, 5, 6, "Svc"),
    ],
    [],
    [
      relation("injects", ref(CMP, "Fn", 12), ref(SVC, "Svc", 4)),
      relation("injects", ref("src/app/test/cmp.ts", "TestCmp", 2), ref(SVC, "Svc", 4)),
      relation("injects", ref(CMP, "Real", 31), ref(SVC, "Svc", 4)),
      relation("injects", ref(CMP, "Real", 31), ref(SVC, "Svc", 5)),
    ],
  );
  assert.deepEqual(s.callers("Target"), ["Real"]);
  assert.deepEqual(s.callers("Method"), []);
});

test("a type reached through one of its members follows a subtype and a template that renders it, not an injection into it", () => {
  const nodes = [
    fakeNode("Svc", "class", SVC, 3, 9, "Svc"),
    fakeNode("Parent", "class", CMP, 10, 20, "Parent"),
    fakeNode("Peer", "class", CMP, 30, 40, "Peer"),
    fakeNode("Sub", "class", "src/app/sub.ts", 1, 9, "Sub"),
  ];
  const relations = [relation("uses-component", ref(CMP, "Parent", 11), ref(SVC, "Svc", 4)), relation("injects", ref(CMP, "Peer", 31), ref(SVC, "Svc", 4))];
  const s = setup(nodes, [{ from: "Sub", to: "Svc", kind: "extends" }], relations);
  assert.deepEqual(s.throughMember("Svc"), ["Parent", "Sub"]);
  assert.deepEqual(s.throughDispatch("Svc"), ["Parent"]);
  assert.deepEqual(s.callers("Svc"), ["Parent", "Peer", "Sub"]);
});

test("a proven own member excludes a reached free-function homonym without inventing its caller", () => {
  const nodes = [fakeNode("free", "function", A, 1, 3, "write"), fakeNode("Store", "class", SVC, 1, 10), fakeNode("member", "method", SVC, 3, 4, "write"), fakeNode("Owner", "class", CMP, 1, 20), fakeNode("caller", "method", CMP, 5, 9)];
  const graph = fakeCodeGraph(nodes, [{ from: "Store", to: "member", kind: "contains" }, { from: "Owner", to: "caller", kind: "contains" }], [{ from: "caller", name: "this.store.write", kind: "calls", file: CMP, line: 7, column: 4 }]);
  const proof = { owner: ref(CMP, "Owner", 1), receiver: ref(SVC, "Store", 1), member: ref(SVC, "write", 3), reference: { file: CMP, line: 7, column: 5, name: "this.store.write", kind: "calls" as const } };
  const inbound = createInboundEdges(graph, isTestFile, [], undefined, [proof]);
  const get = (id: string): GraphSymbol => graph.symbolsByIds([id as GraphSymbol["id"]])[0]!;
  assert.deepEqual(inbound.callersOf(get("free"), false), []);
  assert.equal(inbound.memberProofs(new Set([get("free").id])).targets.size, 1);
  assert.deepEqual([...inbound.memberProofs(new Set([get("free").id])).expanded], [declarationAnchor(A, "write")]);
  assert.equal(inbound.memberProofs(new Set()).expanded.size, 0);
  assert.deepEqual(inbound.callersOf(get("member"), false).map((edge) => edge.from.id), [get("caller").id]);
});


test("a proof whose receiver a provider may replace is a qualified caller that excludes no other target", () => {
  const nodes = [fakeNode("free", "function", A, 1, 3, "write"), fakeNode("Store", "class", SVC, 1, 10), fakeNode("member", "method", SVC, 3, 4, "write"), fakeNode("Owner", "class", CMP, 1, 20), fakeNode("caller", "method", CMP, 5, 9)];
  const graph = fakeCodeGraph(nodes, [{ from: "Store", to: "member", kind: "contains" }, { from: "Owner", to: "caller", kind: "contains" }], [{ from: "caller", name: "this.store.write", kind: "calls", file: CMP, line: 7, column: 4 }]);
  const substitutes = [{ class: ref(A, "Other", 8), at: { path: A, line: 12 } }];
  const proof = { owner: ref(CMP, "Owner", 1), receiver: ref(SVC, "Store", 1), member: ref(SVC, "write", 3), reference: { file: CMP, line: 7, column: 5, name: "this.store.write", kind: "calls" as const }, substitutes };
  const inbound = createInboundEdges(graph, isTestFile, [], undefined, [proof]);
  const [member] = graph.symbolsByIds(["member" as GraphSymbol["id"]]);
  assert.ok(member);
  assert.deepEqual(inbound.callersOf(member, false).map((edge) => [edge.from.id, edge.substitutes]), [["caller", substitutes]]);
  assert.equal(inbound.memberProofs().targets.size, 0);
  assert.equal(inbound.settledUses().size, 1);
});

for (const invalid of ["missing-member", "ambiguous-member", "missing-caller", "wrong-source-span", "wrong-receiver-owner", "duplicate-site", "uncertified-site"] as const) {
  test(`member proof refuses ${invalid} without an edge or exclusion`, () => {
    let nodes = [fakeNode("free", "function", A, 1, 3, "write"), fakeNode("Store", "class", SVC, 1, 10), fakeNode("member", "method", SVC, 3, 4, "write"), fakeNode("Owner", "class", CMP, 1, 20), fakeNode("caller", "method", CMP, 5, 9)];
    const edges: FakeEdge[] = [{ from: "Store", to: "member", kind: "contains" }, { from: "Owner", to: "caller", kind: "contains" }];
    const uses: FakeUnresolved[] = [{ from: "caller", file: CMP, line: 7, column: 4, name: "this.store.write", kind: "calls" }];
    if (invalid === "missing-member") nodes = nodes.filter(({ id }) => id !== "member");
    if (invalid === "ambiguous-member") { nodes.push(fakeNode("duplicate", "method", SVC, 3, 4, "write")); edges.push({ from: "Store", to: "duplicate", kind: "contains" }); }
    if (invalid === "missing-caller") nodes = nodes.filter(({ id }) => id !== "caller");
    if (invalid === "wrong-source-span") nodes = nodes.map((node) => node.id === "caller" ? { ...node, start: 10, end: 12 } : node);
    if (invalid === "wrong-receiver-owner") edges[0] = { from: "Owner", to: "member", kind: "contains" };
    if (invalid === "duplicate-site") uses.push({ ...uses[0]! });
    const graph = fakeCodeGraph(nodes, edges, uses);
    const proof = { owner: ref(CMP, "Owner", 1), receiver: ref(SVC, "Store", 1), member: ref(SVC, "write", 3), reference: { file: CMP, line: 7, column: 5, name: "this.store.write", kind: "calls" as const } };
    const inbound = createInboundEdges(graph, isTestFile, [], invalid === "uncertified-site" ? new Set() : undefined, [proof]);
    const [free] = graph.symbolsByIds(["free" as GraphSymbol["id"]]);
    assert.ok(free);
    assert.deepEqual(inbound.callersOf(free, false), []);
    assert.equal(inbound.settledUses().size, 0);
  });
}


for (const kind of ["function", "constant", "variable"]) {
  test(`an inline member proof can join its top-level ${kind} owner`, () => {
    const graph = fakeCodeGraph([
      fakeNode("Svc", "class", SVC, 1, 10), fakeNode("hit", "method", SVC, 3, 4),
      fakeNode("boot", kind, CMP, 5, 9), fakeNode("peer", "function", CMP, 11, 14),
    ], [{ from: "Svc", to: "hit", kind: "contains" }], [
      { from: "boot", name: "inject().hit", kind: "calls", file: CMP, line: 7, column: 0 },
      { from: "boot", name: "inject", kind: "calls", file: CMP, line: 7, column: 0 },
    ]);
    const proof = { owner: ref(CMP, "boot", 5), receiver: ref(SVC, "Svc", 1), member: ref(SVC, "hit", 3), reference: { file: CMP, line: 7, column: 1, name: "inject().hit", kind: "calls" as const } };
    const inbound = createInboundEdges(graph, isTestFile, [], undefined, [proof]);
    const [hit] = graph.symbolsByIds(["hit" as GraphSymbol["id"]]);
    assert.ok(hit);
    assert.deepEqual(inbound.callersOf(hit, false).map(({ from }) => from.id), ["boot"]);
    assert.equal(inbound.settledUses().size, 1);
  });
}


/** `Store.write` is two signatures and one implementation; `homonym` adds a `write` to another owner of the same file. */
function overloadedMember(overloads: ReadonlyMap<string, string> | undefined, homonym = false): { inbound: InboundEdges; implementation: GraphSymbol } {
  const nodes = [fakeNode("Store", "class", SVC, 1, 10), fakeNode("first", "method", SVC, 2, 2, "write"), fakeNode("second", "method", SVC, 3, 3, "write"), fakeNode("body", "method", SVC, 4, 6, "write"), fakeNode("Owner", "class", CMP, 1, 20), fakeNode("caller", "method", CMP, 5, 9)];
  const edges: FakeEdge[] = [{ from: "Store", to: "first", kind: "contains" }, { from: "Store", to: "second", kind: "contains" }, { from: "Store", to: "body", kind: "contains" }, { from: "Owner", to: "caller", kind: "contains" }];
  if (homonym) { nodes.push(fakeNode("Other", "class", SVC, 12, 16), fakeNode("other", "method", SVC, 13, 14, "write")); edges.push({ from: "Other", to: "other", kind: "contains" }); }
  const graph = fakeCodeGraph(nodes, edges, [{ from: "caller", name: "this.store.write", kind: "calls", file: CMP, line: 7, column: 4 }]);
  const proof = { owner: ref(CMP, "Owner", 1), receiver: ref(SVC, "Store", 1), member: ref(SVC, "write", 4), reference: { file: CMP, line: 7, column: 5, name: "this.store.write", kind: "calls" as const } };
  const corrections = overloads === undefined ? undefined : { dropped: new Set<string>(), into: new Map(), overloads: new Map([...overloads].map(([member, implementation]) => [member as GraphSymbol["id"], implementation as GraphSymbol["id"]])) };
  const inbound = createInboundEdges(graph, isTestFile, [], undefined, [proof], undefined, corrections);
  return { inbound, implementation: graph.symbolsByIds(["body" as GraphSymbol["id"]])[0]! };
}
const STORE_WRITE = new Map([["first", "body"], ["second", "body"], ["body", "body"]]);

test("a proven member use of an overload set's one implementation settles the use and anchors the set once", () => {
  const { inbound, implementation } = overloadedMember(STORE_WRITE);
  assert.deepEqual(inbound.callersOf(implementation, false).map((edge) => edge.from.id), ["caller"]);
  assert.equal(inbound.settledUses().size, 1);
  assert.deepEqual([...inbound.memberProofs(new Set([implementation.id])).expanded], [declarationAnchor(SVC, "write")]);
});

for (const [label, overloads, homonym] of [["without the overload reading", undefined, false], ["with a homonym in another owner of the file", STORE_WRITE, true]] as const) {
  test(`a proven member use of an overload set settles nothing ${label}, and keeps its caller`, () => {
    const { inbound, implementation } = overloadedMember(overloads, homonym);
    assert.deepEqual(inbound.callersOf(implementation, false).map((edge) => edge.from.id), ["caller"]);
    assert.equal(inbound.settledUses().size, 0);
    assert.equal(inbound.memberProofs(new Set([implementation.id])).expanded.size, 0);
  });
}

test("competing member proofs for one occurrence cannot settle it or invent calls", () => {
  const graph = fakeCodeGraph([fakeNode("Svc", "class", SVC, 1, 10), fakeNode("hit", "method", SVC, 3, 4), fakeNode("boot", "function", CMP, 5, 9)], [{ from: "Svc", to: "hit", kind: "contains" }], [{ from: "boot", name: "inject().hit", kind: "calls", file: CMP, line: 7, column: 0 }]);
  const proof = { owner: ref(CMP, "boot", 5), receiver: ref(SVC, "Svc", 1), member: ref(SVC, "hit", 3), reference: { file: CMP, line: 7, column: 1, name: "inject().hit", kind: "calls" as const } };
  const inbound = createInboundEdges(graph, isTestFile, [], undefined, [proof, proof]);
  const [hit] = graph.symbolsByIds(["hit" as GraphSymbol["id"]]);
  assert.ok(hit);
  assert.deepEqual(inbound.callersOf(hit, false), []);
  assert.equal(inbound.memberProofs().targets.size, 0);
  assert.equal(inbound.settledUses().size, 0);
});


test("strongest evidence keeps its own basis and locations while calls count toward the hub bound", () => {
  const s = setup([fakeNode("target", "method", A, 1), fakeNode("caller", "method", B, 5, 10)], [
    { from: "caller", to: "target", kind: "calls", confidence: 0.4, line: 6 },
    { from: "caller", to: "target", kind: "references", confidence: 0.9, line: 8 },
  ]);
  const [edge] = s.inbound.callersOf(s.symbol("target"), false);
  assert.equal(edge?.basis, "reference");
  assert.deepEqual(edge?.lines, [8]);
  assert.equal(edge?.confidence, 0.9);
  assert.equal(walkImpact([s.symbol("target")], s.inbound).reached[0]?.fanIn, 1);
});

test("an own-field member invocation references the field without calling the field", () => {
  const nodes = [fakeNode("State", "class", B, 1, 20), fakeNode("signal", "property", B, 2), fakeNode("direct", "method", B, 4, 6), fakeNode("update", "method", B, 8, 10)];
  const s = setup(nodes, [{ from: "State", to: "signal", kind: "contains" }], [], [
    { from: "direct", name: "this.signal", kind: "calls", file: B, line: 5 },
    { from: "update", name: "this.signal.update", kind: "calls", file: B, line: 9 },
  ]);
  assert.deepEqual(s.basis("signal"), ["call", "reference"]);
});

test("equal-confidence evidence selects a stable source occurrence regardless of store order", () => {
  const nodes = [fakeNode("target", "method", A, 1), fakeNode("caller", "method", B, 3, 10)];
  const edges = [
    { from: "caller", to: "target", kind: "references", confidence: 0.9, line: 4 },
    { from: "caller", to: "target", kind: "calls", confidence: 0.9, line: 8 },
  ];
  const first = setup(nodes, edges);
  const second = setup(nodes, edges.toReversed());
  assert.deepEqual(first.inbound.callersOf(first.symbol("target"), false), second.inbound.callersOf(second.symbol("target"), false));
  assert.deepEqual(first.basis("target"), ["reference"]);
});


test("equal-basis locations merge only at the selected confidence", () => {
  const s = setup([fakeNode("target", "class", A, 1), fakeNode("caller", "method", B, 5, 15)], [
    { from: "caller", to: "target", kind: "calls", confidence: 0.4, line: 12 },
    { from: "caller", to: "target", kind: "calls", confidence: 0.9, line: 8 },
    { from: "caller", to: "target", kind: "instantiates", confidence: 0.9, line: 10 },
  ]);
  const [edge] = s.inbound.callersOf(s.symbol("target"), false);
  assert.equal(edge?.basis, "call");
  assert.equal(edge?.confidence, 0.9);
  assert.deepEqual(edge?.lines, [8, 10]);
});

test("a template member proof makes its component a caller only for a test-free member of the proven receiver", () => {
  const API = "src/api.ts";
  const OTHER = "src/other.ts";
  const nodes = [
    fakeNode("Api", "class", API, 1, 10), fakeNode("archive", "method", API, 3, 5),
    fakeNode("Other", "class", OTHER, 1, 10), fakeNode("otherArchive", "method", OTHER, 3, 5, "archive"),
    fakeNode("Twin", "class", "src/twin.ts", 1, 10), fakeNode("twinA", "method", "src/twin.ts", 3, 5, "archive"), fakeNode("twinB", "method", "src/twin.ts", 3, 6, "archive"),
    fakeNode("Page", "component", "src/page.ts", 1, 9), fakeNode("Misowned", "component", "src/misowned.ts", 1, 9), fakeNode("Tested", "component", "src/test/tested.ts", 1, 9),
  ];
  const graph = fakeCodeGraph(nodes, [{ from: "Api", to: "archive", kind: "contains" }, { from: "Other", to: "otherArchive", kind: "contains" }, { from: "Twin", to: "twinA", kind: "contains" }, { from: "Twin", to: "twinB", kind: "contains" }]);
  const proof = (owner: SymbolRef, receiver: SymbolRef, file: string): MemberUseOrigin => ({ owner, receiver, member: ref(receiver.path, "archive", 3), reference: { file, line: 2, column: 5, name: "api.archive", kind: "calls" }, template: true });
  const inbound = createInboundEdges(graph, isTestFile, [], new Set(), [
    proof(ref("src/page.ts", "Page", 1), ref(API, "Api", 1), "src/page.html"),
    { ...proof(ref("src/misowned.ts", "Misowned", 1), ref(OTHER, "Other", 1), "src/misowned.ts"), member: ref(API, "archive", 3) },
    proof(ref("src/page.ts", "Page", 1), ref("src/twin.ts", "Twin", 1), "src/page.html"),
    proof(ref("src/test/tested.ts", "Tested", 1), ref(API, "Api", 1), "src/test/tested.html"),
  ]);
  const [target, twin] = graph.symbolsByIds(["archive" as GraphSymbol["id"], "twinA" as GraphSymbol["id"]]);
  assert.ok(target && twin);
  assert.deepEqual(inbound.callersOf(target, false).map((edge) => [edge.from.id, edge.basis, edge.lines, edge.resource]), [["Page", "call", [2], "src/page.html"]]);
  assert.deepEqual(inbound.callersOf(twin, false), []);
});

const PORT_FILE = "src/port.ts";
const IMPL_FILE = "src/impl.ts";

/** A `Port` with two overloads of `save`, and `Impl` implementing it with the second one's signature. */
function implementingGraph() {
  const nodes = [fakeNode("Port", "interface", PORT_FILE, 1, 4), fakeNode("save1", "method", PORT_FILE, 2, 2, "save"), fakeNode("save2", "method", PORT_FILE, 3, 3, "save"), fakeNode("Impl", "class", IMPL_FILE, 1, 6), fakeNode("implSave", "method", IMPL_FILE, 4, 4, "save")];
  const edges: FakeEdge[] = [
    { from: "Port", to: "save1", kind: "contains" },
    { from: "Port", to: "save2", kind: "contains" },
    { from: "Impl", to: "implSave", kind: "contains" },
    { from: "Impl", to: "Port", kind: "implements" },
  ];
  return fakeCodeGraph(nodes, edges);
}

test("a method bridges to the contract declaration of its own signature", () => {
  const graph = implementingGraph();
  const implSave = graph.symbolsByIds(["implSave" as GraphSymbol["id"]])[0]!;
  const implemented = new Map([[implSave.id, { kind: "declarations" as const, declarations: [{ file: PORT_FILE, start: 3, nameLine: 3 }] }]]);
  const inbound = createInboundEdges(graph, isTestFile, [], undefined, undefined, undefined, { dropped: new Set(), into: new Map(), implemented });
  assert.deepEqual(inbound.callersOf(implSave, false).map((edge) => [edge.from.id, edge.bridge]), [["save2", "up"]]);
});

test("a method whose contract the port cannot settle keeps the by-name bridge to every overload", () => {
  const graph = implementingGraph();
  const implSave = graph.symbolsByIds(["implSave" as GraphSymbol["id"]])[0]!;
  const implemented = new Map([[implSave.id, { kind: "unknown" as const }]]);
  const inbound = createInboundEdges(graph, isTestFile, [], undefined, undefined, undefined, { dropped: new Set(), into: new Map(), implemented });
  assert.deepEqual(inbound.callersOf(implSave, false).map((edge) => edge.from.id), ["save1", "save2"]);
});

test("a contract change reaches only the implementation whose declarations name it", () => {
  const graph = implementingGraph();
  const [save1, save2] = ["save1", "save2"].map((id) => graph.symbolsByIds([id as GraphSymbol["id"]])[0]!);
  const implSave = graph.symbolsByIds(["implSave" as GraphSymbol["id"]])[0]!;
  const implemented = new Map([[implSave.id, { kind: "declarations" as const, declarations: [{ file: PORT_FILE, start: 2, nameLine: 2 }] }]]);
  const inbound = createInboundEdges(graph, isTestFile, [], undefined, undefined, undefined, { dropped: new Set(), into: new Map(), implemented });
  assert.deepEqual(inbound.callersOf(save2!, true).map((edge) => edge.from.id), []);
  assert.deepEqual(inbound.callersOf(save1!, true).map((edge) => [edge.from.id, edge.bridge]), [["implSave", "down"]]);
});

const SIGNATURE_NODES: FakeNode[] = [
  fakeNode("Dto", "class", A, 1, 9),
  fakeNode("Port", "interface", B, 1, 12),
  fakeNode("Port.save", "method", B, 3, 4, "save"),
  fakeNode("Holder", "class", "src/Holder.java", 1, 9),
];
const SIGNATURE_EDGES: FakeEdge[] = [{ from: "Port", to: "Port.save", kind: "contains" }, { from: "Port.save", to: "Dto", kind: "references", line: 3, confidence: 0.9 }];
const writes = (owner: string, line: number): Relation => ({ ...relation("references", ref(B, owner, 1), ref(A, "Dto", 1)), at: { path: B, line } });

test("a type reference written inside a member the graph holds an edge for is the member's, so the type is reached as its owner", () => {
  const s = setup(SIGNATURE_NODES, SIGNATURE_EDGES, [writes("Port", 3)]);
  assert.deepEqual(s.callers("Dto"), ["Port.save"]);
});

test("a type reference no member of the type holds an edge for stays a reference of the type", () => {
  const unedged = setup(SIGNATURE_NODES, [SIGNATURE_EDGES[0]!], [writes("Port", 3)]);
  assert.deepEqual(unedged.callers("Dto"), ["Port"]);
  const outside = setup(SIGNATURE_NODES, SIGNATURE_EDGES, [writes("Port", 8)]);
  assert.deepEqual(outside.callers("Dto"), ["Port", "Port.save"]);
});

test("whoever only holds a type that a change reached through the signature of one member is not reached", () => {
  const holder: Relation = { ...relation("references", ref("src/Holder.java", "Holder", 1), ref(B, "Port", 1)), at: { path: "src/Holder.java", line: 4 } };
  const graph = fakeCodeGraph(SIGNATURE_NODES, SIGNATURE_EDGES);
  const dto = graph.symbolsByIds(["Dto" as GraphSymbol["id"]]);
  const walked = walkImpact(dto, createInboundEdges(graph, isTestFile, [writes("Port", 3), holder]));
  assert.deepEqual(walked.reached.map(({ symbol }) => symbol.id), ["Dto", "Port", "Port.save"]);
});

test("an advised-by relation reaches the advised method from its advice", () => {
  const s = setup([fakeNode("place", "method", A, 3), fakeNode("before", "method", B, 7)], [], [relation("advised-by", { path: A, symbol: "place", line: 3 }, { path: B, symbol: "before", line: 7 })]);
  assert.deepEqual(s.callers("before"), ["place"]);
  assert.deepEqual(s.basis("before"), ["relation"]);
});
