import { strict as assert } from "node:assert";
import { test } from "node:test";
import { FUNCTION_VALUE_AWAITS_JDK, SCHEMA, type Cut, type Fact, type WalkBounds } from "../../core/domain/shared/fact.ts";
import { present as consequences } from "./families/consequences.ts";
import { present as decisions } from "./families/decisions.ts";
import { present as entrypoints } from "./families/entrypoints.ts";
import { present as impact, presentWorkspace as workspaceImpact } from "./families/impact.ts";
import { present as importers } from "./families/importers.ts";
import { present as outline } from "./families/outline.ts";
import { present as trace } from "./families/trace.ts";
import { present as workspace } from "./families/workspace.ts";
import { nextSteps } from "./next-steps.ts";

const base = { schema: SCHEMA, snapshot: { repo: "shop", kind: "sha" as const, sha: "a".repeat(40) }, producer: { name: "ye-ast", version: "1" }, evidence: [] };
const inputs = (walk?: WalkBounds) => ({ trust: "untrusted" as const, scope: "s", declaredScope: { languages: [], frameworks: [], include: [], exclude: [] }, content: "c", config: "c", declaredConfig: walk === undefined ? {} : { walk }, engines: {} });
const partial = (cuts: readonly [Cut, ...Cut[]], walk?: WalkBounds): Fact<unknown> => ({ ...base, inputs: inputs(walk), status: "partial", cuts, value: null });
const cut = (kind: Cut["kind"], limit?: number, extra: Partial<Cut> = {}): Cut => ({ kind, at: ["a.ts::a"], reason: "depth", reach: { kind: "anything" }, ...(limit === undefined ? {} : { limit }), ...extra });
const stepsOf = (...args: Parameters<typeof nextSteps>) => nextSteps(args[0], args[1]).map(({ cause, step }) => `${cause}: ${step}`);

test("a depth or hub cut names its budget field only when the request recorded that very bound, and an expansion budget is never named", () => {
  const cuts = [cut("depth", 2), cut("hub", 40), cut("caller-budget", 9)] as const;
  const named = stepsOf([partial(cuts, { depth: 2, hubFanIn: 40, expansions: 9 })]);
  assert.equal(named.length, 2);
  assert.match(named[0]!, /budget\.depth 2: .*budget\.depth/);
  assert.match(named[1]!, /budget\.hubFanIn 40: .*budget\.hubFanIn/);
  assert.deepEqual(stepsOf([partial(cuts, { depth: 3, hubFanIn: 41 })]), []);
  assert.deepEqual(stepsOf([partial(cuts)]), []);
});

test("one cause is stated once, however many cuts and reads of the answer share it, and two bounds of one kind stay apart", () => {
  const walked = (depth: number) => partial([cut("depth", depth), cut("depth", depth, { at: ["b.ts::b"] })], { depth });
  assert.equal(stepsOf([walked(2), walked(2)]).length, 1);
  assert.equal(stepsOf([walked(2), walked(3)]).length, 2);
});

test("a query a deadline stopped asks for a narrower one, whether it left cuts or no value", () => {
  const unknown = (reason: "deadline" | "index-unavailable"): Fact<unknown> => ({ ...base, inputs: inputs(), status: "unknown", reason });
  const [stopped] = stepsOf([unknown("deadline")]);
  assert.match(stopped!, /^deadline: .*narrower/);
  assert.deepEqual(stepsOf([partial([cut("deadline")])]), [stopped]);
  assert.deepEqual(stepsOf([unknown("index-unavailable")]), []);
});

test("a declared JDK is advised only for a port whose one implementation waits for it", () => {
  const port = (at: string[], cause: string) => partial([cut("unresolved-link", undefined, { at, cause: [cause] })]);
  const awaiting = `src/A.java:3 ${FUNCTION_VALUE_AWAITS_JDK}`;
  assert.match(stepsOf([port(["src/P.java:1 save", "src/A.java:9"], awaiting)])[0]!, /--jdk/);
  assert.deepEqual(stepsOf([port(["src/P.java:1 save", "src/A.java:9", "src/B.java:9"], awaiting)]), []);
  assert.deepEqual(stepsOf([port(["src/P.java:1 save", "src/A.java:9"], "src/A.java:3 lambda")]), []);
});

test("a declared install is advised once, where a call of a TypeScript source or a template is open for want of a type and none is declared", () => {
  const call = (place: string, extra: Partial<Cut> = {}): Cut => cut("unresolved-link", undefined, { at: [place], reason: "callee-unknown", subReason: "receiver-outside", reach: { kind: "call-at", place }, ...extra });
  const plan = (place: string, extra: Partial<Cut> = {}): Cut => { const { subReason: _none, ...open } = call(place, { reason: "page-unplanned" }); return { ...open, ...extra }; };
  const advice = stepsOf([partial([call("src/a.ts:3 form.get"), plan("src/a.html:4 rows")])]);
  assert.equal(advice.length, 1);
  assert.match(advice[0]!, /--node-modules/);
  assert.equal(stepsOf([partial([plan("src/a.html:4 rows")])]).length, 1);
  const settledOtherwise = [plan("src/a.html:4"), call("src/A.java:3 list.get"), plan("src/a.html:4 row.get", { subReason: "template-local" }), call("src/a.ts:3 (f)", { subReason: "callee-computed" }), plan("src/a.ts:3 run", { reason: "function-value", cause: ["src/b.ts:4 reassignment"] })];
  for (const each of settledOtherwise) assert.deepEqual(stepsOf([partial([each])]), [], each.at[0]);
  assert.deepEqual(stepsOf([partial([call("src/a.ts:3 form.get"), cut("build-output", undefined, { at: ["node_modules"], reason: "version-mismatch" })])]), []);
  const declared = partial([call("src/a.ts:3 form.get")]);
  assert.deepEqual(stepsOf([{ ...declared, inputs: { ...declared.inputs, buildOutputs: [{ kind: "node-modules", at: "", verified: true, digest: "d" }] } }]), []);
});

test("unserved names point to the decisions tool, and an undeclared workspace to the argument that declares it", () => {
  const complete: Fact<unknown> = { ...base, inputs: inputs(), status: "complete", value: null };
  assert.match(stepsOf([complete], { unserved: true })[0]!, /ye_ast_decisions/);
  assert.match(stepsOf([complete], { workspace: { source: "none", argument: "workspace.repos" } })[0]!, /pass workspace\.repos,.*--workspace/);
  assert.deepEqual(stepsOf([complete], { workspace: { source: "request", argument: "repos" } }), []);
  assert.deepEqual(stepsOf([complete]), []);
});

test("every family says what lifts the gap of its own fact", () => {
  const stopped: Fact<never> = { ...base, inputs: inputs(), status: "unknown", reason: "deadline" };
  const expected = nextSteps([stopped]);
  assert.equal(expected.length, 1);
  for (const present of [consequences, decisions, entrypoints, impact, workspaceImpact, importers, outline, trace, workspace]) assert.deepEqual(present(stopped).next, expected);
});
