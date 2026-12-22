import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeclaredDeclaration } from "../../ports/declared-member-names.port.ts";
import { createDeclarationModel } from "./declaration-model.ts";
import { NOTHING_DECLARED } from "./edge-targets.ts";
import { fakeCodeGraph, fakeNode } from "./fake-code-graph.testing.ts";
import { signaturesOf, signHandler } from "./signatures.ts";

const signed = (name: string, signature: string | undefined, start: readonly [line: number, column: number], end: readonly [line: number, column: number]): DeclaredDeclaration => ({
  name, kind: "method", invoked: true, span: { start: { line: start[0], column: start[1] }, end: { line: end[0], column: end[1] } }, ...(signature === undefined ? {} : { signature }),
});

test("the signatures of declarations come from their own files alone and tell apart two overloads of one line", async () => {
  const nodes = [
    { ...fakeNode("text", "method", "src/A.java", 3, 3, "put"), startColumn: 2, endColumn: 20 },
    { ...fakeNode("count", "method", "src/A.java", 3, 3, "put"), startColumn: 22, endColumn: 40 },
    { ...fakeNode("bare", "method", "src/B.java", 1, 1), startColumn: 0, endColumn: 9 },
  ];
  const store = fakeCodeGraph(nodes, []);
  const written: Readonly<Record<string, readonly DeclaredDeclaration[]>> = { "src/A.java": [signed("put", "put(String text)", [3, 2], [3, 20]), signed("put", "put(int count)", [3, 22], [3, 40])], "src/B.java": [signed("bare", undefined, [1, 0], [1, 9])] };
  const read: string[] = [];
  const model = createDeclarationModel({ store, declarationsIn: async (file) => (read.push(file), written[file] ?? []) });
  const symbols = store.symbolsInFiles(["src/A.java", "src/B.java"]);
  const asked = ["text", "count", "bare"].map((id) => symbols.find((symbol) => symbol.id === id)!);

  const signatureOf = await signaturesOf(model, asked);

  assert.deepEqual(asked.map((symbol) => signatureOf(symbol)), [{ signature: "put(String text)" }, { signature: "put(int count)" }, {}]);
  assert.deepEqual(read, ["src/A.java", "src/B.java"]);
});

test("a handler takes the signature of the one declaration of its simple name around its line, and none where several or no declaration is", async () => {
  const declarations = [
    signed("Orders", "public Orders", [1, 0], [20, 1]), signed("Orders", "Orders(Store store)", [3, 2], [4, 3]),
    signed("list", "list()", [6, 2], [8, 3]), signed("list", "list(int page)", [10, 2], [12, 3]),
    signed("put", "put(int a)", [14, 2], [14, 20]), signed("put", "put(String a)", [14, 22], [14, 40]),
    signed("bare", undefined, [16, 2], [16, 20]),
  ];
  const at = (symbol: string, line: number) => signHandler({ path: "src/Orders.java", symbol, line }, async () => ({ ...NOTHING_DECLARED, declarations }));

  assert.deepEqual(await at("shop.Orders.list", 10), { path: "src/Orders.java", symbol: "shop.Orders.list", line: 10, signature: "list(int page)" });
  assert.equal((await at("shop.Orders", 1)).signature, "public Orders");
  for (const [symbol, line] of [["Orders.put", 14], ["Orders.show", 6], ["Orders.bare", 16]] as const) assert.deepEqual(await at(symbol, line), { path: "src/Orders.java", symbol, line }, symbol);
});
