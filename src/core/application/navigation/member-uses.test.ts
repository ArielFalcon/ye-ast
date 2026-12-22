import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeCodeGraph, fakeNode } from "./fake-code-graph.testing.ts";
import type { MemberUses } from "../../ports/import-origins.port.ts";
import { createGraphNavigation } from "./graph-navigation.ts";
import { createMemberUses } from "./member-uses.ts";

test("a use whose holder the index lacks is an open place, never dropped", async () => {
  const [type, member] = [fakeNode("C", "class", "src/c.ts", 1, 5), fakeNode("C.size", "property", "src/c.ts", 2, 2, "size")];
  const store = fakeCodeGraph([type, member], [{ from: "C", to: "C.size", kind: "contains" }]);
  const answer: MemberUses = { kind: "uses", uses: [{ file: "src/page.html", line: 3, column: 7, component: { path: "src/page.ts", symbol: "Page", line: 1 } }], open: [] };
  const reader = createMemberUses({ store, navigation: createGraphNavigation(store, () => false), origins: { memberUses: async () => [answer] }, places: async () => ({ members: [], places: [] }), templates: [], isNamed: () => true });

  const read = await reader.into(store.symbolsInFiles(["src/c.ts"]).filter(({ kind }) => kind === "property"));

  assert.deepEqual([[...read.held.values()], read.unsettled.map(({ file, line, name }) => `${file}:${line} ${name}`)], [[[]], ["src/page.html:3 size"]]);
});

test("a read on a value nothing types is open only for a member the request names, and a call there for any", async () => {
  const [type, member] = [fakeNode("C", "class", "src/c.ts", 1, 5), fakeNode("C.total", "method", "src/c.ts", 2, 2, "total")];
  const store = fakeCodeGraph([type, member], [{ from: "C", to: "C.total", kind: "contains" }]);
  const page = { path: "src/page.ts", symbol: "Page", line: 1 };
  const answer: MemberUses = { kind: "uses", uses: [], open: [{ file: "src/json.ts", line: 3, column: 7 }, { file: "src/page.html", line: 4, column: 7, component: page, called: true }] };
  const openTo = async (named: boolean) => {
    const reader = createMemberUses({ store, navigation: createGraphNavigation(store, () => false), origins: { memberUses: async () => [answer] }, places: async () => ({ members: [], places: [] }), templates: [], isNamed: () => named });
    return (await reader.into(store.symbolsInFiles(["src/c.ts"]).filter(({ kind }) => kind === "method"))).unsettled.map(({ file, line }) => `${file}:${line}`);
  };

  assert.deepEqual([await openTo(true), await openTo(false)], [["src/json.ts:3", "src/page.html:4"], ["src/page.html:4"]]);
});
