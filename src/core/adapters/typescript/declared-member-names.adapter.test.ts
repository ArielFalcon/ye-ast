import assert from "node:assert/strict";
import test from "node:test";
import type { DerivedFacts } from "../../ports/derived-facts.port.ts";
import { createTypeScriptMemberNames } from "./declared-member-names.adapter.ts";

const read = (lines: readonly string[], path = "src/a.ts") => createTypeScriptMemberNames().memberNames({ path, content: lines.join("\n") });
const names = async (lines: readonly string[]) => (await read(lines)).names;

test("declarations retain callable spans and exact containers without changing dispatch callables", async () => {
  const answer = await read([
    "function top() {}",
    "class Box {",
    "  constructor() {}",
    "  run() {}",
    "  get value() { return 1; }",
    "  set value(v: number) {}",
    "}",
    "interface Port { send(): void; }",
  ]);
  const callables = answer.declarations.filter(({ placementOnly }) => !placementOnly);
  assert.deepEqual(callables.map(({ name, kind, span, container }) => [name, kind, span.start, container]), [
    ["top", "function", { line: 1, column: 0 }, undefined],
    ["constructor", "method", { line: 3, column: 2 }, { line: 2, column: 0 }],
    ["run", "method", { line: 4, column: 2 }, { line: 2, column: 0 }],
    ["value", "accessor", { line: 5, column: 2 }, { line: 2, column: 0 }],
    ["value", "accessor", { line: 6, column: 2 }, { line: 2, column: 0 }],
    ["send", "method", { line: 8, column: 17 }, { line: 8, column: 0 }],
  ]);
  assert.deepEqual(answer.callables.map(({ name }) => name), ["top", "constructor", "run", "send"]);
  assert.ok(callables.every(({ invoked, span }) => invoked && span.end.column > span.start.column));
});

/** Each form: its source, the declared name read, and the signature of every declaration of that name, in source order. */
const SIGNATURES: readonly (readonly [form: string, lines: readonly string[], name: string, signatures: readonly (string | undefined)[]])[] = [
  ["a parameter list over several lines holds no comment, decorator or default value, and a defaulted parameter is optional", [
    "class A {",
    "  @Get('/owners')",
    "  public async list(",
    "    @Query('page') page: number = 1, // the page",
    "    /* the size */ size?: number,",
    "    ...ids: string[]",
    "  ): Promise<void> { return run(); }",
    "}",
  ], "list", ["public async list(page?: number, size?: number, ...ids: string[]): Promise<void>"]],
  ["a type is one line whatever its layout, without its comments and with its literals", [
    "class A { static pick<K extends keyof Row>(mode: 'a  b' | \"c\", options: {",
    "  /** documented */",
    "  deep: boolean // noted",
    "  pair?: [string,number]",
    "}): asserts mode is \"c\" {} }",
  ], "pick", ["static pick<K extends keyof Row>(mode: 'a  b' | \"c\", options: { deep: boolean; pair?: [string, number]; }): asserts mode is \"c\""]],
  ["a destructured parameter keeps its names and drops their defaults", ["function take({ a = 1, b: { c } = {}, ...rest }: Options, [first = 2, , last]: number[], {}: Unread) {}"], "take", ["take({ a, b: { c }, ...rest }: Options, [first, , last]: number[], {}: Unread)"]],
  ["each overload has its own", ["export function pick(a: string): string;", "export function pick(a: number, b?: Mode): number;", "export function pick(a: any): any { return a; }"], "pick", ["pick(a: string): string", "pick(a: number, b?: Mode): number", "pick(a: any): any"]],
  ["a constructor's parameter properties are its parameters", ["class A { protected constructor(private readonly store: Store) {} }"], "constructor", ["protected constructor(store: Store)"]],
  ["accessors of one name are told apart", ["class A { get size(): number { return 1; } set size(value: number) {} }"], "size", ["get size(): number", "set size(value: number)"]],
  ["a class states its bounds and its heritage", ["export default abstract class Box<T extends Item, U = string> extends Base<T> implements Port, ns.Other<U> { run() {} }"], "Box", ["abstract Box<T extends Item, U = string> extends Base<T> implements Port, ns.Other<U>"]],
  ["a computed heritage keeps the names it is computed from, never a value", ["class Jwt extends Strategy(Base, { secret: 'x' })<User> {}"], "Jwt", ["Jwt extends Strategy(Base, ...)<User>"]],
  ["an interface", ["export interface Port<T> extends A, B<T> { size: number }"], "Port", ["Port<T> extends A, B<T>"]],
  ["an alias has no more than its name and type parameters", ["type Page<T> = { items: T[] };"], "Page", ["Page<T>"]],
  ["an enum", ["export const enum Color { Red = 'r' }"], "Color", ["Color"]],
  ["a function value is the header of the variable holding it", ["const run = (async <T,>(a: T): Promise<T> => a) as Runner;"], "run", ["async run<T>(a: T): Promise<T>"]],
  ["a function value is the header of the class property holding it", ["class A { private static handler = async (event: Event) => {}; }"], "handler", ["private static async handler(event: Event)"]],
  ["a function value is the header of the literal property holding it", ["const o = { [Key.Run]: function (a: string) {} };"], "[Key.Run]", ["[Key.Run](a: string)"]],
  ["a computed name keeps the literal it is written with", ["class A { ['run-all']() {} }"], "['run-all']", ["['run-all']()"]],
  ["a plain variable has none", ["const plain: Row = read();"], "plain", [undefined]],
  ["a plain field has no declaration to carry one", ["class A { plain: Row = read(); }"], "plain", []],
];

test("a declaration carries its header as its signature", async () => {
  const signatures = await Promise.all(SIGNATURES.map(async ([form, lines, name]) => [form, (await read(lines)).declarations.filter((one) => one.name === name).map(({ signature }) => signature)]));
  assert.deepEqual(signatures, SIGNATURES.map(([form, , , expected]) => [form, expected]));
});

test("object literal callables retain their holder while returned literals have no binding", async () => {
  const answer = await read([
    "const D = { m() {}, a: { run: () => 1 }, get value() { return 1; } };",
    "function factory() { return { detached() {} }; }",
    "const unknown = { [key]() {}, ['literal']() {} };",
  ]);
  const named = (name: string) => answer.declarations.find((one) => one.name === name)!;
  assert.deepEqual(named("m").binding, { line: 1, column: 6 });
  assert.deepEqual(named("run").binding, { line: 1, column: 20 });
  assert.equal(named("value").kind, "accessor");
  assert.equal(named("detached").binding, undefined);
  assert.equal(named("[key]").binding, undefined);
  assert.ok(named("literal").binding);
  assert.deepEqual(answer.callables.map(({ name }) => name), ["factory"]);
});

test("single initializer receivers bind literal holders and imported injection tokens, never later writes or foreign factories", async () => {
  const answer = await read([
    "import { inject as take } from '@angular/core';",
    "import { inject as other } from 'elsewhere';",
    "import { Store } from './store';",
    "class A {",
    " private readonly s = take(Store);",
    " private d = { m() {} };",
    " private changed = take(Store);",
    " private foreign = other(Store);",
    " run() { this.s.m(); this.d.m(); this.changed.m(); this.foreign.m(); }",
    " reset() { this.changed = take(Store); }",
    "}",
    "export function local() { const d = { m() {} }; d.m(); }",
    "export function computed(key: string) { const d = { m() {}, [key]() {} }; d.m(); }",
    "export function spread(other: object) { const d = { m() {}, ...other }; d.m(); }",
  ]);
  assert.deepEqual(answer.receiverBindings.filter(({ line }) => line === 9).map(({ receiver, holds }) => [receiver, holds.kind]), [["s", "token"], ["d", "object"]]);
  assert.equal(answer.receiverBindings.find(({ line }) => line === 12)?.holds.kind, "object");
  assert.ok(answer.receiverBindings.filter(({ line }) => line > 12).every(({ holds }) => holds.kind !== "object"));
});

test("every object-literal key is a name, at any depth and in any context, and a spread is none", async () => {
  assert.deepEqual(await names([
    "make({ argMethod() {}, argKey: 1 });",
    "export const outer = { inner: { nestedMethod() {} } };",
    "function factory() { return { returnedMethod() {} }; }",
    "const alias = { aliasKey: run, shorthand, ...rest, 'quoted': 1, get getter() { return 1; }, set setter(v) {} };",
  ]), ["aliasKey", "argKey", "argMethod", "getter", "inner", "nestedMethod", "quoted", "returnedMethod", "setter", "shorthand"]);
});

test("a property assigned through a dot or a literal index is a name", async () => {
  assert.deepEqual(await names(["target.assigned = run;", "this.field.deep = 1;", "target['indexed'] = run;"]), ["assigned", "deep", "indexed"]);
});

test("class members, constructor parameter properties and enum members are names; a declare-only member is not", async () => {
  assert.deepEqual(await names([
    "class Holder {",
    "  table = { fieldMethod() {} };",
    "  declare onlyDeclared: number;",
    "  constructor(private readonly injected: number, plain: number) {}",
    "  run() {}",
    "  abstract area(): number;",
    "}",
    "enum Color { Red }",
  ]), ["Red", "area", "fieldMethod", "injected", "run", "table"]);
});

test("a name only a type, an interface, a type literal or an ambient declaration holds is none", async () => {
  assert.deepEqual(await names([
    "interface Shape { interfaceOnly(): void; prop: number }",
    "type Deep = { outer: { deepOnly(): void } };",
    "function take(options: { paramOnly(): void }): void {}",
    "declare const ambient: { ambientOnly(): void };",
    "declare class Lib { libOnly(): void }",
  ]), []);
});

test("a module's exported value names are names: renamed, re-exported, a namespace re-export and default; a type-only export is none", async () => {
  assert.deepEqual(await names([
    "export { local as renamed };",
    "export { other as reexported } from './other';",
    "export * as space from './space';",
    "export default run;",
    "export type { Shape as typeAlias } from './shape';",
    "export { type Box as boxAlias } from './box';",
  ]), ["default", "reexported", "renamed", "space"]);
  assert.deepEqual(await names(["export default function main() {}"]), ["default"]);
  assert.deepEqual(await names(["export = run;"]), []);
});

test("a member call is a function-value call when its own file binds the receiver to a function value: an initializer, an assignment, a function declaration or a function type", async () => {
  assert.deepEqual((await read([
    "const fn = () => 1;",
    "let handler: () => void;",
    "let later; later = function () {};",
    "function helper(): void {}",
    "export function run(cb: () => void): void {",
    "  fn.call(undefined);",
    "  handler.apply(undefined, []);",
    "  later.call(undefined);",
    "  helper.bind(undefined);",
    "  cb.call(undefined);",
    "}",
  ])).functionValueCalls, [
    { line: 6, receiver: "fn", member: "call" },
    { line: 7, receiver: "handler", member: "apply" },
    { line: 8, receiver: "later", member: "call" },
    { line: 9, receiver: "helper", member: "bind" },
    { line: 10, receiver: "cb", member: "call" },
  ]);
});

test("a value is a function value through every wrapper at any depth, either branch of a conditional or a logical operator, and the last of a comma or an assignment", async () => {
  assert.deepEqual((await read([
    "type F = () => number;",
    "export function run(flag: boolean, other: unknown, plain: number): void {",
    "  const wrapped = ((<F>(() => 1)) as F satisfies F)!;",
    "  const chosen = flag ? other : (flag ? function () { return 1; } : other);",
    "  const fallback = other ?? (() => 1);",
    "  const either = (() => 1) || other;",
    "  const both = flag && (() => 1);",
    "  const last = (plain, () => 1);",
    "  let assigned; const chained = (assigned = () => 1);",
    "  const neither = flag ? other : plain;",
    "  const dropped = (() => 1, plain);",
    "  let compound: unknown; compound ??= () => 1;",
    "  let ored: unknown; ored ||= () => 1;",
    "  let anded: unknown = other; anded &&= () => 1;",
    "  wrapped.call(undefined);",
    "  chosen.call(undefined);",
    "  fallback.call(undefined);",
    "  either.call(undefined);",
    "  both.call(undefined);",
    "  last.call(undefined);",
    "  chained.call(undefined);",
    "  neither.call(undefined);",
    "  dropped.call(undefined);",
    "  compound.call(undefined);",
    "  ored.call(undefined);",
    "  anded.call(undefined);",
    "}",
  ])).functionValueCalls, [
    { line: 15, receiver: "wrapped", member: "call" },
    { line: 16, receiver: "chosen", member: "call" },
    { line: 17, receiver: "fallback", member: "call" },
    { line: 18, receiver: "either", member: "call" },
    { line: 19, receiver: "both", member: "call" },
    { line: 20, receiver: "last", member: "call" },
    { line: 21, receiver: "chained", member: "call" },
    { line: 24, receiver: "compound", member: "call" },
    { line: 25, receiver: "ored", member: "call" },
    { line: 26, receiver: "anded", member: "call" },
  ]);
});

test("a receiver bound to a non-function value, shadowed by a parameter, imported, or written nowhere in the file is no function-value call", async () => {
  assert.deepEqual((await read([
    "import { imported } from './elsewhere';",
    "const fn = () => 1;",
    "const data = [1];",
    "export function run(fn: { call(): void }): void {",
    "  fn.call();",
    "  data.map(String);",
    "  imported.call(undefined);",
    "  unknown.call(undefined);",
    "}",
  ])).functionValueCalls, []);
});

test("a var or a nested var-declared loop variable binds at its function or module scope across nested blocks, never across a function, static block or namespace boundary", async () => {
  assert.deepEqual((await read([
    "if (ready) { var top = () => 1; }",
    "top.call(undefined);",
    "export function run(): void {",
    "  try { if (ready) { var cb = () => 1; } } finally {}",
    "  for (var each = () => 1; ; ) break;",
    "  cb.call(undefined);",
    "  each.call(undefined);",
    "  const inner = function () { var hidden = () => 1; };",
    "  hidden.call(undefined);",
    "}",
    "class Holder { static { if (ready) { var held = () => 1; } held.call(undefined); } }",
    "namespace Space { if (ready) { var spaced = () => 1; } spaced.call(undefined); }",
    "held.call(undefined);",
    "spaced.call(undefined);",
  ])).functionValueCalls, [
    { line: 2, receiver: "top", member: "call" },
    { line: 6, receiver: "cb", member: "call" },
    { line: 7, receiver: "each", member: "call" },
    { line: 11, receiver: "held", member: "call" },
    { line: 12, receiver: "spaced", member: "call" },
  ]);
});

test("let, const, class and a function declaration bind in their block, a switch's in its whole case block, and the innermost binding shadows", async () => {
  assert.deepEqual((await read([
    "const fn = () => 1;",
    "const data = { call() {} };",
    "export function run(kind: number): void {",
    "  { let fn = { call() {} }; fn.call(); }",
    "  { class fn {} fn.call(undefined); }",
    "  { let data = () => 1; data.call(undefined); }",
    "  { function local() {} }",
    "  local.call(undefined);",
    "  switch (kind) { case 1: let cased = () => 1; break; case 2: cased.call(undefined); }",
    "  fn.call(undefined);",
    "}",
  ])).functionValueCalls, [
    { line: 6, receiver: "data", member: "call" },
    { line: 9, receiver: "cased", member: "call" },
    { line: 10, receiver: "fn", member: "call" },
  ]);
});

test("a parameter binds in its function and a catch variable in its catch block, each shadowing an outer function value", async () => {
  assert.deepEqual((await read([
    "const fn = () => 1;",
    "export function run(fn: { call(): void }): void {",
    "  fn.call();",
    "  try {} catch (fn) { fn.call(); }",
    "  const caught = () => 1;",
    "  try {} catch (caught) { caught.call(); }",
    "  caught.call(undefined);",
    "}",
  ])).functionValueCalls, [{ line: 7, receiver: "caught", member: "call" }]);
});

test("a receiver holds a function value when any declaration of its binding does, and through every wrapper around it", async () => {
  assert.deepEqual((await read([
    "export function run(): void {",
    "  var f;",
    "  { var f = () => 1; }",
    "  f.call(undefined);",
    "  const g = () => 1;",
    "  (g).call(undefined);",
    "  (g as () => number).call(undefined);",
    "  (g satisfies () => number).call(undefined);",
    "  (<() => number>g).call(undefined);",
    "  g!.call(undefined);",
    "}",
  ])).functionValueCalls, [6, 4, 7, 8, 9, 10].sort((a, b) => a - b).map((line) => ({ line, receiver: line === 4 ? "f" : "g", member: "call" })));
});

test("this.<field> binds to the field of the enclosing class, through an arrow; an object-literal method or a function rebinds this", async () => {
  assert.deepEqual((await read([
    "class Holder {",
    "  private fn = () => 1;",
    "  private typed?: () => void;",
    "  private plain = 1;",
    "  private assigned;",
    "  constructor(private readonly injected: () => void) { this.assigned = () => 2; }",
    "  run(): void {",
    "    this.fn.call(this);",
    "    this.typed.call(this);",
    "    this.plain.toFixed();",
    "    const later = () => this.assigned.call(this);",
    "    this.injected.call(this);",
    "    const o = { k() { this.fn.call(this); } };",
    "    function inner() { this.fn.call(this); }",
    "  }",
    "}",
  ])).functionValueCalls, [
    { line: 8, receiver: "fn", member: "call" },
    { line: 9, receiver: "typed", member: "call" },
    { line: 11, receiver: "assigned", member: "call" },
    { line: 12, receiver: "injected", member: "call" },
  ]);
});

test("a computed key or index adds no name; a literal one adds its name", async () => {
  assert.deepEqual(await names(["const table = { [key]: run, ['literal']: run };", "target[name] = run;", "target['indexed'] = run;"]), ["indexed", "literal"]);
});

test("functions, overload signatures and ambient functions are callables that no subtype overrides, with a body only when written", async () => {
  assert.deepEqual((await read([
    "export function pick(a: string): string;",
    "export function pick(a: any): any { return a; }",
    "declare function ambient(): void;",
  ])).callables, [
    { name: "pick", start: 1, nameLine: 1, body: false, overridable: false, returns: { kind: "annotated", type: "string", line: 1, column: 34 } },
    { name: "pick", start: 2, nameLine: 2, body: true, overridable: false },
    { name: "ambient", start: 3, nameLine: 3, body: false, overridable: false },
  ]);
});

test("class methods are overridable unless static or private, abstract ones have no body, and an interface method signature has none", async () => {
  assert.deepEqual((await read([
    "abstract class Shape {",
    "  @dec()",
    "  run(): void {}",
    "  abstract area(): number;",
    "  static make(): void {}",
    "  private hidden(): void {}",
    "  #secret(): void {}",
    "}",
    "interface Port { send(): void; size: number }",
  ])).callables, [
    { name: "run", start: 2, nameLine: 3, body: true, overridable: true },
    { name: "area", start: 4, nameLine: 4, body: false, overridable: true, returns: { kind: "annotated", type: "number", line: 4, column: 20 } },
    { name: "make", start: 5, nameLine: 5, body: true, overridable: false },
    { name: "hidden", start: 6, nameLine: 6, body: true, overridable: false },
    { name: "#secret", start: 7, nameLine: 7, body: true, overridable: false },
    { name: "send", start: 9, nameLine: 9, body: false, overridable: true },
  ]);
});

test("a callable states the type it returns as an annotation states a receiver's: its first name, through readonly and a union with null", async () => {
  assert.deepEqual((await read([
    "export function make(): Repo | null { return null; }",
    "export class Shop { open(): readonly ns.Door[] { return []; } close(): ns.Door { return door; } leave() {} }",
  ])).callables.map(({ name, returns }) => [name, returns]), [
    ["make", { kind: "annotated", type: "Repo", line: 1, column: 25 }],
    ["open", { kind: "annotated", type: "Array", line: 2, column: 38 }],
    ["close", { kind: "annotated", type: "ns", line: 2, column: 72 }],
    ["leave", undefined],
  ]);
});

test("a member call on a call result is held by what the callee's last name returns, and one on another expression or a type assertion by nothing a rule binds", async () => {
  assert.deepEqual((await read([
    "export async function run(list: Repo[]): Promise<void> {",
    "  make().save();",
    "  this.factory.create(1).save();",
    "  make()?.save();",
    "  list[0].save();",
    "  (await load()).save();",
    "  (list as Repo[]).at(0);",
    "  list.save();",
    "  this.store.save();",
    "  make()!.save();",
    "}",
  ])).receiverBindings, [
    { line: 2, column: 3, receiver: "", member: "save", holds: { kind: "returned", name: "make", line: 2, column: 3 } },
    { line: 3, column: 3, receiver: "", member: "save", holds: { kind: "returned", name: "create", line: 3, column: 3 } },
    { line: 4, column: 3, receiver: "", member: "save", holds: { kind: "returned", name: "make", line: 4, column: 3 } },
    { line: 5, column: 3, receiver: "", member: "save", holds: { kind: "computed" } },
    { line: 6, column: 3, receiver: "", member: "save", holds: { kind: "computed" } },
    { line: 7, column: 3, receiver: "", member: "at", holds: { kind: "computed" } },
    { line: 10, column: 3, receiver: "", member: "save", holds: { kind: "returned", name: "make", line: 10, column: 3 } },
  ]);
});

test("an optional member call binds its receiver like a plain one", async () => {
  const optional = [
    "class OrderService {",
    "  private readonly log: Log;",
    "  run(items: Map<string, number>): void {",
    '    items?.get("a");',
    "    this.log?.write();",
    "  }",
    "}",
  ];
  const plain = optional.map((line) => line.replace("?.", "."));
  const held = async (lines: readonly string[]) => (await read(lines)).receiverBindings.map(({ line, receiver, holds }) => [line, receiver, holds]);

  assert.deepEqual(await held(optional), await held(plain));
  assert.deepEqual(await held(optional), [
    [4, "items", { kind: "annotated", type: "Map", line: 3, column: 14 }],
    [5, "log", { kind: "annotated", type: "Log", line: 2, column: 25 }],
  ]);
  assert.deepEqual((await read(["export function run(items: Map<string, number>): void {", '  (items as any)?.get("a");', "}"])).receiverBindings.map(({ holds }) => holds), [{ kind: "computed" }]);
});

test("a local bound by every store to one class is held by the one class declaration the file binds its name to, or constructed where its imported or unbound name is rooted", async () => {
  assert.deepEqual((await read([
    "import { Store } from './store';",
    "class Local {}",
    "const Factory = function () {};",
    "export function run(): void {",
    "  const local = new Local();",
    "  local.save();",
    "  let store;",
    "  store = new Store();",
    "  store.save();",
    "  const made = new Factory();",
    "  made.save();",
    "  const merged = new Merged();",
    "  merged.save();",
    "}",
    "class Merged {}",
    "namespace Merged { export const value = 1; }",
  ])).receiverBindings, [
    { line: 6, column: 3, receiver: "local", member: "save", holds: { kind: "declared", name: "Local", line: 2 } },
    { line: 9, column: 3, receiver: "store", member: "save", holds: { kind: "constructed", name: "Store", line: 8, column: 11 } },
  ]);
});

test("a direct eval, strict or not, in the scope of a local or in a scope inside it unbinds it, and one elsewhere does not", async () => {
  assert.deepEqual((await read([
    "export function same(): void {",
    "  let a = [];",
    "  eval('a = other');",
    "  a.push(1);",
    "}",
    "export function nested(): void {",
    "  const b = [];",
    "  (() => eval('b'))();",
    "  b.push(1);",
    "}",
    "export function elsewhere(): void {",
    "  const c = [];",
    "  c.push(1);",
    "}",
    "export function unrelated(): void {",
    "  eval('1');",
    "}",
  ])).receiverBindings.map(({ receiver }) => receiver), ["c"]);
});

test("a receiver declared once with one type, a parameter, a local no store binds, a field or a constructor property, is held by that annotation", async () => {
  assert.deepEqual((await read([
    "import { Router } from '@angular/router';",
    "export class Page {",
    "  private label: string = '';",
    "  constructor(private router: Router) {}",
    "  go(list: readonly number[], cache: (Map<string, number>) | null): void {",
    "    this.router.navigate([]);",
    "    this.label.trim();",
    "    list.at(0);",
    "    cache.get('a');",
    "    let pending: Router;",
    "    pending.navigate([]);",
    "    const items: unknown[] = [];",
    "    items.push(1);",
    "  }",
    "}",
  ])).receiverBindings, [
    { line: 6, column: 5, receiver: "router", member: "navigate", holds: { kind: "annotated", type: "Router", line: 4, column: 31 } },
    { line: 7, column: 5, receiver: "label", member: "trim", holds: { kind: "annotated", type: "string", line: 3, column: 18 } },
    { line: 8, column: 5, receiver: "list", member: "at", holds: { kind: "annotated", type: "Array", line: 5, column: 21 } },
    { line: 9, column: 5, receiver: "cache", member: "get", holds: { kind: "annotated", type: "Map", line: 5, column: 39 } },
    { line: 11, column: 5, receiver: "pending", member: "navigate", holds: { kind: "annotated", type: "Router", line: 10, column: 18 } },
    { line: 13, column: 5, receiver: "items", member: "push", holds: { kind: "literal", type: "Array" } },
  ]);
  assert.deepEqual((await read(["export class Label {", "  private text: string;", "  #mark: string;", "  set(value: string): void { this.text = value; this.text.trim(); this.#mark.trim(); }", "}"])).receiverBindings, [
    { line: 4, column: 49, receiver: "text", member: "trim", holds: { kind: "annotated", type: "string", line: 2, column: 17 } },
    { line: 4, column: 67, receiver: "#mark", member: "trim", holds: { kind: "annotated", type: "string", line: 3, column: 10 } },
  ]);
});

test("a destructured, untyped, any, union, function-typed, getter or static receiver, one declared twice or exported, one that escapes or is written through, or one a direct eval or a with body may write is held by no annotation", async () => {
  assert.deepEqual((await read([
    "import { Router } from '@angular/router';",
    "class Repo { navigate(): void {} }",
    "export class Page {",
    "  private get current(): Router { return undefined!; }",
    "  private shared: Router;",
    "  private static shared: Router;",
    "  private static only: Router;",
    "  run({ nested }: { nested: Router }, plain, loose: any, either: Router | Repo, call: () => void): void {",
    "    nested.navigate([]);",
    "    plain.navigate([]);",
    "    loose.navigate([]);",
    "    either.navigate([]);",
    "    call.call(undefined);",
    "    this.current.navigate([]);",
    "    this.shared.navigate([]);",
    "  }",
    "  static reset(): void { this.only.navigate([]); }",
    "}",
    "export function scoped(target: Router, scope: object): void {",
    "  with (scope) { target = other; }",
    "  target.navigate([]);",
    "}",
  ])).receiverBindings, []);
  assert.deepEqual((await read(["import { Router } from '@angular/router';", "var twice: Router;", "var twice: Router;", "twice.navigate([]);"])).receiverBindings, []);
  assert.deepEqual((await read([
    "import { keep } from './keep';",
    "export function escapes(param: string[]): string[] {",
    "  const passed: string[] = [];",
    "  keep(passed);",
    "  passed.push('a');",
    "  const patched: string[] = [];",
    "  patched.push = keep;",
    "  patched.push('a');",
    "  param.push('a');",
    "  shared.push('a');",
    "  return param;",
    "}",
    "export const shared: string[] = [];",
    "export class Holder {",
    "  private passed: string[] = [];",
    "  private patched: string[] = [];",
    "  go(): void {",
    "    keep(this.passed);",
    "    this.passed.push('a');",
    "    this.patched.push = keep;",
    "    this.patched.push('a');",
    "  }",
    "}",
  ])).receiverBindings, []);
  assert.deepEqual((await read([
    "import { Router } from '@angular/router';",
    "export function patched(router: Router): void {",
    "  eval('router = other');",
    "  router.navigate([]);",
    "}",
    "export class Patched {",
    "  private router: Router;",
    "  go(): void { eval('this.router = other'); this.router.navigate([]); }",
    "}",
  ])).receiverBindings, []);
});

test("a public, protected or unmodified field, which a subclass, a superclass method or another module can write, is held by no annotation", async () => {
  assert.deepEqual((await read([
    "import { keep } from './keep';",
    "export class Page { cache: Map<string, string> = new Map(); run(): void { this.cache.get('k'); } }",
    "export class Sub extends Page { patch(): void { this.cache.get = keep; } }",
  ])).receiverBindings, []);
  assert.deepEqual((await read([
    "import { keep } from './keep';",
    "class Base { patch(): void { const self = this as any; self.cache.get = keep; } }",
    "export class Page extends Base { protected cache: Map<string, string> = new Map(); run(): void { super.patch(); this.cache.get('k'); } }",
  ])).receiverBindings, []);
  assert.deepEqual((await read([
    "import { keep } from './keep';",
    "export class Page { public cache: Map<string, string> = new Map(); run(): void { this.cache.get('k'); } }",
    "new Page().cache.get = keep;",
  ])).receiverBindings, []);
});

test("a private field the class reaches through another receiver than its own `this` is held by no annotation", async () => {
  assert.deepEqual((await read([
    "import { keep } from './keep';",
    "export class Page {",
    "  private cache: Map<string, string> = new Map();",
    "  run(): void { this.cache.get('k'); }",
    "  static patch(page: Page): void { page.cache.get = keep; }",
    "}",
    "export class Held {",
    "  #cache: Map<string, string> = new Map();",
    "  run(): void { this.#cache.get('k'); }",
    "  copy(other: Held): void { other.#cache.get = keep; }",
    "}",
    "export class Spread {",
    "  private cache: Map<string, string> = new Map();",
    "  run(): void { this.cache.get('k'); }",
    "  copy(other: Spread): void { const { cache } = other; cache.get = keep; }",
    "}",
    "export class Indexed {",
    "  private cache: Map<string, string> = new Map();",
    "  run(): void { this.cache.get('k'); }",
    "  copy(other: Indexed): void { other['cache'].get = keep; }",
    "}",
    "export class Nested {",
    "  private cache: Map<string, string> = new Map();",
    "  run(): void { this.cache.get('k'); const patch = function (this: Nested) { this.cache.get = keep; }; keep(patch); }",
    "}",
  ])).receiverBindings, []);
});

test("a private field of a class that indexes, destructures or reflects on another receiver by a key no literal states is held by no annotation", async () => {
  const reaches = [
    "static mutate(other: Page0): void { const key = 'cache'; other[key].get = keep; }",
    "static mutate(other: Page1): void { other[`cache`].get = keep; }",
    "static mutate(other: Page2, key: string): void { other[String(key)].get = keep; }",
    "static mutate(other: Page3, key: 'cache'): void { const { [key]: found } = other; found.get = keep; }",
    "static mutate(other: Page4): void { const { ...rest } = other; keep(rest); }",
    "static mutate(other: Page5, key: string): void { Reflect.get(other, key).get = keep; }",
    "static mutate(other: Page6, key: string): void { Reflect.set(other, key, keep); }",
    "static mutate(other: Page7, key: string): void { Object.defineProperty(other, key, { value: keep }); }",
    "run2(): void { const patch = function (this: Page8) { const key = 'cache'; this[key].get = keep; }; keep(patch); }",
  ];
  const classes = reaches.map((reach, index) => `export class Page${index} { private cache: Map<string, string> = new Map(); run(): void { this.cache.get('k'); } ${reach} }`);
  assert.deepEqual((await read(["import { keep } from './keep';", ...classes])).receiverBindings, []);
  assert.deepEqual((await read([
    "import { keep } from './keep';",
    "export class Page { constructor(private cache: Map<string, string>) {} run(): void { this.cache.get('k'); } static mutate(other: Page): void { const key = 'cache'; other[key].get = keep; } }",
  ])).receiverBindings, []);
  assert.deepEqual((await read([
    "import { keep } from './keep';",
    "export class Page { private cache: Map<string, string> = new Map(); run(): void { this.cache.get('k'); } static mutate(other: { [key: string]: Map<string, string> }): void { other['labels'].get = keep; other[0].get = keep; Reflect.get(other, 'labels'); } }",
  ])).receiverBindings.map(({ receiver }) => receiver), ["cache"]);
});

test("a field of a class whose own `this` escapes it, is computed into, assigned into or destructured is held by no annotation", async () => {
  const escapes = [
    "const self = this; self.r.navigate = keep;",
    "this['r'].navigate = keep;",
    "Object.assign(this, { r: { navigate: keep } });",
    "keep(this);",
    "const copy = { ...this }; keep(copy);",
    "const { r } = this; r.navigate = keep;",
    "const self = (): Page => this; self().r.navigate = keep;",
  ];
  const classes = escapes.map((escape, index) => `export class Page${index} { private r: Router; run(): void { ${escape} this.r.navigate([]); } }`);
  assert.deepEqual((await read(["import { Router } from '@angular/router';", "import { keep } from './keep';", ...classes])).receiverBindings, []);
  assert.deepEqual((await read(["import { Router } from '@angular/router';", "export class Page { private r: Router; run(): Page { this.r.navigate([]); return this; } }"])).receiverBindings, []);
});

test("a local every store fills with one private field of this is held by the field's annotation", async () => {
  assert.deepEqual((await read([
    "export class Page {",
    "  private handler: ErrorHandler;",
    "  run(): void {",
    "    const local = this.handler;",
    "    local.handle();",
    "    this.handler.reset();",
    "  }",
    "}",
  ])).receiverBindings, [
    { line: 5, column: 5, receiver: "local", member: "handle", holds: { kind: "annotated", type: "ErrorHandler", line: 2, column: 20 } },
  ]);
});

test("a copy of a protected field, of two fields, of a field copied elsewhere too, or one the local passes on, holds no annotation", async () => {
  for (const lines of [
    ["  protected handler: ErrorHandler;", "  run(): void { const local = this.handler; local.handle(); }"],
    ["  private handler: ErrorHandler;", "  private other: ErrorHandler;", "  run(flag: boolean): void { let local = this.handler; if (flag) local = this.other; local.handle(); }"],
    ["  private handler: ErrorHandler;", "  run(): void { const local = this.handler; const again = this.handler; local.handle(); again.handle(); }"],
    ["  private handler: ErrorHandler;", "  run(): void { const local = this.handler; keep(local); local.handle(); }"],
  ]) assert.deepEqual((await read(["export class Page {", ...lines, "}"])).receiverBindings.filter(({ receiver }) => receiver === "local"), [], lines.at(-1));
});

test("arrows and function expressions are function values, each whole; a method or a function declaration is not", async () => {
  const values = (await read([
    "class A {",
    "  run() { const f = () => go(); call(function named() { go(); }); }",
    "}",
    "function top() {}",
  ])).functionValues;
  assert.deepEqual(values.map(({ start, end }) => [start.line, start.column, end.line, end.column]), [[2, 20, 2, 30], [2, 37, 2, 63]]);
});

test("directly invoked function values execute in their enclosing body while other values remain deferred", async () => {
  const result = await read([
    "function run() {",
    "  ((() => immediateArrow()))();",
    "  (function () { immediateFunction(); })();",
    "  const stored = () => storedCall();",
    "  pass(() => passedCall());",
    "  (() => { const nested = () => nestedCall(); })();",
    "  (function* () { generatorCall(); })();",
    "  (async () => asyncCall())();",
    "}",
  ]);
  const owner = (name: string) => result.calls!.find((call) => call.callee === name)!.owners.at(-1)?.runsInEnclosingBody;
  assert.deepEqual([owner("immediateArrow"), owner("immediateFunction"), owner("storedCall"), owner("passedCall"), owner("nestedCall"), owner("generatorCall"), owner("asyncCall")], [true, true, undefined, undefined, undefined, undefined, undefined]);
  assert.deepEqual(result.functionValues.map(({ start }) => start.line), [4, 5, 6, 7, 8]);
});

test("given derived facts, the member names a file declares are derived once by its content across readers, and answer what they answer without facts", async () => {
  const kept = new Map<string, string>();
  const derived: string[] = [];
  const facts: DerivedFacts = {
    ofFile(slot, file, derive) {
      const key = JSON.stringify([slot, file.path, file.content]);
      if (!kept.has(key)) {
        derived.push(`${slot} ${file.path}`);
        kept.set(key, JSON.stringify(derive()));
      }
      return JSON.parse(kept.get(key)!);
    },
    ofInputs: (_slot, _inputs, derive) => derive(),
    ofReads: (_slot, _subject, _answerNow, derive) => derive(() => undefined),
    fingerprint: (inputs) => JSON.stringify(inputs),
    drain: () => ({ hits: 0, misses: 0, diskHits: 0, admitted: 0, admittedBytes: 0, evicted: 0, skipped: 0, factBytes: 0, retainedBytes: 0 }),
  };
  const file = { path: "src/a.ts", content: ["const fn = () => 1;", "export function run(list: Repo[]): void {", "  fn.call(undefined);", "  list.save();", "}"].join("\n") };
  const alone = await createTypeScriptMemberNames().memberNames(file);

  const first = await createTypeScriptMemberNames().memberNames(file, facts);
  const again = await createTypeScriptMemberNames().memberNames({ ...file }, facts);

  assert.ok(alone.functionValueCalls.length > 0 && alone.receiverBindings.length > 0);
  assert.deepEqual(derived, ["ts-member-names src/a.ts"]);
  assert.equal(JSON.stringify(first), JSON.stringify(alone));
  assert.equal(JSON.stringify(again), JSON.stringify(alone));
});

test("nested literals retain the nearest named syntax ancestor across anonymous arguments", async () => {
  const answer = await read(["function outer() {", "  take({ child: { run() {} } });", "}", "function top() {}"]);
  const child = answer.declarations.find(({ name }) => name === "child")!;
  assert.deepEqual(child.container, { line: 1, column: 0 });
});

test("a parameter property is a member of its class that spans its name and type, so its default stays with the constructor that runs it", async () => {
  const { declarations } = await read(["class Shop {", "  constructor(@Tag() private readonly size: number = make(), plain = 1) {}", "}"]);

  assert.deepEqual(declarations.filter(({ kind }) => kind === "property").map(({ name, span, container }) => [name, span, container]), [
    ["size", { start: { line: 2, column: 38 }, end: { line: 2, column: 50 } }, { line: 1, column: 0 }],
  ]);
});

test("syntax distinguishes file declarations, class fields, and anonymous ancestry without a named parent", async () => {
  const answer = await read(["function top() {}", "class Box { field = { run() {} }; }", "take({ lost() {} });"]);
  const placement = (name: string) => answer.declarations.find((node) => node.name === name)?.placement;
  assert.deepEqual(placement("top"), { kind: "file" });
  assert.deepEqual(placement("field"), { kind: "nested", container: { line: 2, column: 0 } });
  assert.deepEqual(placement("run"), { kind: "nested", container: { line: 2, column: 12 } });
  assert.deepEqual(placement("lost"), { kind: "unplaced", at: { line: 3, column: 5 } });
});
