import { isSeedable } from "../../domain/change/seeds.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type { SourceReading } from "../../domain/change/source-tokens.ts";
import type { SourceTokens } from "../../ports/source-tokens.port.ts";
import { fakeCodeGraph, fakeNode } from "../navigation/fake-code-graph.testing.ts";
import { rangeChanges, requestedRanges, selectRoots as selectModelRoots } from "./root-selection.ts";
import { missingTargets } from "./root-selection.ts";
import { createDeclarationModel } from "./declaration-model.ts";

test("target candidates include a proven syntax-only member", async () => {
  const file = "src/store.ts";
  const store = fakeCodeGraph([fakeNode("file", "file", file, 1, 8), fakeNode("D", "constant", file, 1, 8)], [{ from: "file", to: "D", kind: "contains" }]);
  const model = createDeclarationModel({ store, declarationsIn: async () => [{ name: "m", kind: "method", invoked: true, container: { line: 1, column: 0 }, span: { start: { line: 3, column: 2 }, end: { line: 5, column: 3 } } }] });
  assert.deepEqual(await missingTargets(model, [{ file, symbol: "absent" }], isSeedable), [{ file, symbol: "absent", candidates: ["D", "D.m"] }]);
  const selected = await selectModelRoots(model, [], [{ file, symbol: "D.m" }], new Map());
  assert.deepEqual(selected.missing, []);
  assert.deepEqual(selected.seeds, []);
  assert.deepEqual(selected.syntaxSeeds.map(({ symbol }) => symbol.path), ["D.m"]);
});

test("a requested declaration and a changed declaration join by identity after retained data is deserialized", async () => {
  const file = "src/store.ts";
  const store = fakeCodeGraph([fakeNode("D", "constant", file, 1, 8)], []);
  const model = createDeclarationModel({ store, declarationsIn: async () => [] });
  const retained = { ...model, list: async (file: string) => JSON.parse(JSON.stringify(await model.list(file))) };
  const selected = await selectModelRoots(retained, rangeChanges([{ file, start: 3, end: 3 }]), [{ file, symbol: "D" }], new Map());
  assert.deepEqual(selected.seeds.map(({ symbol, basis }) => [symbol.id, basis]), [["D", "requested"]]);
});
import type { RawUnknownEntry } from "./snapshot-files.ts";
import type { SnapshotFiles } from "./snapshot-files.ts";

const selectRoots = (store: ReturnType<typeof fakeCodeGraph>, changes: Parameters<typeof selectModelRoots>[1], requested: Parameters<typeof selectModelRoots>[2], components: Parameters<typeof selectModelRoots>[3], uncovered?: Parameters<typeof selectModelRoots>[4], isRoot?: Parameters<typeof selectModelRoots>[5], settled?: Parameters<typeof selectModelRoots>[6]) => selectModelRoots(createDeclarationModel({ store, declarationsIn: async () => [] }), changes, requested, components, uncovered, isRoot, settled);

const FILE = "src/A.java";
const TS_FILE = "src/a.ts";
const SOURCE = ["package a;", "", "", "class A {", "  void one() {}", "  // between members", "  /** doc */", "  void two() {}", "}", ""].join("\n");
const NODES = [fakeNode("A", "class", FILE, 4, 9), fakeNode("A.one", "method", FILE, 5, 5, "one"), fakeNode("A.two", "method", FILE, 8, 8, "two")];

function tokens(quiet: Readonly<Record<string, readonly number[]>>): SourceTokens {
  return {
    tokensOf: async (file): Promise<SourceReading> => {
      const lines = file.content.split("\n").length;
      const quietLines = new Set(quiet[file.path] ?? []);
      return { status: "read", language: file.path.endsWith(".ts") ? "typescript" : "java", tokens: Array.from({ length: lines }, (_, index) => index + 1).filter((line) => !quietLines.has(line)).map((line) => ({ start: line, end: line, text: `t${line}`, startOffset: 0, endOffset: 0 })), imports: [], importOrder: file.path.endsWith(".ts") ? "significant" : "insignificant" };
    },
  };
}

const snapshot: SnapshotFiles = { holds: (path) => path === FILE || path === TS_FILE, describe: (entries: readonly RawUnknownEntry[]) => entries.map((entry) => ({ ...entry, absent: false })) };

async function ranges(start: number, end: number, file = FILE, content = SOURCE, quiet: Readonly<Record<string, readonly number[]>> = { [FILE]: [6] }, nodes = NODES) {
  const store = fakeCodeGraph([fakeNode("file", "file", file, 1, 1), ...nodes], nodes.map(({ id }) => ({ from: "file", to: id, kind: "contains" })));
  return { store, read: await requestedRanges(rangeChanges([{ file, start, end }]), [{ path: file, content }], tokens(quiet), snapshot, createDeclarationModel({ store, declarationsIn: async () => [] })) };
}

test("a range over a token line inside a class selects it, and a range over trivia alone settles with the file's candidates", async () => {
  const control = await ranges(6, 7, FILE, SOURCE, { [FILE]: [6] });
  assert.deepEqual(control.read.settled, []);
  assert.deepEqual(control.read.changes[0]?.added, [{ start: 7, end: 7 }]);
  assert.deepEqual((await selectRoots(control.store, control.read.changes, [], new Map(), control.read.uncovered, undefined, control.read.settled)).seeds.map(({ symbol }) => symbol.name), ["A"]);

  const trivia = await ranges(6, 7, FILE, SOURCE, { [FILE]: [6, 7] });
  assert.deepEqual(trivia.read.settled, [{ file: FILE, start: 6, end: 7, candidates: ["A", "one", "two"] }]);
  assert.deepEqual(trivia.read.changes[0]?.added, []);
  const selection = await selectRoots(trivia.store, trivia.read.changes, [], new Map(), trivia.read.uncovered, undefined, trivia.read.settled);
  assert.deepEqual(selection.seeds, []);
  assert.deepEqual(selection.missing, []);
  assert.deepEqual(selection.settled, trivia.read.settled);
});

test("a member only a question may name answers for a range that is its own, never for the run the blank lines of a larger one leave of it", async () => {
  const content = ["class A {", "  int size;", "", "  int name;", "  void one() {}", "}"].join("\n");
  const nodes = [fakeNode("A", "class", FILE, 1, 6), fakeNode("A.size", "field", FILE, 2, 2, "size"), fakeNode("A.name", "field", FILE, 4, 4, "name"), fakeNode("A.one", "method", FILE, 5, 5, "one")];
  const seedsOf = async (start: number, end: number) => {
    const { store, read } = await ranges(start, end, FILE, content, { [FILE]: [3] }, nodes);
    const model = createDeclarationModel({ store, declarationsIn: async () => [] });
    return (await selectModelRoots(model, read.changes, [], new Map(), read.uncovered, undefined, read.settled, read.tokens, ({ kind }) => kind !== "file")).seeds.map(({ symbol }) => symbol.name);
  };
  assert.deepEqual([await seedsOf(2, 2), await seedsOf(2, 3)], [["size"], ["size"]]);
  assert.deepEqual([await seedsOf(2, 4), await seedsOf(1, 6)], [["A"], ["A", "one"]]);
});

test("a member answers beside the methods derived from its own words, by its line and by a name they share, and never for a method written elsewhere", async () => {
  const content = ["class A {", "  boolean isLive;", "  int size;", "  int size() { return size; }", "}"].join("\n");
  const nodes = [fakeNode("A", "class", FILE, 1, 5), fakeNode("A.live", "field", FILE, 2, 2, "isLive"), fakeNode("A.isLive", "method", FILE, 2, 2, "isLive"), fakeNode("A.setLive", "method", FILE, 2, 2, "setLive"), fakeNode("A.size", "field", FILE, 3, 3, "size"), fakeNode("A.size()", "method", FILE, 4, 4, "size")];
  const { store, read } = await ranges(2, 2, FILE, content, {}, nodes);
  const model = createDeclarationModel({ store, declarationsIn: async () => [] });
  const seedsOf = async (changes: Parameters<typeof selectModelRoots>[1], symbols: readonly string[]) =>
    (await selectModelRoots(model, changes, symbols.map((symbol) => ({ file: FILE, symbol })), new Map(), [], undefined, [], new Map(), ({ kind }) => kind !== "file")).seeds.map(({ symbol }) => symbol.id).sort();
  assert.deepEqual(await seedsOf(read.changes, []), ["A.isLive", "A.live", "A.setLive"]);
  assert.deepEqual(await seedsOf([], ["isLive"]), ["A.isLive", "A.live"]);
  assert.deepEqual(await seedsOf([], ["size"]), ["A.size()"]);
});

test("a range over trivia outside every declaration answers successfully", async () => {
  const { read, store } = await ranges(2, 3, FILE, SOURCE, { [FILE]: [2, 3, 6] });
  assert.deepEqual(read.settled, [{ file: FILE, start: 2, end: 3, candidates: ["A", "one", "two"] }]);
  assert.deepEqual(read.uncovered, []);
  const selection = await selectRoots(store, read.changes, [], new Map(), read.uncovered, undefined, read.settled);
  assert.deepEqual(selection.missing, []);
  assert.deepEqual(selection.seeds, []);
});

test("a range wholly past the end of its file stays uncovered", async () => {
  const { read } = await ranges(900, 901);
  assert.deepEqual(read.settled, []);
  assert.deepEqual(read.uncovered, [{ file: FILE, start: 900, end: 901, candidates: ["A", "one", "two"] }]);
});

test("a range over a Java doc comment selects the class, while the same over a TypeScript JSDoc settles", async () => {
  const doc = await ranges(7, 7);
  assert.deepEqual(doc.read.settled, []);
  assert.deepEqual(doc.read.changes[0]?.added, [{ start: 7, end: 7 }]);

  const tsSource = ["class A {", "  one() {}", "  /** doc */", "  two() {}", "}", ""].join("\n");
  const tsNodes = [fakeNode("A", "class", TS_FILE, 1, 5), fakeNode("A.one", "method", TS_FILE, 2, 2, "one"), fakeNode("A.two", "method", TS_FILE, 4, 4, "two")];
  const ts = await ranges(3, 3, TS_FILE, tsSource, { [TS_FILE]: [3] }, tsNodes);
  assert.deepEqual(ts.read.settled, [{ file: TS_FILE, start: 3, end: 3, candidates: ["A", "one", "two"] }]);
});

test("a range mixing a trivia line and a token line selects through the token line only", async () => {
  const { read } = await ranges(6, 8, FILE, SOURCE, { [FILE]: [6] });
  assert.deepEqual(read.settled, []);
  assert.deepEqual(read.changes[0]?.added, [{ start: 7, end: 8 }]);
});
