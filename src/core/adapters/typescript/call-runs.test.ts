import { test } from "node:test";
import assert from "node:assert/strict";
import type { DeclaredTrees } from "../../ports/declared-tree.port.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import { createTypeBindings } from "./type-bindings.adapter.ts";

const KIT = `export declare const BRAND: unique symbol;
export interface Reader { get(key: string): string; close(): void; toString(): string }
export interface Plugin { name: string; install(): void }
export interface Cell<T> { (): T; readonly [BRAND]: T; set(value: T): void }
export interface Debounced { (): void; cancel(): void }
export declare class Client { private token; get(key: string): string; reader: Reader }
export declare class Bus { next(value: string): void }
export declare function cell<T>(value: T): Cell<T>;
export declare function derived<T>(read: () => T): Cell<T>;
export declare function debounce(run: () => void): Debounced;
export declare function reader(): Reader;
export declare function same<T>(value: T): T;
export declare function withReader(use: (reader: Reader) => void): void;
export declare function each<T>(items: T[], use: (item: T) => void): void;
export declare function assemble<T>(parts: T): T & Reader;
export type Tree<T> = { [K in keyof T]: () => T[K] };
export declare function tree<T>(model: T): Tree<T>;
export declare function Input(): (target: object, key: string) => void;
`;
const PACKAGE: Readonly<Record<string, string>> = { "kit/package.json": JSON.stringify({ name: "kit", version: "1.0.0", types: "index.d.ts" }), "kit/index.d.ts": KIT };
const TREES: DeclaredTrees = { open: () => ({ identity: () => undefined, entry: (path) => (PACKAGE[path] !== undefined ? { kind: "file", path, content: PACKAGE[path] } : ["", "kit"].includes(path) ? { kind: "directory", path, names: path === "" ? ["kit"] : ["index.d.ts", "package.json"] } : { kind: "absent" }) }) };
const config = (options: object = {}) => JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", lib: ["es2022"], module: "ESNext", moduleResolution: "bundler", types: [], experimentalDecorators: true, ...options }, include: ["."] });
const IMPORTS = "import { BRAND, Bus, cell, Client, debounce, derived, each, Input, reader, same, assemble, tree, withReader, type Cell, type Debounced, type Plugin, type Reader, type Tree } from 'kit';\n";

/** What each call of `name` in `src/use.ts` runs: `step <place>`, `code <package or global>` with the places the value is read through, or `open` with the places it may run. */
async function runsOf(name: string, use: string, files: Readonly<Record<string, string>> = {}): Promise<string[]> {
  const sources: SourceFile[] = Object.entries({ "src/tsconfig.json": config(), "src/use.ts": IMPORTS + use, ...files }).map(([path, content]) => ({ path, content }));
  const answer = await createTypeBindings({ trees: TREES, digest: { of: (text) => text } }).of(sources, [{ kind: "node-modules", at: "", path: "/host/node_modules" }]);
  assert.equal(answer.status, "bound");
  const place = ({ file, line, hands }: { file: string; line: number; hands?: true }): string => `${file === "src/use.ts" ? "" : file}:${line}${hands ? " hands" : ""}`;
  return answer.status !== "bound" ? [] : answer.bindings.filter((binding) => binding.file === "src/use.ts" && binding.name === name).map(({ target: { runs } }) => {
    if (runs === undefined) return "unbound";
    if (runs.step !== undefined) return `step ${place(runs.step)}`;
    if (runs.outside !== undefined) return ["code", "module" in runs.outside ? runs.outside.module : runs.outside.global, ...(runs.through ?? []).map(place)].join(" ");
    return ["open", ...runs.candidates.map(place)].join(" ");
  });
}

test("a member call is a step at the declaration with a body that the receiver's own type states, and at no other declaration", async () => {
  const cases: Record<string, readonly [use: string, runs: string]> = {
    "a method of a class with a private member": ["class One { private id = 1; load() {} }\nexport const use = (one: One) => one.load();\n", "step :2"],
    "a method a superclass declares": ["class Base { #id = 1; load() {} }\nclass One extends Base {}\nexport const use = (one: One) => one.load();\n", "step :2"],
    "a method of the class around the call": ["class One { load() {}\n  use() { this.load(); } }\n", "step :2"],
    "a method of a value the sources construct": ["class One { load() {} }\nclass Page {\n  one = new One();\n  use() { this.one.load(); } }\n", "step :2"],
    "a method of a class any value of its shape can stand for": ["class One { load() {} }\nexport const use = (one: One) => one.load();\n", "open :2"],
    "a member of a literal": ["const api = { load: () => 1 };\nexport const use = () => api.load();\n", "step :2"],
    "a member of a literal a library joins with its own type": ["const api = assemble({\n  load: () => 1 });\nexport const use = () => api.load();\n", "step :3"],
    "an interface with one implementation": ["interface Port { load(): void }\nclass One implements Port { load() {} }\nexport const use = (port: Port) => port.load();\n", "open :3"],
    "a shape a class happens to state": ["class One { load() {} }\nexport const use = (one: Pick<One, 'load'>) => one.load();\n", "open :2"],
    "a union of a class and a library type": ["class One { get(key: string) { return key; } }\nexport const use = (one: One | Reader) => one.get('a');\n", "open :2"],
    "an override": ["class One { private id = 1; load() {} }\nclass Two extends One { load() {} }\nexport const use = (one: One) => one.load();\n", "open :2 :3"],
    "another class of the same shape": ["class One { load() {} }\nclass Two { load() {} }\nconst one: One = new Two();\nexport const use = () => one.load();\n", "open :2 :3"],
    "a class of the same shape that inherits the member": ["class One { load() {} close() {} }\nclass Base { load() {} }\nclass Two extends Base { close() {} }\nconst one: One = new Two();\nexport const use = () => one.load();\n", "open :2 :3"],
    "a class of the same shape under a computed name": ["const NAME = 'load';\nclass One { load() {} }\nclass Two { [NAME]() {} }\nconst one: One = new Two();\nexport const use = () => one.load();\n", "open :3 :4"],
    "an override of a library's code": ["class Loud extends Bus { private id = 1; next() {} }\nexport const use = (loud: Loud) => loud.next();\n", "step :2"],
  };
  for (const [shape, [use, runs]] of Object.entries(cases)) assert.deepEqual(await runsOf(shape === "a union of a class and a library type" ? "get" : shape === "an override of a library's code" ? "next" : "load", use), [runs], shape);
  assert.deepEqual(await runsOf("load", "import { One } from './one';\nexport const use = (one: One) => one.load();\n", { "src/one.d.ts": "export declare class One { load(): void }\n", "src/one.js": "export class One { load() {} }\n" }), ["open"]);
});

test("a member something writes is open for every value the write may reach, and for no other", async () => {
  const task = (constructor: string, more = "") => `declare const more: { run: () => void };\nclass Task {\n  private id = 1;\n  run = () => {};\n  constructor(options: { id?: number; run?: () => void }, key: string) { ${constructor} }\n}\n${more}export const use = (task: Task) => task.run();\n`;
  const writes: Record<string, string> = {
    "an assignment": "this.run = more.run;",
    "a destructuring": "({ run: this.run } = more);",
    "a key whose type names it": "for (const each of ['id', 'run'] as const) (this as any)[each] = options[each];",
    "a key no type names": "(this as any)[key] = more.run;",
    "the members of an object": "Object.assign(this, options);",
    "a descriptor": "Object.defineProperty(this, 'run', { value: more.run });",
  };
  for (const [form, constructor] of Object.entries(writes)) assert.match((await runsOf("run", task(constructor)))[0]!, /^open/, form);
  assert.deepEqual(await runsOf("run", task("")), ["step :5"]);
  assert.deepEqual(await runsOf("run", task("Object.assign(this, { id: 2 });")), ["step :5"]);
  assert.deepEqual(await runsOf("run", task("", "class Other { title = ''; constructor(key: string) { (this as any)[key] = more.run; } }\n")), ["step :5"]);
  assert.deepEqual(await runsOf("run", "class Task { private id = 1;\n  @Input() run = () => {};\n}\nexport const use = (task: Task) => task.run();\n"), ["open :3"]);
});

test("a member call runs a library's code where the library declares it as code, brands the type or makes the receiver, never for the shape alone", async () => {
  const cases: Record<string, readonly [name: string, use: string, runs: string]> = {
    "a class": ["next", "export const use = (bus: Bus) => bus.next('a');\n", "code kit"],
    "a branded type": ["set", "export const use = (count: Cell<number>) => count.set(1);\n", "code kit"],
    "a type the language constructs": ["get", "export const use = (map: Map<string, string>) => map.get('a');\n", "code Map"],
    "a member a type the language constructs hands down": ["map", "export const use = (found: RegExpMatchArray) => found.map((each) => each);\n", "code Array"],
    "a primitive": ["trim", "class Text { trim() {} }\nexport const use = (text: string) => text.trim();\n", "code String"],
    "a value its call returns": ["get", "const held = reader();\nexport const use = () => held.get('a');\n", "code kit"],
    "a value its class holds": ["get", "export const use = (client: Client) => client.reader.get('a');\n", "code kit"],
    "a value it hands a function": ["get", "export const use = () => withReader((held) => { held.get('a'); });\n", "code kit"],
    "a value it was given and hands back": ["get", "declare const mine: Reader;\nexport const use = () => same(mine).get('a');\n", "open"],
    "an item it was given": ["get", "export const use = (mine: Reader[]) => each(mine, (one) => { one.get('a'); });\n", "open"],
    "a parameter": ["get", "export const use = (held: Reader) => held.get('a');\n", "open"],
  };
  for (const [origin, [name, use, runs]] of Object.entries(cases)) assert.deepEqual(await runsOf(name, use), [runs], origin);
});

test("a value of the repository that a library's type admits leaves the call open, whatever members every object or function has", async () => {
  const held = "const held = reader();\nexport const use = () => held.get('a');\n";
  const cases: Record<string, readonly [files: Record<string, string>, runs: string]> = {
    "a class of the member's name alone": [{ "src/store.ts": "export class Store { get(key: string) { return key; } }\n" }, "code kit"],
    "a class of the type's shape, which writes no toString": [{ "src/store.ts": "export class Store {\n  get(key: string) { return key; }\n  close() {}\n}\n" }, "open src/store.ts:2"],
    "a class whose superclass is unread": [{ "src/store.ts": "import { Base } from 'missing';\nexport class Store extends Base {\n  get(key: string) { return key; }\n}\n" }, "open src/store.ts:3"],
    "a literal, and one another literal spreads": [{ "src/store.ts": "const part = {\n  'get': (key: string) => key };\nexport const whole = { ...part, close() {} };\n" }, "open src/store.ts:2"],
    "a class a provider supplies unchecked": [{ "src/store.ts": "export class Store {\n  get(key: string) { return key; }\n}\nexport const providers = [{ provide: 'reader', useClass: Store }];\n" }, "open src/store.ts:2"],
    "a class of another project": [{ "app/tsconfig.json": config({ noImplicitOverride: true }), "app/store.ts": "export class Store {\n  get(key: string) { return key; }\n  close() {}\n}\n" }, "open app/store.ts:2"],
    "a class of a file no project owns": [{ "loose/store.ts": "export class Store {\n  get(key: string) { return key; }\n}\n" }, "open loose/store.ts:2"],
  };
  for (const [shape, [files, runs]] of Object.entries(cases)) assert.deepEqual(await runsOf("get", held, files), [runs], shape);
  assert.deepEqual(await runsOf("get", "const overrides = { get: (key: string) => key };\nconst held: Reader = Object.assign(reader(), overrides);\nexport const use = () => held.get('a');\n"), ["open :3"]);
  assert.deepEqual(await runsOf("install", "class Local { static install() {} }\nexport const plugins: Plugin[] = [Local];\nexport const use = (plugin: Plugin) => plugin.install();\n"), ["open :2"]);
});

test("a call of a value only a library makes runs its code, read through the declarations that hold it, and a value of unknown origin states nothing", async () => {
  const panel = (value: string, more = "") => `class Store { readonly total = derived(() => 1); readonly count = cell(0); }\ndeclare const store: Store;\n${more}class Panel {\n  value = ${value};\n  run() { this.value(); }\n}\n`;
  assert.deepEqual(await runsOf("value", panel("cell(1)")), ["code kit :5"]);
  assert.deepEqual(await runsOf("value", panel("cell(Client)")), ["code kit :5"]);
  assert.deepEqual(await runsOf("value", panel("cell({ title: '', tags: [store.count()] })")), ["code kit :5"]);
  assert.deepEqual(await runsOf("value", panel("derived(() => 1)")), ["code kit :5 hands"]);
  assert.deepEqual(await runsOf("value", panel("store.total")), ["code kit :5 :2 hands"]);
  assert.deepEqual(await runsOf("value", panel("derived(one)", "function one() { return 1; }\n")), ["code kit :6 hands"]);
  assert.deepEqual(await runsOf("value", panel("made()", "const made = () => cell(2);\n")), ["code kit :6"]);
  assert.deepEqual(await runsOf("value", "export const use = (value: Cell<number>) => value();\n"), ["unbound"]);
  assert.deepEqual(await runsOf("value", "class Panel {\n  constructor(private value: Cell<number>) {}\n  run() { this.value(); }\n}\n"), ["open :3"]);
  assert.deepEqual(await runsOf("value", panel("cell(1)", "export const write = (panel: Panel, value: Cell<number>) => { panel.value = value; };\n")), ["open :6 :4"]);
});

test("a value under a type any function fits is the library's where it is read to the call that makes it, and a step at the member that holds a function", async () => {
  const use = (value: string) => `class Panel {\n  save = ${value};\n  run() { this.save(); }\n}\n`;
  assert.deepEqual(await runsOf("save", use("debounce(() => {})")), ["code kit :3 hands"]);
  assert.deepEqual(await runsOf("run", "export const use = (run: Debounced) => run();\n"), ["unbound"]);
  assert.deepEqual(await runsOf("save", use("() => {}")), ["step :3"]);
});

test("a member the repository states as data and a call finds callable is the library's that assembled the object, unless something of the repository supplies a function", async () => {
  const use = (model: string, held = "tree(model)", type = "") => `interface Pet { name: string; run?: () => void }\nconst model${type} = ${model};\nconst held = ${held};\nexport const use = () => held.name();\n`;
  assert.deepEqual(await runsOf("name", use("{ name: '' }")), ["code kit"]);
  assert.deepEqual(await runsOf("name", use("{ name: '' }", "tree(model)", ": Pet")), ["code kit :4 hands"]);
  assert.deepEqual(await runsOf("name", use("{ name: { first: '' } }")), ["code kit"]);
  assert.deepEqual(await runsOf("name", use("{ name: {} as { [key: string]: string } }")), ["code kit"]);
  assert.deepEqual(await runsOf("name", use("{ name: () => '' }")), ["open :3"]);
  assert.deepEqual(await runsOf("name", use("{ name: '' as string | (() => void) }")), ["open :3"]);
  assert.deepEqual(await runsOf("name", use("{ name: '' }"), { "src/other.ts": "export const other = { name: () => '' };\n" }), ["open src/other.ts:1"]);
  assert.deepEqual(await runsOf("name", use("{ name: '' }", "{ name: 1 } as unknown as Tree<typeof model>")), ["open"]);
});

test("a receiver no type bounds and a member that runs its receiver state nothing", async () => {
  assert.deepEqual(await runsOf("get", "export function use(value: any) { return value.get('a'); }\n"), []);
  assert.deepEqual(await runsOf("call", "export function use(run: () => void) { run.call(null); }\n"), ["unbound"]);
});

test("two calls of one name in one chain are one binding when they bind alike, and ambiguous when they do not", async () => {
  const chain = "export class Form {\n  get(name: string): Form { return this; }\n}\nexport const use = (form: Form) => form.get('a').get('b');\n";
  assert.equal((await runsOf("get", chain)).length, 1);
  const apart = "export interface Form { get(name: string): Reader }\nexport const use = (form: Form) => form.get('a').get('b');\n";
  assert.equal((await runsOf("get", apart)).length, 2);
});
