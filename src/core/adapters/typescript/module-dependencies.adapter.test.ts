import { test } from "node:test";
import ts from "typescript";
import { sourceTree } from "./source-tree.ts";
import assert from "node:assert/strict";
import { createModuleDependenciesReader } from "./module-dependencies.adapter.ts";
import { LOCAL_REQUIRE } from "./module-loader.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { DerivedFacts } from "../../ports/derived-facts.port.ts";
import { rememberingFacts } from "./remembering-facts.testing.ts";

const config: SourceFile = { path: "tsconfig.json", content: '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["src/lib/*"]}}}' };
const manifest: SourceFile = { path: "package.json", content: '{"dependencies":{"pkg":"1"}}' };
const barrel: SourceFile = { path: "src/lib/index.ts", content: "export { item } from './item';" };
const item: SourceFile = { path: "src/lib/item.ts", content: "export const item = 1;" };

test("extracts ordered static evidence and resolves aliases, external packages and unknown modules", async () => {
  const source: SourceFile = { path: "src/use.ts", content: [
    "import '@lib/index';",
    "import type { Item } from '@lib/index';",
    "export { item as renamed } from '@lib/index';",
    "export * as items from '@lib/index';",
    "import data = require('pkg/sub');",
    "export * from 'missing';",
    "export { Item as renamed };",
  ].join("\n") };
  const reader = createModuleDependenciesReader();
  const result = await reader.extract([source, item, manifest, barrel, config]);
  assert.deepEqual(result.files.map(({ file }) => file), ["src/lib/index.ts", "src/lib/item.ts", "src/use.ts"]);
  assert.deepEqual(result.files.find(({ file }) => file === source.path), { file: source.path, statements: source.content.split("\n"), moduleOnly: true });
  assert.deepEqual(result.dependencies.filter(({ file }) => file === source.path).map(({ line, endLine, specifier, kind, typeOnly, target }) => ({ line, endLine, specifier, kind, typeOnly, target })), [
    { line: 1, endLine: 1, specifier: "@lib/index", kind: "import", typeOnly: false, target: { kind: "repository", file: "src/lib/index.ts" } },
    { line: 2, endLine: 2, specifier: "@lib/index", kind: "import", typeOnly: true, target: { kind: "repository", file: "src/lib/index.ts" } },
    { line: 3, endLine: 3, specifier: "@lib/index", kind: "reexport", typeOnly: false, target: { kind: "repository", file: "src/lib/index.ts" } },
    { line: 4, endLine: 4, specifier: "@lib/index", kind: "reexport", typeOnly: false, target: { kind: "repository", file: "src/lib/index.ts" } },
    { line: 5, endLine: 5, specifier: "pkg/sub", kind: "import", typeOnly: false, target: { kind: "external", module: "pkg" } },
    { line: 6, endLine: 6, specifier: "missing", kind: "reexport", typeOnly: false, target: { kind: "unresolved", reason: "missing matches no `paths` or `baseUrl` entry of tsconfig.json" } },
  ]);
  assert.deepEqual(result.unread, []);
  assert.deepEqual(await reader.extract([config, barrel, manifest, item, source]), result);
});

test("an unbound local export cannot certify a declaration-free module", async () => {
  const result = await createModuleDependenciesReader().extract([{ path: "src/index.ts", content: "export { Missing };" }]);
  assert.equal(result.files[0]?.moduleOnly, false);
  assert.deepEqual(result.unread, [{ file: "src/index.ts", reason: "no-extractor" }]);
});

test("test consumers are read when supplied by the snapshot", async () => {
  const result = await createModuleDependenciesReader().extract([item, { path: "src/use.spec.ts", content: "import { item } from './lib/item';" }]);
  assert.equal(result.dependencies.find(({ file }) => file === "src/use.spec.ts")?.target.kind, "repository");
});

test("export visibility belongs to the module surface but declaration bodies do not", async () => {
  const reader = createModuleDependenciesReader();
  const read = async (content: string) => (await reader.extract([{ path: "src/service.ts", content }])).files[0]!;
  const before = await read("export function send() { return 1; }");
  const bodyOnly = await read("export function send() { return 2; }");
  const hidden = await read("function send() { return 2; }");
  assert.deepEqual(before.statements, bodyOnly.statements);
  assert.notDeepEqual(before.statements, hidden.statements);
  assert.equal(before.moduleOnly, false);
});

test("export assignments preserve binding changes without treating function bodies as module headers", async () => {
  const reader = createModuleDependenciesReader();
  const surface = async (content: string) => (await reader.extract([{ path: "src/default.ts", content }])).files[0]!.statements;
  assert.deepEqual(await surface("export default () => 1;"), await surface("export default () => 2;"));
  assert.notDeepEqual(await surface("export default first;"), await surface("export default second;"));
  assert.notDeepEqual(await surface("export = first;"), await surface("export default first;"));
});

test("local export changes are observable while executable and dynamic statements are not module-only", async () => {
  const reader = createModuleDependenciesReader();
  const result = await reader.extract([
    { path: "empty.ts", content: ";" },
    { path: "barrel.ts", content: "export { first };\nexport { second as other };" },
    { path: "body.ts", content: "export function run() {}\nimport('./lazy');\nexport default run;" },
    { path: "ignored.js", content: "import './missing';" },
    { path: "__tests__/fixture.json", content: "this is not typescript" },
  ]);
  assert.deepEqual(result.files, [
    { file: "barrel.ts", statements: ["export { first };", "export { second as other };"], moduleOnly: false },
    { file: "body.ts", statements: [JSON.stringify({ declaration: "FunctionDeclaration", names: ["run"], default: false }), JSON.stringify({ assignment: "default", binding: "run" }), JSON.stringify({ reference: "dynamic-import", specifier: "./lazy" })], moduleOnly: false },
    { file: "empty.ts", statements: [], moduleOnly: true },
  ]);
  assert.equal(result.dependencies.length, 1);
  assert.equal(result.dependencies[0]?.specifier, "./lazy");
  assert.equal(result.dependencies[0]?.target.kind, "unresolved");
  assert.equal(result.unread.some(({ file }) => file === "__tests__/fixture.json"), false);
});

test("nested literal loads and type queries retain distinct dependency evidence without body-only origins", async () => {
  const reader = createModuleDependenciesReader();
  const source = { path: "src/use.ts", content: "export const load = () => import('./lib/item'); type Item = typeof import('./lib/item');" };
  const result = await reader.extract([source, item]);
  assert.deepEqual(result.dependencies.map(({ specifier, target, form, typeOnly, offset }) => ({ specifier, target, form, typeOnly, offset })), [
    { specifier: "./lib/item", target: { kind: "repository", file: item.path }, form: "dynamic-import", typeOnly: false, offset: source.content.indexOf("import(") },
    { specifier: "./lib/item", target: { kind: "repository", file: item.path }, form: "type-query", typeOnly: true, offset: source.content.lastIndexOf("import(") - "typeof ".length },
  ]);
  assert.deepEqual(result.untraversed, []);
  const changedBody = await reader.extract([{ ...source, content: source.content.replace("() => import", "() => 1 || import") }, item]);
  assert.deepEqual(result.files.find(({ file }) => file === source.path)?.statements, changedBody.files.find(({ file }) => file === source.path)?.statements);
});

test("literal and computed references on the same line retain exact unsupported reference coverage", async () => {
  const content = "import('./lib/item'); import(name); function run() { require('pkg'); }";
  const result = await createModuleDependenciesReader().extract([{ path: "src/use.ts", content }, item, manifest]);
  assert.equal(result.dependencies.length, 1);
  assert.deepEqual(result.untraversed, [
    { file: "src/use.ts", line: 1, offset: content.indexOf("import(name)"), form: "dynamic-import" },
    { file: "src/use.ts", line: 1, offset: content.indexOf("require('pkg')"), form: "require", endLine: 1, specifier: "pkg", target: { kind: "external", module: "pkg" } },
  ]);
});

test("only referenced present JSON targets are covered as resources without parsing their contents", async () => {
  const result = await createModuleDependenciesReader().extract([
    { path: "src/use.ts", content: "import data from './data.json'; import 'node:crypto'; import './missing.json';" },
    { path: "src/data.json", content: '{"value":1}' },
    { path: "src/unrelated.json", content: "unrelated" },
  ]);
  assert.deepEqual(result.dependencies.map(({ target }) => target.kind), ["repository", "external", "unresolved"]);
  assert.deepEqual(result.files.find(({ file }) => file === "src/data.json"), { file: "src/data.json", statements: ['{"value":1}'], moduleOnly: true, resource: true });
  assert.equal(result.files.some(({ file }) => file === "src/unrelated.json"), false);
});

test("malformed and unsupported static declarations are explicitly unread", async () => {
  const result = await createModuleDependenciesReader().extract([
    { path: "broken.ts", content: "export {" },
    { path: "internal.ts", content: "import Alias = Namespace.Member;" },
  ]);
  assert.deepEqual(result.unread, [{ file: "broken.ts", reason: "source-unreadable", reaches: [] }, { file: "internal.ts", reason: "no-extractor" }]);
  assert.equal(result.files.some(({ file }) => file === "broken.ts"), false);
  assert.equal(result.files.find(({ file }) => file === "internal.ts")?.moduleOnly, false);
});

test("a source whose module statements are not read reaches the repository files every run between two quotes resolves to, a run with an escape also by its value, whatever a template or a regular expression before it does to tokens", async () => {
  const broken: SourceFile = { path: "src/broken.ts", content: [
    "const label = `${\"x\"}`;",
    "const quote = /'/;",
    "export * from \"./a\";",
    "export { b } from \"./\\x62\";",
    "export * from 'pkg';",
    "export const load = () => import(\"./c\";",
  ].join("\n") };
  const result = await createModuleDependenciesReader().extract([broken, manifest, ...["a", "b", "c", "d"].map((name) => ({ path: `src/${name}.ts`, content: `export const ${name} = 1;` }))]);
  assert.deepEqual(result.unread, [{ file: "src/broken.ts", reason: "source-unreadable", reaches: ["src/a.ts", "src/b.ts", "src/c.ts"] }]);
});

test("each module statement lists the names it binds at the position the graph writes them", async () => {
  const lines = [
    "import { original as local, type Kind, plain } from './lib/item';",
    "import Widget, * as items from './lib/item';",
    "import type { Shape } from './lib/item';",
    "export { item as renamed } from './lib/item';",
    "export * from './lib/item';",
    "export * as space from './lib/item';",
    "import data = require('pkg/sub');",
    "import './lib/item';",
  ];
  const column = (line: number, name: string) => lines[line - 1]!.indexOf(name) + 1;
  const result = await createModuleDependenciesReader().extract([item, manifest, { path: "src/use.ts", content: lines.join("\n") }]);
  assert.deepEqual(result.dependencies.filter(({ file }) => file === "src/use.ts").map(({ line, form, bindings }) => ({ line, ...(form === undefined ? {} : { form }), bindings })), [
    { line: 1, bindings: [
      { local: "local", imported: "original", line: 1, column: column(1, "local"), typeOnly: false },
      { local: "Kind", imported: "Kind", line: 1, column: column(1, "Kind"), typeOnly: true },
      { local: "plain", imported: "plain", line: 1, column: column(1, "plain"), typeOnly: false },
    ] },
    { line: 2, bindings: [
      { local: "Widget", imported: "default", line: 2, column: column(2, "Widget"), typeOnly: false },
      { local: "items", imported: "*", line: 2, column: column(2, "items"), typeOnly: false },
    ] },
    { line: 3, bindings: [{ local: "Shape", imported: "Shape", line: 3, column: column(3, "Shape"), typeOnly: true }] },
    { line: 4, bindings: [{ local: "renamed", imported: "item", line: 4, column: column(4, "item"), typeOnly: false }] },
    { line: 5, bindings: [{ imported: "*", line: 5, column: 1, typeOnly: false }] },
    { line: 6, bindings: [{ local: "space", imported: "*", line: 6, column: column(6, "space"), typeOnly: false }] },
    { line: 7, form: "import-equals", bindings: [{ local: "data", imported: "*", line: 7, column: column(7, "data"), typeOnly: false }] },
    { line: 8, bindings: [] },
  ]);
});

test("a default import of a repository file names the declaration that file exports as default, when it is named", async () => {
  const read = async (target: string) => (await createModuleDependenciesReader().extract([
    { path: "src/widget.ts", content: target },
    { path: "src/use.ts", content: "import Widget from './widget';" },
  ])).dependencies[0]!.bindings[0]!.exportedAs;
  assert.equal(await read("export default class Panel {}"), "Panel");
  assert.equal(await read("const Panel = 1;\nexport default Panel;"), undefined);
});

test("a require of a relative string literal is a module dependency", async () => {
  const content = "const lib = require('./lib/item');";
  const result = await createModuleDependenciesReader().extract([item, { path: "src/use.ts", content }]);
  assert.deepEqual(result.untraversed, []);
  assert.deepEqual(result.dependencies, [
    { file: "src/use.ts", line: 1, endLine: 1, offset: 12, specifier: "./lib/item", kind: "import", typeOnly: false, form: "require", target: { kind: "repository", file: "src/lib/item.ts" }, bindings: [] },
  ]);
});

test("a triple-slash path and an augmentation of a module name the file they lead to, as type-only statements that bind nothing", async () => {
  const content = '/// <reference path="lib/item.ts" />\n/// <reference types="node" />\nimport "./other";\ndeclare module "./lib/item" { interface Item { extra: string } }';
  const ambient = 'declare module "./lib/item" { export const item: string }';
  const read = await createModuleDependenciesReader().extract([{ path: "src/lib/item.ts", content: "export interface Item {}" }, { path: "src/other.ts", content: "export {};" }, { path: "src/use.ts", content }, { path: "src/ambient.ts", content: ambient }]);

  assert.deepEqual(read.dependencies.filter(({ specifier }) => specifier !== "./other").map(({ file, line, specifier, kind, typeOnly, form, target, bindings }) => ({ file, line, specifier, kind, typeOnly, form, target, bindings })), [
    { file: "src/use.ts", line: 1, specifier: "./lib/item.ts", kind: "import", typeOnly: true, form: undefined, target: { kind: "repository", file: "src/lib/item.ts" }, bindings: [] },
    { file: "src/use.ts", line: 4, specifier: "./lib/item", kind: "import", typeOnly: true, form: undefined, target: { kind: "repository", file: "src/lib/item.ts" }, bindings: [] },
  ]);
});

test("a runtime or type reference takes the files that declare what it reads of the module by name, and none is stated when it hands the module on", async () => {
  const PAGE = "src/lazy/page.ts";
  const OTHER = "src/lazy/other.ts";
  const barrel = [
    { path: PAGE, content: "export class Page {}\nexport interface Data { id: number }\nexport default class {}" },
    { path: OTHER, content: "export const other = 1;" },
    { path: "src/lazy/index.ts", content: 'export { Page as Renamed, default } from "./page";\nexport * from "./page";\nexport * from "./other";' },
  ];
  const takesOf = async (content: string) => (await createModuleDependenciesReader().extract([...barrel, { path: "src/use.ts", content }])).dependencies.find(({ file }) => file === "src/use.ts")?.takes;
  const load = 'import("./lazy")';

  for (const [content, takes] of [
    [`${load}.then((m) => m.Page);`, [PAGE]],
    [`${load}.catch(() => null).then(({ Renamed, other: o }) => [Renamed, o]);`, [OTHER, PAGE]],
    [`async function f() { return (await ${load})["default"]; }`, [PAGE]],
    [`async function f() { const { Page } = await ${load}; }`, [PAGE]],
    [`async function f() { const lazy = (await ${load})!; const { other } = lazy; { const lazy = { Page: 1 }; lazy.Page; } }`, [OTHER]],
    [`let data: ${load}.Data;`, [PAGE]],
    [`${load};`, []],
    [`${load}.then(() => done());`, []],
    [`const page = () => ${load};`, undefined],
    [`${load}.then(render);`, undefined],
    [`${load}.then((m) => render(m));`, undefined],
    [`${load}.then(({ Page, ...rest }) => rest);`, undefined],
    [`async function f(key: string) { return (await ${load})[key]; }`, undefined],
    [`${load}.then((m) => m.missing);`, undefined],
    [`let lazy: typeof ${load};`, undefined],
  ] as const) assert.deepEqual(await takesOf(content), takes, content);
});

test("a require an ambient declaration states, or one Node creates over the file itself, is the module loader", async () => {
  const item = { path: "src/lib/item.ts", content: "export const item = 1;" };
  const read = await createModuleDependenciesReader().extract([
    item,
    { path: "src/test.ts", content: "declare const require: any;\nexport const tests = require.context('./', true);" },
    { path: "src/ambient.ts", content: "declare var require: any;\nexport const lib = require('./lib/item');" },
    { path: "src/created.ts", content: "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nexport const lib = require('./lib/item');" },
    { path: "src/plain.ts", content: "export const lib = require('./lib/item');" },
  ]);

  assert.deepEqual(read.dependencies.filter(({ form }) => form === "require").map(({ file, target }) => ({ file, target })), ["src/ambient.ts", "src/created.ts", "src/plain.ts"].map((file) => ({ file, target: { kind: "repository", file: item.path } })));
  assert.deepEqual(read.untraversed, []);
});

test("a require of another source is followed unless a source replaces the loader of the repository", async () => {
  const followed = async (content: string) => {
    const read = await createModuleDependenciesReader().extract([{ path: "src/lib/item.ts", content: "export const item = 1;" }, { path: "src/use.ts", content: "require('./lib/item');" }, { path: "src/other.ts", content }]);
    return read.dependencies.some(({ file, form }) => file === "src/use.ts" && form === "require");
  };

  for (const content of ["Object.assign(globalThis, { require: load });", "Object.defineProperty(globalThis, 'require', { value: load });", "require = load;", "function require(name) { return name; }"]) assert.equal(await followed(content), false, content);
  for (const content of ["declare var require: any;", "export interface Host { require: unknown }", "export function run(require: unknown) {}", "export function run() { const require = load; }"]) assert.equal(await followed(content), true, content);
});

test("a literal reference module traversal does not follow states the one file it may name, save where the file creates its loader over another place", async () => {
  const item = { path: "src/lib/item.ts", content: "export const item = 1;" };
  const own = "export function run(require: (name: string) => unknown) { return [require('./lib/item'), require('./gone')]; }";
  const elsewhere = "const require = createRequire(root);\nexport const lib = require('./lib/item');";
  const read = await createModuleDependenciesReader().extract([item, { path: "src/own.ts", content: own }, { path: "src/elsewhere.ts", content: elsewhere }], { listing: [item.path, "src/own.ts", "src/elsewhere.ts"] });

  assert.deepEqual((read.untraversed ?? []).map(({ file, specifier, stem, namesNoFile }) => ({ file, specifier, stem, namesNoFile })), [
    { file: "src/elsewhere.ts", specifier: "./lib/item", stem: undefined, namesNoFile: undefined },
    { file: "src/own.ts", specifier: "./lib/item", stem: "src/lib/item.ts", namesNoFile: undefined },
    { file: "src/own.ts", specifier: "./gone", stem: "src/gone", namesNoFile: true },
  ]);
});

test("a require the file binds, a computed require, or one the snapshot writes the loader from stays outside module traversal", async () => {
  const own = ["function require(name: string) { return name; }", "require('./lib/item');"].join("\n");
  const bound = await createModuleDependenciesReader().extract([item, { path: "src/use.ts", content: own }]);
  assert.deepEqual(bound.dependencies, []);
  assert.deepEqual(bound.untraversed, [{ file: "src/use.ts", line: 2, offset: own.indexOf("require('./lib/item')"), form: "require", endLine: 2, specifier: "./lib/item", target: { kind: "unresolved", reason: LOCAL_REQUIRE }, stem: "src/lib/item.ts" }]);

  const written = await createModuleDependenciesReader().extract([item, { path: "src/use.ts", content: "const lib = require('./lib/item');" }, { path: "src/global.ts", content: "globalThis.require = load;" }]);
  assert.deepEqual(written.dependencies.filter(({ file }) => file === "src/use.ts"), []);
  assert.deepEqual((written.untraversed ?? []).filter(({ file }) => file === "src/use.ts"), [{ file: "src/use.ts", line: 1, offset: 12, form: "require", endLine: 1, specifier: "./lib/item", target: { kind: "repository", file: "src/lib/item.ts" } }]);

  const computed = await createModuleDependenciesReader().extract([{ path: "src/use.ts", content: "require(name);" }]);
  assert.deepEqual(computed.untraversed, [{ file: "src/use.ts", line: 1, offset: 0, form: "require" }]);
});

test("a selection reads the statements of the selected files only, while every source still resolves them", async () => {
  const unselected: SourceFile = { path: "src/other.ts", content: "import { item } from './lib/item';" };
  const result = await createModuleDependenciesReader().extract([{ path: "src/use.ts", content: "import { item } from './lib/item';" }, item, unselected], { files: ["src/use.ts"] });
  assert.deepEqual(result.files.map(({ file }) => file), ["src/use.ts"]);
  assert.deepEqual(result.dependencies.map(({ file, target }) => ({ file, target })), [{ file: "src/use.ts", target: { kind: "repository", file: item.path } }]);
});

test("sources and default-export targets are read through the shared tree source, not parsed again", async () => {
  const user: SourceFile = { path: "src/user.ts", content: "import widget from './widget';\nexport const x = widget;" };
  const widget: SourceFile = { path: "src/widget.ts", content: "export default class Widget {}" };
  const shared = ts.createSourceFile("other.ts", "export default class Shared {}", ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  Object.assign(sourceTree(widget, ts.ScriptTarget.Latest, ts.ScriptKind.TS), { statements: shared.statements });
  const result = await createModuleDependenciesReader().extract([user, widget]);
  assert.equal(result.dependencies[0]!.bindings[0]!.exportedAs, "Shared");
});

const USER: SourceFile = { path: "src/user.ts", content: "import { item } from './lib/item';\nimport later from './later';\nexport const used = item;\n" };
const SNAPSHOT = [config, manifest, barrel, item, USER];

/** What a read of the snapshot answers with facts kept between reads, and without any. */
async function readWith(facts: DerivedFacts | undefined, sources: readonly SourceFile[], listing?: readonly string[]): Promise<{ kept: string; cold: string }> {
  const reader = createModuleDependenciesReader();
  const options = { ...(listing === undefined ? {} : { listing }) };
  const kept = await reader.extract(sources, { ...options, ...(facts === undefined ? {} : { facts }) });
  return { kept: JSON.stringify(kept), cold: JSON.stringify(await reader.extract(sources, options)) };
}

test("an edit to a file derives that file's statements again, keeps every other file's and every resolution, and answers what a cold read answers", async () => {
  const facts = rememberingFacts();
  await readWith(facts, SNAPSHOT);
  assert.ok(facts.derived.includes("ts-module-resolutions"));
  facts.derived.length = 0;

  const edited = SNAPSHOT.map((source) => (source.path === item.path ? { ...source, content: `${source.content}\nexport const more = 2;` } : source));
  const { kept, cold } = await readWith(facts, edited);

  assert.equal(kept, cold);
  assert.deepEqual(facts.derived, [`ts-module-statements ${item.path}`]);
});

test("a path that appears in the snapshot resolves the specifier that named it, though no file that imports it changed", async () => {
  const facts = rememberingFacts();
  const before = await readWith(facts, SNAPSHOT);
  const later: SourceFile = { path: "src/later.ts", content: "export default class Later {}" };

  const after = await readWith(facts, [...SNAPSHOT, later]);

  assert.equal(after.kept, after.cold);
  assert.notEqual(after.kept, before.kept);
  const [, resolved] = JSON.parse(after.kept).dependencies.filter(({ file }: { file: string }) => file === USER.path);
  assert.deepEqual(resolved.target, { kind: "repository", file: later.path });
  assert.equal(resolved.bindings[0].exportedAs, "Later");
});

test("a JSON file that a specifier resolves through changes its resolution though no TypeScript file changed", async () => {
  const facts = rememberingFacts();
  const source: SourceFile = { path: "src/use.ts", content: "import { item } from '@lib/index';" };
  const sources = [config, manifest, barrel, item, source];
  const before = await readWith(facts, sources);
  const moved = { ...config, content: '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["src/other/*"]}}}' };

  const after = await readWith(facts, sources.map((each) => (each === config ? moved : each)));

  assert.equal(after.kept, after.cold);
  assert.notEqual(after.kept, before.kept);
});

test("a path the snapshot lists but does not hold decides whether a specifier names no file", async () => {
  const facts = rememberingFacts();
  const sources = [config, manifest, USER, item];
  const without = await readWith(facts, sources, sources.map(({ path }) => path));

  const listed = await readWith(facts, sources, [...sources.map(({ path }) => path), "src/later.ts"]);

  assert.equal(listed.kept, listed.cold);
  const named = (read: { kept: string }) => JSON.parse(read.kept).dependencies.find(({ specifier }: { specifier: string }) => specifier === "./later").namesNoFile;
  assert.equal(named(without), true);
  assert.equal(named(listed), undefined);
});

test("the declaration a target exports as default is read again when the target changes, not the importer", async () => {
  const facts = rememberingFacts();
  const target: SourceFile = { path: "src/later.ts", content: "export default class Later {}" };
  const sources = [...SNAPSHOT, target];
  await readWith(facts, sources);
  facts.derived.length = 0;

  const { kept, cold } = await readWith(facts, sources.map((source) => (source === target ? { ...source, content: "export default class Renamed {}" } : source)));

  assert.equal(kept, cold);
  assert.ok(JSON.parse(kept).dependencies.some(({ bindings }: { bindings: { exportedAs?: string }[] }) => bindings.some(({ exportedAs }) => exportedAs === "Renamed")));
  assert.deepEqual(facts.derived.toSorted(), [`ts-default-declaration ${target.path}`, `ts-module-statements ${target.path}`]);
});


test("a loader write in another source invalidates cached relative require syntax", async () => {
  const facts = rememberingFacts();
  const sources = [item, { path: "src/use.ts", content: "require('./lib/item');" }];
  const written = [...sources, { path: "src/global.ts", content: "globalThis.require = load;" }];
  for (const snapshot of [sources, written, sources]) {
    const { kept, cold } = await readWith(facts, snapshot);
    assert.equal(kept, cold);
  }
});
