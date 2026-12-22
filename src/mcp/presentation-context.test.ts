import { test } from "node:test";
import assert from "node:assert/strict";
import { cutRowLabel, renderFactNarrowing, renderFactStatus, snapshotLine } from "./presentation-context.ts";
import * as render from "./render.ts";
import type { Cut, Fact } from "../core/domain/shared/fact.ts";

const base = { schema: "0.12.0", snapshot: { repo: "shop", kind: "sha", sha: "a".repeat(40) }, producer: { name: "ye-ast", version: "1" }, inputs: { trust: "untrusted", scope: "s", declaredScope: { languages: ["typescript"], frameworks: [], include: ["src/**"], exclude: [] }, content: "c", config: "k", declaredConfig: {changed:["src/a.ts"]}, engines: {} }, evidence: [] } as const;

test("seven ordinary tool families retain unknown context in both text modes", () => {
  const fact = { ...base, status: "unknown", reason: "index-unavailable" } as Fact<never>;
  const renderers = [render.renderEntrypointMap, render.renderImpact, render.renderImporters, render.renderOutline, render.renderWorkspace, render.renderDecisions, render.renderWorkspaceImpact];
  for (const renderer of renderers) for (const mode of ["summary", "details"] as const) {
    const text = renderer(fact, mode);
    assert.ok(text.includes("status: unknown (index-unavailable)"));
    assert.ok(text.includes("declared scope: languages typescript"));
    assert.ok(text.includes("include src/**"));
    assert.ok(text.includes("change: only paths matching src/a.ts"));
    assert.ok(text.includes("snapshot: shop @ " + "a".repeat(40)));
  }
});
test("complete, partial and live headers retain uncertainty and snapshot identity", () => {
  const live = {...base, snapshot:{repo:"shop",kind:"live",head:"h",stateId:"state"},status:"partial",value:null,cuts:[{kind:"depth",at:["a"],limit:1,reason:"depth",reach:{kind:"anything"}}]} as Fact<null>;
  assert.deepEqual(renderFactStatus(live), ["status: partial (cuts: 1 depth)"]);
  assert.equal(snapshotLine(live.snapshot), "snapshot: shop live @ h (state)");
  assert.deepEqual(renderFactStatus({...base,status:"complete",value:null}), ["status: complete"]);
});
test("a fact that read a declared build output says so in its header, and whether the snapshot's lockfile verified it", () => {
  const read = (verified: boolean) => ({ ...base, inputs: { ...base.inputs, buildOutputs: [{ kind: "node-modules", at: "web", verified, digest: "d" }] }, status: "complete", value: null }) as Fact<null>;
  assert.ok(renderFactNarrowing(read(false)).includes("build output: web/node_modules, unverified (no lockfile at the snapshot)"));
  assert.ok(renderFactNarrowing(read(true)).includes("build output: web/node_modules, verified by the snapshot's lockfile"));
  assert.equal(renderFactNarrowing({ ...base, status: "complete", value: null } as Fact<null>).some((line) => line.startsWith("build output")), false);
});

test("a partial scope selection is presented without changing the fact status", () => {
  const fact = { ...base, status: "complete", value: null, scopeSelection: { unmatchedIncludes: ["missing/**"], selectedFiles: 2 } } as Fact<null>;
  assert.deepEqual(renderFactStatus(fact), ["status: complete"]);
  assert.ok(renderFactNarrowing(fact).includes("scope: include missing/** selected no path (the rest selected 2 files)"));
});

test("a declared JDK in a header is stated as unverified with the release of its signatures, not as a missing lockfile", () => {
  const fact = { ...base, inputs: { ...base.inputs, buildOutputs: [{ kind: "jdk", at: "", verified: false, digest: "d", jdk: { version: "25.0.5", feature: 25, basis: "declared-jdk" } }] }, status: "complete", value: null } as Fact<null>;
  assert.ok(renderFactNarrowing(fact).includes("build output: ., declared JDK 25.0.5 (library signatures at release 25), unverified"));
});

test("a call cut's row label states its kind, reason and the cause the binder established", () => {
  const cut = (subReason?: Cut["subReason"]): Cut => ({ kind: "unresolved-link", at: ["src/a.ts:3 port.save"], reason: "receiver-unproven", ...(subReason === undefined ? {} : { subReason }), reach: { kind: "call-at", place: "src/a.ts:3 port.save" } });

  assert.equal(cutRowLabel(cut("receiver-untyped")), "unresolved-link receiver-unproven (receiver-untyped)");
  assert.equal(cutRowLabel(cut("hierarchy-open")), "unresolved-link receiver-unproven (hierarchy-open)");
  assert.equal(cutRowLabel(cut()), "unresolved-link receiver-unproven");
});
