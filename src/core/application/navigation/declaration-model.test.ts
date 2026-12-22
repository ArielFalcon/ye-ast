import assert from "node:assert/strict";
import { test } from "node:test";
import { createDeclarationModel, AmbiguousDeclaration } from "./declaration-model.ts";
import { fakeCodeGraph, fakeNode } from "./fake-code-graph.testing.ts";
import type { DeclaredDeclaration } from "../../ports/declared-member-names.port.ts";

const FILE = "src/a.ts";
const rootedGraph = (nodes: Parameters<typeof fakeCodeGraph>[0], edges: Parameters<typeof fakeCodeGraph>[1]) => {
  const file = fakeNode("fixture-file", "file", FILE, 1, 100);
  const roots = nodes.filter(({ kind, id }) => kind !== "file" && !edges.some(({ to, kind }) => to === id && kind === "contains"));
  return fakeCodeGraph([...nodes, file], [...edges, ...roots.map(({ id }) => ({ from: file.id, to: id, kind: "contains" }))]);
};
const declared = (name: string, line: number, container?: number): DeclaredDeclaration => ({
  name, kind: "method", invoked: true,
  span: { start: { line, column: 2 }, end: { line, column: 18 } },
  ...(container === undefined ? {} : { container: { line: container, column: 0 } }),
});

test("syntax joins the index identity and proven containment without a file node or duplicate member", async () => {
  const store = rootedGraph([fakeNode("file", "file", FILE, 1, 20), fakeNode("A", "class", FILE, 1, 9), fakeNode("m", "method", FILE, 3, 3)], [
    { from: "file", to: "A", kind: "contains" }, { from: "A", to: "m", kind: "contains" },
  ]);
  let reads = 0;
  const model = createDeclarationModel({ store, declarationsIn: async () => (reads++, [declared("m", 3, 1), declared("n", 5, 1)]) });
  const tree = await model.tree(FILE);
  assert.deepEqual(tree.map(({ declaration, children }) => [declaration.id, children.map(({ declaration }) => [declaration.id, declaration.path])]), [
    ["index:A", [["index:m", "A.m"], ["syntax:src/a.ts:5:2", "A.n"]]],
  ]);
  assert.equal((await model.select(FILE, "A.m"))[0]?.symbol?.id, "m");
  assert.equal((await model.select(FILE, "A.n"))[0]?.symbol, undefined);
  assert.deepEqual((await model.ownersOf(FILE, { line: 5, column: 3 })).map(({ name }) => name), ["n", "A"]);
  assert.deepEqual((await model.ownersOf(FILE, { line: 5, column: 18 })).map(({ name }) => name), ["A"]);
  assert.equal(reads, 1);
});

test("duplicate paths report both declarations while unproven containers receive no invented path", async () => {
  const store = rootedGraph([fakeNode("A", "class", FILE, 1, 10)], []);
  const model = createDeclarationModel({ store, declarationsIn: async () => [declared("n", 3, 1), declared("n", 5, 1), declared("hidden", 7, 6)] });
  await assert.rejects(model.select(FILE, "A.n"), (error: unknown) => error instanceof AmbiguousDeclaration && error.declarations.map(({ startLine }) => startLine).join(",") === "3,5");
  assert.equal((await model.list(FILE)).find(({ name }) => name === "hidden")?.path, undefined);
  assert.equal((await model.select(FILE, "hidden"))[0]?.path, undefined);
});

test("a constructor missing from the index never merges into its same-named class", async () => {
  const store = rootedGraph([fakeNode("A", "class", FILE, 1, 8)], []);
  const model = createDeclarationModel({ store, declarationsIn: async () => [declared("A", 3, 1)] });
  assert.deepEqual((await model.list(FILE)).map(({ path, symbol }) => [path, symbol?.kind]), [["A", "class"], ["A.A", undefined]]);
});

test("parser headers preceding indexed starts still join the same callable and its container", async () => {
  const store = rootedGraph([
    { ...fakeNode("run", "function", FILE, 1, 5), startColumn: 7, endColumn: 1 },
    { ...fakeNode("nested", "function", FILE, 3, 4, "run"), startColumn: 2, endColumn: 3 },
    { ...fakeNode("Box", "class", FILE, 7, 12), startColumn: 7, endColumn: 1 },
  ], [{ from: "run", to: "nested", kind: "contains" }]);
  const model = createDeclarationModel({ store, declarationsIn: async () => [
    { name: "run", kind: "function", invoked: true, span: { start: { line: 1, column: 0 }, end: { line: 5, column: 1 } } },
    { name: "Box", kind: "class", placementOnly: true, invoked: false, placement: { kind: "file" }, span: { start: { line: 7, column: 0 }, end: { line: 12, column: 1 } } },
    { name: "n", kind: "method", invoked: true, container: { line: 7, column: 0 }, span: { start: { line: 9, column: 2 }, end: { line: 10, column: 3 } } },
  ] });
  assert.equal((await model.select(FILE, "run"))[0]?.id, "index:run");
  assert.equal((await model.select(FILE, "run"))[0]?.invoked, true);
  assert.equal((await model.select(FILE, "Box.n"))[0]?.path, "Box.n");
});

test("a signature joins the declaration the syntax places under its name, whatever kind the index gives it, and no other", async () => {
  const place = (id: string, kind: string, line: number, columns: readonly [number, number], end = line) => ({ ...fakeNode(id, kind, FILE, line, end), startColumn: columns[0], endColumn: columns[1] });
  const header = (name: string, kind: DeclaredDeclaration["kind"], start: readonly [number, number], end: readonly [number, number]): DeclaredDeclaration => ({ name, kind, placementOnly: true, invoked: false, signature: `${name} header`, span: { start: { line: start[0], column: start[1] }, end: { line: end[0], column: end[1] } } });
  const store = rootedGraph([place("go", "function", 1, [18, 40]), place("handler", "method", 3, [4, 30]), place("Port", "interface", 5, [7, 1], 7), place("A", "class", 9, [0, 1], 14), place("around", "function", 16, [0, 1], 20), place("wrap", "function", 23, [2, 3], 24)], []);
  const send: DeclaredDeclaration = { ...declared("send", 6), placement: { kind: "nested", container: { line: 5, column: 0 } } };
  const constructor: DeclaredDeclaration = { ...declared("A", 11, 9), signature: "A()" };
  const written = [
    header("go", "value", [1, 13], [1, 40]), header("handler", "method", [3, 4], [3, 31]), header("Port", "interface", [5, 0], [7, 1]), send, constructor,
    { ...declared("around", 18), signature: "around(inner)" }, header("wrap", "method", [22, 0], [26, 1]),
  ];

  const model = createDeclarationModel({ store, declarationsIn: async () => written });
  assert.deepEqual((await model.list(FILE)).map(({ name, symbol, signature }) => [name, symbol?.kind, signature]), [
    ["go", "function", "go header"], ["handler", "method", "handler header"], ["Port", "interface", "Port header"], ["send", undefined, undefined], ["A", "class", undefined], ["A", undefined, "A()"], ["around", "function", undefined], ["wrap", "function", undefined],
  ]);
  assert.deepEqual((await model.select(FILE, "Port.send")).map(({ startLine }) => startLine), [6], "a type the index starts after `export` still holds what its syntax holds");
});

test("indexed overloads retain the existing declaration-set target semantics", async () => {
  const store = rootedGraph([fakeNode("A", "class", FILE, 1, 8), fakeNode("first", "method", FILE, 3, 3, "m"), fakeNode("second", "method", FILE, 5, 5, "m")], [
    { from: "A", to: "first", kind: "contains" }, { from: "A", to: "second", kind: "contains" },
  ]);
  const model = createDeclarationModel({ store, declarationsIn: async () => [declared("m", 3, 1), declared("m", 5, 1)] });
  assert.deepEqual((await model.select(FILE, "A.m")).map(({ symbol }) => symbol?.id), ["first", "second"]);
});

test("literal bindings compose nested paths while returned and computed literals remain unplaced", async () => {
  const store = rootedGraph([fakeNode("D", "constant", FILE, 1, 8)], []);
  const model = createDeclarationModel({ store, declarationsIn: async () => [
    { ...declared("D", 1), kind: "object", invoked: false, span: { start: { line: 1, column: 0 }, end: { line: 8, column: 1 } } },
    { ...declared("a", 2, 1), kind: "object", invoked: false, binding: { line: 1, column: 0 } },
    { ...declared("m", 3), container: { line: 2, column: 2 }, binding: { line: 2, column: 2 } },
    declared("detached", 12, 11),
  ] });
  assert.deepEqual((await model.select(FILE, "D.a.m")).map(({ name }) => name), ["m"]);
  assert.equal((await model.list(FILE)).find(({ name }) => name === "detached")?.path, undefined);
  assert.equal((await model.list(FILE)).filter(({ name }) => name === "D").length, 1);
});

test("indexed nested literal applies the syntax parent when the graph has no contains edge", async () => {
  const store = rootedGraph([fakeNode("outer", "function", FILE, 1, 5), fakeNode("child", "property", FILE, 2, 2)], []);
  const model = createDeclarationModel({ store, declarationsIn: async () => [
    { ...declared("outer", 1), kind: "function" },
    { ...declared("child", 2, 1), kind: "object", invoked: false },
  ] });
  assert.equal((await model.select(FILE, "outer.child"))[0]?.symbol?.id, "child");
  assert.equal((await model.list(FILE)).filter(({ name }) => name === "child").length, 1);
});

test("index-only declarations require a file edge or a represented parent to establish placement", async () => {
  const store = fakeCodeGraph([fakeNode("file", "file", FILE, 1, 10), fakeNode("root", "class", FILE, 2, 4), fakeNode("unknown", "class", FILE, 6, 8)], [
    { from: "file", to: "root", kind: "contains" },
  ]);
  const model = createDeclarationModel({ store, declarationsIn: async () => [] });
  assert.equal((await model.select(FILE, "root"))[0]?.name, "root");
  assert.equal((await model.select(FILE, "unknown"))[0]?.path, undefined);
  assert.equal((await model.list(FILE)).find(({ name }) => name === "unknown")?.placement?.kind, "unplaced");
});

test("a declaration whose syntax holder no declaration stands for keeps the holder the index gives it", async () => {
  const store = rootedGraph([fakeNode("A", "class", FILE, 1, 9), fakeNode("<Port$anon@2>", "class", FILE, 2, 5), fakeNode("send", "method", FILE, 3, 3)], [{ from: "A", to: "<Port$anon@2>", kind: "contains" }, { from: "<Port$anon@2>", to: "send", kind: "contains" }]);
  const model = createDeclarationModel({ store, declarationsIn: async () => [{ ...declared("send", 3), container: { line: 2, column: 30 } }] });
  assert.equal((await model.list(FILE)).find(({ name }) => name === "send")?.path, "A.<Port$anon@2>.send");
});

test("framework binding cannot overwrite proven lexical containment", async () => {
  const store = fakeCodeGraph([fakeNode("file", "file", FILE, 1, 10), fakeNode("A", "class", FILE, 1, 9), fakeNode("B", "class", FILE, 2, 9)], [
    { from: "file", to: "A", kind: "contains" }, { from: "file", to: "B", kind: "contains" },
  ]);
  const model = createDeclarationModel({ store, declarationsIn: async () => [declared("m", 3, 1)], bindingsIn: async () => [{ member: { line: 3, column: 2 }, holder: { path: FILE, symbol: "B", line: 2 }, evidence: { framework: "example", file: FILE, line: 1 } }] });
  const m = (await model.list(FILE)).find(({ name }) => name === "m")!;
  assert.equal(m.bindingEvidence?.length, 1);
  assert.notEqual(m.path, "B.m");
});
