import { test } from "node:test";
import assert from "node:assert/strict";
import type { DeclaredTrees } from "../../ports/declared-tree.port.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { TypedRuns } from "../../ports/type-bindings.port.ts";
import { createTypeBindings } from "./type-bindings.adapter.ts";

const KIT = `export interface Reader { get(key: string): string; close(): void }
export interface Cell<T> { (): T; readonly brand: unique symbol }
export declare function cell<T>(value: T): Cell<T>;
export declare function reader(): Reader;
export type Callback = () => void;
export declare function assemble<T>(parts: T): T & Reader;
export type Tree<T> = { [K in keyof T]: () => T[K] };
export declare function tree<T>(model: T): Tree<T>;
`;
const PACKAGE: Readonly<Record<string, string>> = { "kit/package.json": JSON.stringify({ name: "kit", version: "1.0.0", types: "index.d.ts" }), "kit/index.d.ts": KIT };
const TREES: DeclaredTrees = { open: () => ({ identity: () => undefined, entry: (path) => (PACKAGE[path] !== undefined ? { kind: "file", path, content: PACKAGE[path] } : ["", "kit"].includes(path) ? { kind: "directory", path, names: path === "" ? ["kit"] : ["index.d.ts", "package.json"] } : { kind: "absent" }) }) };
const config = (options: object = {}) => JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", lib: ["es2022"], module: "ESNext", moduleResolution: "bundler", types: [], ...options }, include: ["."] });

/** What each call of `name` in `src/use.ts` may run: the declarations as `file:line`, and the library code. */
async function runsOf(name: string, use: string, files: Readonly<Record<string, string>> = {}): Promise<(readonly [readonly string[], TypedRuns["outside"]] | undefined)[]> {
  const sources: SourceFile[] = Object.entries({ "src/tsconfig.json": config(), "src/use.ts": use, ...files }).map(([path, content]) => ({ path, content }));
  const answer = await createTypeBindings({ trees: TREES, digest: { of: (text) => text } }).of(sources, [{ kind: "node-modules", at: "", path: "/host/node_modules" }]);
  assert.equal(answer.status, "bound");
  return answer.status !== "bound" ? [] : answer.bindings.filter((binding) => binding.file === "src/use.ts" && binding.name === name).map(({ target: { runs } }) => (runs === undefined ? undefined : [runs.declarations.map(({ file, line }) => `${file}:${line}`), runs.outside]));
}

const GET = "import type { Reader } from 'kit';\nexport function use(reader: Reader) { return reader.get('a'); }\n";
const LIBRARY = { module: "kit" };

test("a member call on a library type runs the library's code unless a value of the repository has every member the type requires", async () => {
  const cases: Record<string, { files: Record<string, string>; declarations: string[] }> = {
    "a class of the member's name alone": { files: { "src/store.ts": "export class Store { get(key: string) { return key; } }\n" }, declarations: [] },
    "a class of the type's shape that names no type": { files: { "src/store.ts": "export class Store {\n  get(key: string) { return key; }\n  close() {}\n}\n" }, declarations: ["src/store.ts:2"] },
    "a class that inherits the rest": { files: { "src/store.ts": "class Base { close() {} }\nexport class Store extends Base {\n  get(key: string) { return key; }\n}\n" }, declarations: ["src/store.ts:3"] },
    "a class whose superclass is unread": { files: { "src/store.ts": "import { Base } from 'missing';\nexport class Store extends Base {\n  get(key: string) { return key; }\n}\n" }, declarations: ["src/store.ts:3"] },
    "a literal, and one another literal spreads": { files: { "src/store.ts": "const part = {\n  'get': (key: string) => key };\nexport const whole = { ...part, close() {} };\n" }, declarations: ["src/store.ts:2"] },
    "a member written on a value of the type": { files: { "src/store.ts": "import { reader } from 'kit';\nconst held = reader();\nheld.get = (key) => key;\n" }, declarations: ["src/store.ts:3"] },
    "a member written by its quoted name": { files: { "src/store.ts": "import { reader } from 'kit';\nconst held = reader();\nheld['get'] = (key) => key;\n" }, declarations: ["src/store.ts:3"] },
    "a class a provider supplies unchecked": { files: { "src/store.ts": "export class Store {\n  get(key: string) { return key; }\n}\nexport const providers = [{ provide: 'reader', useClass: Store }];\n" }, declarations: ["src/store.ts:2"] },
    "a literal merged into another object": { files: { "src/store.ts": "export const merged = Object.assign({}, {\n  get: () => 'x' });\n" }, declarations: ["src/store.ts:2"] },
    "a class of another project": { files: { "app/tsconfig.json": config({ noImplicitOverride: true }), "app/store.ts": "export class Store {\n  get(key: string) { return key; }\n  close() {}\n}\n" }, declarations: ["app/store.ts:2"] },
    "a class of a file no project owns": { files: { "loose/store.ts": "export class Store {\n  get(key: string) { return key; }\n}\n" }, declarations: ["loose/store.ts:2"] },
  };
  for (const [shape, { files, declarations }] of Object.entries(cases)) assert.deepEqual(await runsOf("get", GET, files), [[declarations, LIBRARY]], shape);
});

test("a member call on a repository type names each body its type can bring, never a member without one", async () => {
  const use = "export interface Port { load(): void }\nexport class One implements Port {\n  load() {}\n}\nexport abstract class Half {\n  abstract load(): void;\n}\nexport function run(port: Port, one: One) {\n  port.load();\n  one.load();\n}\n";
  assert.deepEqual(await runsOf("load", use), [[["src/use.ts:3"], undefined], [["src/use.ts:3"], undefined]]);
  assert.deepEqual(await runsOf("load", use, { "src/two.ts": "export class Two {\n  load() {}\n}\n" }), [[["src/two.ts:2", "src/use.ts:3"], undefined], [["src/two.ts:2", "src/use.ts:3"], undefined]]);
});

test("a library value that requires more than a function has runs library code when it is called, and a plain function type proves nothing", async () => {
  const use = "import { cell, type Callback } from 'kit';\nexport class Panel {\n  count = cell(1);\n  done: Callback = () => {};\n  run() { this.count(); this.done(); }\n}\n";
  assert.deepEqual(await runsOf("count", use), [[[], LIBRARY]]);
  assert.deepEqual(await runsOf("done", use), [[["src/use.ts:4"], undefined]]);
});

test("a receiver no type bounds and a member that runs its receiver state nothing", async () => {
  assert.deepEqual(await runsOf("get", "export function use(value: any) { return value.get('a'); }\n"), []);
  assert.deepEqual(await runsOf("call", "export function use(run: () => void) { run.call(null); }\n"), [undefined]);
});

test("a call of a primitive runs its global type's member whatever the repository declares", async () => {
  assert.deepEqual(await runsOf("trim", "export const use = (text: string) => text.trim();\n", { "loose/text.ts": "export class Text { trim() {} }\n" }), [[[], { global: "String" }]]);
});

test("a member a library puts on the object it assembles from a literal runs the literal's", async () => {
  assert.deepEqual(await runsOf("save", "import { assemble } from 'kit';\nconst store = assemble({\n  save: () => 1 });\nexport const use = () => store.save();\n"), [[["src/use.ts:3"], undefined]]);
});

test("a member that holds a primitive where it is written is no function: a library that makes it callable runs its own, unless a value of the repository supplies one", async () => {
  const use = (model: string, held = "tree(model)") => `import { tree, type Tree } from 'kit';\nexport interface Pet { name: string; run: () => void }\nexport type Mine<T> = { [K in keyof T]: () => T[K] };\nconst model = ${model};\nconst held = ${held};\nexport const use = () => held.name();\n`;
  assert.deepEqual(await runsOf("name", use("{ name: '' }")), [[[], LIBRARY]]);
  assert.deepEqual(await runsOf("name", use("{ name: '', run() {} } as Pet")), [[[], LIBRARY]]);
  assert.deepEqual(await runsOf("name", use("{ name: () => '' }")), [[["src/use.ts:4"], undefined]]);
  assert.deepEqual(await runsOf("name", use("{ name: '' as string | (() => void) }")), [[["src/use.ts:4"], undefined]]);
  assert.deepEqual(await runsOf("name", use("{ name: '' }"), { "src/other.ts": "export const other = { name: () => '' };\n" }), [[["src/other.ts:1"], LIBRARY]]);
  assert.deepEqual(await runsOf("name", use("{ name: '' }", "{ name: 1 } as unknown as Mine<typeof model>")), [[[], undefined]]);
});

test("two calls of one name in one chain are one binding when they bind alike, and ambiguous when they do not", async () => {
  const chain = "export class Form {\n  get(name: string): Form { return this; }\n}\nexport const use = (form: Form) => form.get('a').get('b');\n";
  assert.equal((await runsOf("get", chain)).length, 1);
  const apart = "import type { Reader } from 'kit';\nexport interface Form { get(name: string): Reader }\nexport const use = (form: Form) => form.get('a').get('b');\n";
  assert.equal((await runsOf("get", apart)).length, 2);
});
