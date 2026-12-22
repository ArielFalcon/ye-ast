import { test } from "node:test";
import assert from "node:assert/strict";
import { readImporters } from "./importers.ts";
import { relation, type Relation, type RelationKind } from "../../domain/relations/relation.ts";
import type { Finding } from "../../domain/shared/fact.ts";
import { fakeCodeGraph, fakeNode, type FakeEdge } from "../navigation/fake-code-graph.testing.ts";

test("module forms report dynamic and type consumers separately from static imports", async () => {
  const store = fakeCodeGraph([fakeNode("t", "file", "src/target.ts", 1, 1)], [], []);
  const edge = { line: 1, endLine: 1, specifier: "./target", kind: "import" as const, typeOnly: false, target: { kind: "repository" as const, file: "src/target.ts" }, bindings: [] };
  const result = await readImporters(store, ["src/target.ts"], [], { modules: { files: [], unread: [], dependencies: [
    { ...edge, file: "src/static.ts" },
    { ...edge, file: "src/dynamic.ts", form: "dynamic-import" },
    { ...edge, file: "src/type.ts", form: "type-query" },
  ] } });
  assert.deepEqual(result.files[0]?.importers, ["src/static.ts"]);
  assert.deepEqual(result.files[0]?.dynamicImporters, ["src/dynamic.ts"]);
  assert.deepEqual(result.files[0]?.typeImporters, ["src/type.ts"]);
  assert.deepEqual(result.files[0]?.users, ["src/dynamic.ts", "src/static.ts", "src/type.ts"]);
});

test("an indexed JSON file is not claimed unless the module reader certifies it as a resource", async () => {
  const store = fakeCodeGraph([fakeNode("j", "file", "src/data.json", 1, 1)], [], []);
  const result = await readImporters(store, ["src/data.json"], [], { modules: { files: [], unread: [], dependencies: [] } });
  assert.deepEqual(result.files, []);
  assert.deepEqual(result.unheld, ["src/data.json"]);
});

test("a call the base binds into the file makes its file a user, and one it only attributes to the file a namer", async () => {
  const store = fakeCodeGraph([fakeNode("load", "function", "src/target.ts", 1, 3), fakeNode("bound", "function", "src/bound.ts", 1, 3), fakeNode("guess", "function", "src/guess.ts", 1, 3)], [], []);
  const [bound, guess, load] = store.symbolsInFiles(["src/bound.ts", "src/guess.ts", "src/target.ts"]);
  const reference = (body: typeof guess) => ({ from: body!.id, name: "load", kind: "calls", file: body!.file, line: 2, column: 2, candidates: [] });
  const into = async () => ({
    edges: [{ edge: { source: bound!.id, target: load!.id, kind: "calls", line: 2, column: 2, confidence: null }, source: bound!, target: load! }],
    attributed: [{ node: load!, call: { body: guess!, reference: reference(guess) } }],
  });

  const result = await readImporters(store, ["src/target.ts"], [], { into: into as never });

  assert.deepEqual(result.files.map(({ users, unresolvedNamers, places }) => ({ users, unresolvedNamers, places })), [{ users: ["src/bound.ts"], unresolvedNamers: ["src/guess.ts"], places: [{ file: "src/bound.ts", line: 2 }, { file: "src/guess.ts", line: 2 }] }]);
});

test("every relationship keeps the line it was read at", async () => {
  const store = fakeCodeGraph([fakeNode("target", "function", "src/target.ts", 1), fakeNode("caller", "function", "src/caller.ts", 1), fakeNode("missing", "function", "src/missing.ts", 1)], [
    { from: "caller", to: "target", kind: "calls", line: 12 }, { from: "caller", to: "target", kind: "calls", line: 12 },
    { from: "missing", to: "target", kind: "calls" }, { from: "missing", to: "target", kind: "calls", line: 0 },
  ]);
  const references = [{ file: "src/caller.ts", name: "target", kind: "calls", line: 11 }, { file: "src/missing.ts", name: "target", kind: "calls", line: null as unknown as number }];
  const modules = { files: [], unread: [], dependencies: [{ file: "src/caller.ts", line: 8, endLine: 8, specifier: "./target", kind: "import" as const, typeOnly: false, target: { kind: "repository" as const, file: "src/target.ts" }, bindings: [] }] };
  const result = await readImporters(store, ["src/target.ts"], references, { modules });
  assert.deepEqual(result.files[0]?.places, [{ file: "src/caller.ts", line: 8 }, { file: "src/caller.ts", line: 11 }, { file: "src/caller.ts", line: 12 }]);
  assert.deepEqual(result.files[0]?.unresolvedNamers, ["src/caller.ts", "src/missing.ts"]);
  const empty = await readImporters(store, ["src/target.ts"], references.slice(1));
  const withoutLines = fakeCodeGraph([fakeNode("target", "file", "src/target.ts", 1), fakeNode("missing", "function", "src/missing.ts", 1)], [{ from: "missing", to: "target", kind: "calls" }]);
  assert.equal((await readImporters(withoutLines, ["src/target.ts"], references.slice(1))).files[0]?.places, undefined);
  assert.ok(empty.files[0]?.users.includes("src/missing.ts"));
});

const PANEL = "src/panel.component.ts";
const heuristic = (from: string, to: string, kind: string, synthesizedBy: string): FakeEdge => ({ from, to, kind, line: 3, provenance: "heuristic", synthesizedBy });
const related = (kind: RelationKind, from: string, at: { path: string; line: number }): Finding<Relation> => ({ status: "complete", value: relation(kind, { path: from, symbol: "Source", line: 1 }, { path: PANEL, symbol: "Panel", line: 2 }), evidence: [at] });

test("a bridge, a template guess or a navigation the edge policy does not follow makes no user, and another guess of the index makes a namer", async () => {
  const store = fakeCodeGraph(
    [fakeNode("Panel", "class", PANEL, 2, 9), fakeNode("open", "method", PANEL, 4), fakeNode("route", "route", PANEL, 1), fakeNode("Contract", "method", "src/contract.ts", 3), fakeNode("Page", "class", "src/page.ts", 1, 9), fakeNode("Menu", "class", "src/menu.ts", 1, 9), fakeNode("request", "method", "src/request.spec.ts", 3)],
    [heuristic("Contract", "open", "calls", "interface-impl"), heuristic("Page", "Panel", "calls", "angular-template"), { from: "Menu", to: "route", kind: "navigates", line: 2 }, heuristic("request", "route", "calls", "test-request")],
  );

  const [read] = (await readImporters(store, [PANEL], [])).files;

  assert.deepEqual({ users: read?.users, unresolvedNamers: read?.unresolvedNamers, places: read?.places }, { users: [], unresolvedNamers: ["src/request.spec.ts"], places: [{ file: "src/request.spec.ts", line: 3 }] });
});

test("an injection or a template use read from the sources makes a user at its place, and advice that selects a method makes none", async () => {
  const store = fakeCodeGraph([fakeNode("Panel", "class", PANEL, 2, 9)], []);
  const relations = [related("uses-component", "src/page.ts", { path: "src/page.html", line: 7 }), related("injects", "src/menu.ts", { path: "src/menu.ts", line: 5 }), related("advised-by", "src/order.ts", { path: PANEL, line: 3 }), related("injects", PANEL, { path: PANEL, line: 4 })];

  const [read] = (await readImporters(store, [PANEL], [], { relations: { relations } })).files;

  assert.deepEqual({ users: read?.users, places: read?.places }, { users: ["src/menu.ts", "src/page.ts"], places: [{ file: "src/menu.ts", line: 5 }, { file: "src/page.html", line: 7 }] });
});

test("the template guess of a component whose template uses the sources leave unread stays a namer", async () => {
  const store = fakeCodeGraph([fakeNode("Panel", "class", PANEL, 2, 9), fakeNode("Page", "class", "src/page.ts", 1, 9)], [heuristic("Page", "Panel", "calls", "angular-template")]);
  const unread: Finding<Relation> = { status: "unknown", reason: "unresolved", evidence: [{ path: "src/page.ts", line: 1 }] };

  const [read] = (await readImporters(store, [PANEL], [], { relations: { relations: [unread] } })).files;

  assert.deepEqual({ users: read?.users, unresolvedNamers: read?.unresolvedNamers }, { users: [], unresolvedNamers: ["src/page.ts"] });
});

test("a type name the sources leave between declarations makes a namer of the files that declare one of them, and a user stays one", async () => {
  const store = fakeCodeGraph([fakeNode("Panel", "class", PANEL, 2, 9)], []);
  const use = (file: string, candidates: string[]) => ({ kind: "references", file, line: 6, column: 1, name: "Panel", candidates });
  const unresolved = [use("src/open.ts", ["src/other.ts.Panel", `${PANEL}.Panel`]), use("src/elsewhere.ts", ["src/other.ts.Panel"]), use("src/outside.ts", []), use("src/menu.ts", [`${PANEL}.Panel`])];

  const [read] = (await readImporters(store, [PANEL], [], { relations: { relations: [related("references", "src/menu.ts", { path: "src/menu.ts", line: 5 })], unresolved } })).files;

  assert.deepEqual({ users: read?.users, unresolvedNamers: read?.unresolvedNamers, places: read?.places }, { users: ["src/menu.ts"], unresolvedNamers: ["src/open.ts"], places: [{ file: "src/menu.ts", line: 5 }, { file: "src/menu.ts", line: 6 }, { file: "src/open.ts", line: 6 }] });
});

test("a literal reference no proof says loads a module makes a namer of the file it leads to, never an importer", async () => {
  const store = fakeCodeGraph([fakeNode("t", "file", "src/target.ts", 1, 1)], []);
  const untraversed = [{ file: "src/loose.ts", line: 4, offset: 0, form: "require" as const, specifier: "./target", target: { kind: "repository" as const, file: "src/target.ts" } }, { file: "src/computed.ts", line: 5, offset: 0, form: "require" as const }];

  const [read] = (await readImporters(store, ["src/target.ts"], [], { modules: { files: [], unread: [], dependencies: [], untraversed } })).files;

  assert.deepEqual({ users: read?.users, unresolvedNamers: read?.unresolvedNamers, places: read?.places }, { users: [], unresolvedNamers: ["src/loose.ts"], places: [{ file: "src/loose.ts", line: 4 }] });
});
