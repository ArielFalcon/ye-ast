import { test } from "node:test";
import assert from "node:assert/strict";
import { literalSelection } from "./presentation-guidance.ts";

test("literal selectors retain escaped coordinates and owner namespaces", () => {
  const select = {kind:"cut-places",owner:{kind:"section",repo:'a"b'},cutIndex:3} as const;
  assert.deepEqual(JSON.parse(literalSelection(select)), select);
});

test("selection guidance agrees with schema capabilities and actual recovery availability", async () => {
  const { canSelect } = await import("./presentation-guidance.ts");
  const select = {kind:"cut-places",owner:{kind:"section",repo:"r"},cutIndex:0} as const;
  assert.equal(canSelect({tool:"outline"}, select, true), false);
  assert.equal(canSelect({tool:"impact"}, select, false), false);
  assert.equal(canSelect({tool:"impact"}, select, true), true);
  assert.equal(canSelect({tool:"impact",recovery:{version:1,status:"unavailable",reason:"deadline"}},select,true),false);
});
