import { test } from "node:test";
import assert from "node:assert/strict";
import { createImportOrigins } from "./import-origins.adapter.ts";
import type { SourceFile } from "../../ports/source-file.port.ts";

const source = (path: string, ...lines: string[]): SourceFile => ({ path, content: lines.join("\n") });
const sources = [
  source("package.json", JSON.stringify({ dependencies: { "net-kit": "1.0.0" } })),
  source("src/order.ts", "export class Order {", " #id = 1;", " total(): number { return this.#id; }", "}", "export function loadOrder(): Order { return new Order(); }", "export function loadNames(): string[] { return []; }"),
  source("src/use.ts", 'import { Client, Params } from "net-kit";', 'import { loadOrder, loadNames } from "./order";', "export class Service {", " client: Client;", " params = new Params();", " run(names: Map<string, number>, raw: unknown): void {", " this.client.send();", " this.params.append();", " names.get(1);", " [1, 2].includes(1);", " loadNames().join();", " loadOrder().total();", " const order = loadOrder();", " order.total();", " new Params().append();", " (raw as Client).send();", " }", "}"),
];
function read(input: readonly SourceFile[], line: number, spelled: string, member: string) {
  const file = input[2]!;
  return createImportOrigins(input).receiverMethods([{ file: file.path, line, column: file.content.split("\n")[line - 1]!.indexOf(spelled) + 1, member }]).then(([answer]) => answer);
}
test("a receiver is typed by its value, then its declared type, and an assertion types nothing", async () => {
  const candidates = [{ file: "src/order.ts", start: 3, nameLine: 3 }];
  for (const [line, spelled, member, answer] of [
    [7, "this.client", "send", { kind: "outside", type: "net-kit#Client", module: "net-kit", noFunctionValue: true }],
    [8, "this.params", "append", { kind: "outside", type: "net-kit#Params", module: "net-kit", noFunctionValue: true }],
    [9, "names", "get", { kind: "outside", type: "Map", global: true, noFunctionValue: true }],
    [10, "[1, 2]", "includes", { kind: "outside", type: "Array", global: true, noFunctionValue: true, exact: true }],
    [11, "loadNames()", "join", { kind: "outside", type: "Array", global: true, noFunctionValue: true }],
    [12, "loadOrder()", "total", { kind: "unproven", candidates }],
    [14, "order", "total", { kind: "unproven", candidates }],
    [15, "new Params()", "append", { kind: "outside", type: "net-kit#Params", module: "net-kit", noFunctionValue: true, exact: true }],
    [16, "(raw as Client)", "send", { kind: "unknown" }],
  ] as const) assert.deepEqual(await read(sources, line, spelled, member), answer, spelled);
});
test("a structural repository class offers no candidate", async () => {
  const structural = sources.map((file) => file.path === "src/order.ts" ? { ...file, content: file.content.replace("#id = 1", "id = 1").replace("this.#id", "this.id") } : file);
  assert.deepEqual(await read(structural, 12, "loadOrder()", "total"), { kind: "unknown" });
});
test("function invocation members cannot exclude function values", async () => {
  const input = [...sources.slice(0, 2), source("src/use.ts", "function run(fn: Function) {", " fn.call(null);", " fn.apply(null);", " fn.bind(null);", "}")];
  for (const [line, member] of [[2, "call"], [3, "apply"], [4, "bind"]] as const) assert.deepEqual(await read(input, line, "fn", member), { kind: "outside", type: "Function", global: true });
});
test("a value written through keeps its declared type but loses exactness", async () => {
  const input = [...sources.slice(0, 2), source("src/use.ts", 'import { Params } from "net-kit";', "function run() {", " const p = new Params();", " p.append = () => {};", " p.append();", "}")];
  assert.deepEqual(await read(input, 5, "p", "append"), { kind: "outside", type: "net-kit#Params", module: "net-kit", noFunctionValue: true });
});

test("a local constructed value is exact unless its member is written through", async () => {
  const input = [...sources.slice(0, 2), source("src/use.ts", "function run() {", " const cache = new Map();", " cache.get(1);", "}")];
  assert.deepEqual(await read(input, 3, "cache", "get"), { kind: "outside", type: "Map", global: true, noFunctionValue: true, exact: true });
  const patched = [...sources.slice(0, 2), source("src/use.ts", "function run() {", " const cache = new Map();", " cache.get = other;", " cache.get(1);", "}")];
  assert.deepEqual(await read(patched, 4, "cache", "get"), { kind: "outside", type: "Map", global: true, noFunctionValue: true });
});

test("a primitive is a value of the library's own; the object type of its name, and one whose member the repository may replace, are not", async () => {
  const lines = ["function text(): string { return \"\"; }", "function run(s: string, n: string | null, o: String, d: number, r: RegExp) {", " s.trim();", " n!.trim();", " text().trim();", " `${s}!`.trim();", " d.toFixed();", " o.trim();", " r.test(s);", " [s].join();", "}"];
  const holds = async (line: number, spelled: string, member: string, extra: readonly SourceFile[] = []) => {
    const answer = await read([...sources.slice(0, 2), source("src/use.ts", ...lines), ...extra], line, spelled, member);
    return answer?.kind === "outside" ? answer.holds : answer?.kind;
  };
  for (const [line, spelled, member] of [[3, "s.", "trim"], [4, "n!", "trim"], [5, "text()", "trim"], [6, "`", "trim"], [7, "d.", "toFixed"]] as const) assert.equal(await holds(line, spelled, member), "library", spelled);
  for (const [line, spelled, member] of [[8, "o.", "trim"], [9, "r.", "test"], [10, "[s]", "join"]] as const) assert.equal(await holds(line, spelled, member), undefined, spelled);
  assert.equal(await holds(3, "s.", "trim", [source("src/polyfill.ts", "String.prototype.trim = function trim() { return \"\"; };", "export {};")]), undefined);
  assert.equal(await holds(3, "s.", "trim", [source("src/global.ts", "declare global { interface String { trim(): string } }", "export {};")]), undefined);
  assert.equal(await holds(3, "s.", "trim", [source("src/polyfill.ts", "String.prototype.at = function at() { return \"\"; };", "export {};")]), "library");
});

test("a variable its initializer alone types holds a primitive only while nothing else is stored into it", async () => {
  const input = [...sources.slice(0, 2), source("src/use.ts", "function run(next: any) {", " let kept = 'a';", " let moved = 'a';", " moved = next;", " kept.trim();", " moved.trim();", "}")];
  const answers = [await read(input, 5, "kept.", "trim"), await read(input, 6, "moved.", "trim")];
  assert.deepEqual(answers.map((answer) => (answer?.kind === "outside" ? answer.holds : answer?.kind)), ["library", undefined]);
});

test("a framework value is the library's own only where nothing stores another into its declaration", async () => {
  const cells = { runOf: () => undefined, projections: new Set<string>(), typeOf: ({ module }: { module: string }) => module === "view-kit" ? { name: "Cell", members: new Set(["set"]), callable: true } : undefined };
  const lines = ['import { cell } from "view-kit";', "const top = cell(0);", "let loose = cell(0);", "class Panel {", " readonly fixed = cell(0);", " private own = cell(0);", " open = cell(0);", " readonly late = cell(0);", " private moved = cell(0);", " constructor(other: any) { this.late = other; }", " run(next: any) {", "  this.moved = next;", "  top.set(1);", "  loose.set(1);", "  this.fixed.set(1);", "  this.own.set(1);", "  this.open.set(1);", "  this.late.set(1);", "  this.moved.set(1);", " }", "}"];
  const input = [source("package.json", JSON.stringify({ dependencies: { "view-kit": "1.0.0" } })), source("src/panel.ts", ...lines)];
  const calls = lines.flatMap((text, index) => (text.includes(".set(1)") ? [{ spelled: text.trim().split(".set")[0]!, site: { file: "src/panel.ts", line: index + 1, column: 3, member: "set" } }] : []));
  const answers = await createImportOrigins(input, { cells }).receiverMethods(calls.map(({ site }) => site));
  assert.deepEqual(calls.map(({ spelled }, index) => { const answer = answers[index]!; return [spelled, answer.kind === "outside" ? answer.holds : answer.kind]; }), [["top", "library"], ["loose", undefined], ["this.fixed", "library"], ["this.own", "library"], ["this.open", undefined], ["this.late", undefined], ["this.moved", undefined]]);
});

test("unproven heritage prevents nominal candidates throughout the snapshot", async () => {
  assert.deepEqual(await read([...sources, source("src/open.ts", "class Open extends factory() {}")], 12, "loadOrder()", "total"), { kind: "unknown" });
});

test("value receivers preserve nullable annotations and refuse assertions, unions and destructuring", async () => {
  const lines = ['import { Params } from "net-kit";', "function run(p: Params | null, mixed: Params | string, raw: unknown, { slot }: { slot: Params }) {", " p!.append();", " (raw as Params).append();", " mixed.append();", " slot.append();", "}"];
  const input = [...sources.slice(0, 2), source("src/use.ts", ...lines)];
  assert.deepEqual(await read(input, 3, "p!", "append"), { kind: "outside", type: "net-kit#Params", module: "net-kit", noFunctionValue: true });
  for (const [line, spelled] of [[4, "(raw"], [5, "mixed"], [6, "slot"]] as const) assert.deepEqual(await read(input, line, spelled, "append"), { kind: "unknown" });
});

test("a member of a value a framework factory returned is the framework's", async () => {
  const cells = { runOf: () => undefined, projections: new Set<string>(), typeOf: ({ module, path }: { module: string; path: readonly string[] }) => module === "view-kit" && path.join(".") === "cell" ? { name: "Cell", members: new Set(["set"]), callable: true } : undefined };
  const input = [source("package.json", JSON.stringify({ dependencies: { "view-kit": "1.0.0" } })), source("src/panel.ts", 'import { cell } from "view-kit";', "export class Panel {", " count = cell(0);", " run() {", " this.count.set(1);", " this.count.reset();", " }", "}")];
  const sites = [{ file: "src/panel.ts", line: 5, column: 2, member: "set" }, { file: "src/panel.ts", line: 6, column: 2, member: "reset" }];
  assert.deepEqual(await createImportOrigins(input, { cells }).receiverMethods(sites), [{ kind: "outside", type: "view-kit#Cell", module: "view-kit", noFunctionValue: true }, { kind: "unknown" }]);
  assert.deepEqual(await createImportOrigins(input).receiverMethods(sites), sites.map(() => ({ kind: "unknown" })));
});

test("cell factories preserve namespace paths and refuse shadowed or replaced imports", async () => {
  const cells = { runOf: () => undefined, projections: new Set<string>(), typeOf: ({ module, path }: { module: string; path: readonly string[] }) => module === "view-kit/sub" && path.join(".") === "cell.required" ? { name: "Cell", members: new Set(["set"]), callable: true } : undefined };
  const manifest = source("package.json", JSON.stringify({ dependencies: { "view-kit": "1.0.0" } }));
  const body = "class Panel { value = kit.cell.required(); run() { this.value.set(); } }";
  const file = source("src/panel.ts", 'import * as kit from "view-kit/sub";', body);
  const site = { file: file.path, line: 2, column: body.indexOf("this.value") + 1, member: "set" };
  assert.deepEqual(await createImportOrigins([manifest, file], { cells }).receiverMethods([site]), [{ kind: "outside", type: "view-kit/sub#Cell", module: "view-kit/sub", noFunctionValue: true }]);
  const replaced = { ...file, content: file.content + "\nkit.cell = replacement;" };
  assert.deepEqual(await createImportOrigins([manifest, replaced], { cells }).receiverMethods([site]), [{ kind: "unknown" }]);
  const shadowed = { ...file, content: file.content + "\nconst kit = local;" };
  assert.deepEqual(await createImportOrigins([manifest, shadowed], { cells }).receiverMethods([site]), [{ kind: "unknown" }]);
});

test("nominal candidates include ancestors and descendants but exclude sibling classes", async () => {
  const hierarchy = source("src/order.ts", "class Parent {", " total(): number { return 0; }", "}", "class Sibling extends Parent {", " total(): number { return 1; }", "}", "export class Order extends Parent { #id = 1; }", "class Child extends Order {", " total(): number { return 2; }", "}", "export function loadOrder(): Order { return new Order(); }");
  assert.deepEqual(await read([sources[0]!, hierarchy, sources[2]!], 12, "loadOrder()", "total"), { kind: "unproven", candidates: [{ file: "src/order.ts", start: 2, nameLine: 2 }, { file: "src/order.ts", start: 9, nameLine: 9 }] });
});
