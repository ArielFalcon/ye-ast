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
    [7, "this.client", "send", { kind: "outside", type: "net-kit#Client" }],
    [8, "this.params", "append", { kind: "outside", type: "net-kit#Params" }],
    [9, "names", "get", { kind: "outside", type: "Map" }],
    [10, "[1, 2]", "includes", { kind: "outside", type: "Array", exact: true }],
    [11, "loadNames()", "join", { kind: "outside", type: "Array" }],
    [12, "loadOrder()", "total", { kind: "unproven", candidates }],
    [14, "order", "total", { kind: "unproven", candidates }],
    [15, "new Params()", "append", { kind: "outside", type: "net-kit#Params", exact: true }],
    [16, "(raw as Client)", "send", { kind: "unknown", reason: "capability-absent" }],
  ] as const) assert.deepEqual(await read(sources, line, spelled, member), answer, spelled);
});
test("a structural repository class offers no candidate", async () => {
  const structural = sources.map((file) => file.path === "src/order.ts" ? { ...file, content: file.content.replace("#id = 1", "id = 1").replace("this.#id", "this.id") } : file);
  assert.deepEqual(await read(structural, 12, "loadOrder()", "total"), { kind: "unknown", reason: "capability-absent" });
});
test("a value written through keeps its declared type but loses exactness", async () => {
  const input = [...sources.slice(0, 2), source("src/use.ts", 'import { Params } from "net-kit";', "function run() {", " const p = new Params();", " p.append = () => {};", " p.append();", "}")];
  assert.deepEqual(await read(input, 5, "p", "append"), { kind: "outside", type: "net-kit#Params" });
});

test("unproven heritage prevents nominal candidates throughout the snapshot", async () => {
  assert.deepEqual(await read([...sources, source("src/open.ts", "class Open extends factory() {}")], 12, "loadOrder()", "total"), { kind: "unknown", reason: "capability-absent" });
});

test("value receivers preserve nullable annotations and refuse assertions, unions and destructuring", async () => {
  const lines = ['import { Params } from "net-kit";', "function run(p: Params | null, mixed: Params | string, raw: unknown, { slot }: { slot: Params }) {", " p!.append();", " (raw as Params).append();", " mixed.append();", " slot.append();", "}"];
  const input = [...sources.slice(0, 2), source("src/use.ts", ...lines)];
  assert.deepEqual(await read(input, 3, "p!", "append"), { kind: "outside", type: "net-kit#Params" });
  for (const [line, spelled] of [[4, "(raw"], [5, "mixed"], [6, "slot"]] as const) assert.deepEqual(await read(input, line, spelled, "append"), { kind: "unknown", reason: "capability-absent" });
});
