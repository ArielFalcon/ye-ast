import assert from "node:assert/strict";
import test from "node:test";
import { ELEMENT_ENTRY_FORMS } from "./change.ts";
import { formatHypothesis, parseHypothesis, type HypothesisInput } from "./hypothesis.ts";

function input(overrides: Partial<HypothesisInput> = {}): HypothesisInput {
  return { method: "get", path: "/api/owners/{id}", target: "response", property: "[].owner.name", change: "nullable", ...overrides };
}

test("a hypothesis is normalized: the verb in capitals and the property as an access path", () => {
  const parsed = parseHypothesis(input());
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, { method: "GET", path: "/api/owners/{id}", target: "response", property: ["[]", "owner", "name"], change: { entries: ["nullable"], introduced: ["null"], alwaysAbsent: false } });
  assert.equal(formatHypothesis(parsed.value), "GET /api/owners/{id} response [].owner.name nullable");
});

test("input the slice does not support or that contradicts itself is refused with a typed reason", () => {
  const refusal = (overrides: Partial<HypothesisInput>) => {
    const parsed = parseHypothesis(input(overrides));
    return parsed.ok ? undefined : parsed.fault.kind;
  };
  assert.equal(refusal({ method: "FETCH" }), "invalid-method");
  assert.equal(refusal({ path: "api/owners" }), "invalid-path");
  assert.equal(refusal({ target: "headers" }), "unsupported-target");
  assert.equal(refusal({ change: "renamed" }), "unsupported-change");
  assert.equal(refusal({ change: { type: "date" } }), "unsupported-change");
  assert.equal(refusal({ change: { renamed: "owner.name" } }), "unsupported-change");
  assert.equal(refusal({ change: { renamed: "fullName", type: "string" } }), "unsupported-change");
  assert.equal(refusal({ change: [] }), "unsupported-change");
  assert.equal(refusal({ property: "a..b" }), "invalid-property");
  assert.equal(refusal({ property: "" }), "invalid-property");
});

test("an element of an array changes its value, never its place, and only of a response", () => {
  const read = (overrides: Partial<HypothesisInput>) => {
    const parsed = parseHypothesis(input({ property: "owners[]", ...overrides }));
    return parsed.ok ? formatHypothesis(parsed.value) : parsed.fault.kind;
  };
  assert.equal(read({ change: "nullable" }), "GET /api/owners/{id} response owners[] nullable");
  assert.equal(read({ property: "[]", change: [{ type: "string" }, { meaning: "a code" }] }), 'GET /api/owners/{id} response [] [{"type":"string"},{"meaning":"a code"}]');
  for (const change of ["removed", "optional", { renamed: "people" }, { wrapped: "value" }, ["nullable", "optional"]]) assert.equal(read({ change }), "element-is-not-a-property", JSON.stringify(change));
  assert.equal(read({ target: "request", change: "non-nullable" }), "element-is-not-a-property");
  assert.deepEqual(ELEMENT_ENTRY_FORMS, ["nullable", "{type}", "{values}", "{meaning}"]);
});

test("a request hypothesis states a rejection, and the response kinds are refused for it", () => {
  const parsed = parseHypothesis(input({ method: "post", target: "request", property: "id", change: "non-nullable" }));
  assert.ok(parsed.ok && parsed.value.target === "request");
  assert.deepEqual(parsed.value.change.entries, ["non-nullable"]);
  assert.equal(parsed.value.change.rejected.null, true);
  assert.equal(formatHypothesis(parsed.value), "POST /api/owners/{id} request id non-nullable");
  const refused = parseHypothesis(input({ target: "request", change: "nullable" }));
  assert.ok(!refused.ok);
  assert.equal(refused.fault.kind, "unsupported-change");
  const contradictory = parseHypothesis(input({ target: "request", change: [{ type: "string" }, { type: "number" }] }));
  assert.ok(!contradictory.ok);
  assert.equal(contradictory.fault.kind, "contradictory-change");
});

test("a combined change is normalized once: each entry once, in a fixed order, with the values they introduce united", () => {
  const parsed = parseHypothesis(input({ change: ["optional", "nullable", "optional"] }));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value.change, { entries: ["nullable", "optional"], introduced: ["null", "undefined"], alwaysAbsent: false });
  assert.equal(formatHypothesis(parsed.value), 'GET /api/owners/{id} response [].owner.name ["nullable","optional"]');
});

test("a rename is always absent and moves the property: its last segment takes the new name", () => {
  const parsed = parseHypothesis(input({ change: { renamed: "fullName" } }));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value.change, { entries: [{ renamed: "fullName" }], introduced: ["undefined"], alwaysAbsent: true, renamedTo: ["[]", "owner", "fullName"] });
});

test("a change that contradicts itself is refused, and a repeated entry is no contradiction", () => {
  const refusal = (change: HypothesisInput["change"]) => {
    const parsed = parseHypothesis(input({ change }));
    return parsed.ok ? undefined : parsed.fault.kind;
  };
  assert.equal(refusal(["removed", "nullable"]), "contradictory-change");
  assert.equal(refusal(["optional", { renamed: "fullName" }]), "contradictory-change");
  assert.equal(refusal([{ renamed: "fullName" }, { renamed: "label" }]), "contradictory-change");
  assert.equal(refusal(["removed", "removed"]), undefined);
});
