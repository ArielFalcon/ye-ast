import { strict as assert } from "node:assert";
import { test } from "node:test";
import { presentWorkspace } from "./families/impact.ts";
import { workspaceImpactFixture } from "./families/workspace-impact.fixtures.testing.ts";
import { assertDeterministic } from "./migration.testing.ts";
import { write } from "./writer.ts";
import { plainText } from "./file-names.ts";

test("workspace impact maps links, owners, gateways and incomplete repository facts", () => {
  const model = presentWorkspace(workspaceImpactFixture);
  for (const mode of ["summary", "details"] as const) {
    const text = write(model, mode).text;
    for (const required of ["GET /items", "link-one", "gateway-prefix", "/unused", "+1 outward name: answer.json value.workspace.unserved", "index-unavailable", "unknown", "outside", "missing"]) assert.ok(text.includes(required), `${mode}: ${required}`);
    assert.match(text, mode === "details" ? /caller\.ts:33 caller/ : /^ {4}30 unresolved\/destination-undecidable \(http\)\n {6}\+1 call of caller: answer\.json value\.sections\.web\.value\.inherited$/m);
  }
  assertDeterministic(() => presentWorkspace(workspaceImpactFixture));
});

test("workspace impact preserves frozen legacy identities in both modes", async () => {
  const { LEGACY } = await import("./families/workspace-impact.legacy.testing.ts");
  const { assertNoFactLost, countedTokens } = await import("./migration.testing.ts");
  const clean = (text: string) => text.replace(/\b(?:web|api):(?=(?:src\/|openapi))/g, "").replace(/(^\s*\d+):\d+(?=\s)/gm, "$1").replace(/(\.[A-Za-z]+:\d+):\d+/g, "$1");
  const presentation = presentWorkspace(workspaceImpactFixture);
  const texts = { summary: clean(write(presentation, "summary").text), details: clean(write(presentation, "details").text) };
  for (const mode of ["summary", "details"] as const) assertNoFactLost(mode, LEGACY[mode], texts, { movedToDetails: new Set(LEGACY.summary.filter(token => token.startsWith("cut ") || token.startsWith("anchor "))), counted: countedTokens(presentation) });
});

test("workspace impact rows resolve to their owner's full projection", async () => {
  const { canonicalJson } = await import("../../core/domain/shared/canonical-json.ts");
  const { linkIdentity } = await import("../../core/domain/topology/link.ts");
  const { projectFull } = await import("../full-projection.ts");
  const { expandFull } = await import("../full-projection.testing.ts");
  const { assertRowsResolve } = await import("./migration.testing.ts");
  const raw = JSON.parse(JSON.stringify(workspaceImpactFixture));
  const answer = expandFull("impact", projectFull("impact", raw).fields) as unknown as typeof workspaceImpactFixture;
  assert.notEqual(answer.status, "unknown");
  if (answer.status === "unknown") return;
  const value = answer.value;
  const keys = new Map<string, Set<string>>();
  const add = (section: string, key: string) => { const items = keys.get(section) ?? new Set<string>(); items.add(key); keys.set(section, items); };
  for (const item of value.links) {
    const key = linkIdentity(item.link);
    add("value.links", key); add("value.links", `${key}\0handler`);
    for (const operation of item.operations ?? []) add("value.links", `${key}\0operation\0${canonicalJson(operation)}`);
  }
  for (const item of value.workspace.gateways) add("value.workspace.gateways", canonicalJson(item));
  for (const item of value.workspace.unmatchedGateways) add("value.workspace.unmatchedGateways", canonicalJson(item));
  for (const item of value.workspace.unserved) add("value.workspace.unserved", item);
  add("value.trigger", canonicalJson(value.trigger));
  const cuts = (section: string, values: readonly { kind: string; reason?: string; subReason?: string; limit?: number; at: readonly string[]; cause?: readonly string[] }[]) => values.forEach(cut => {
    const key = ["cut", cut.kind, cut.reason, cut.subReason ?? "", String(cut.limit ?? ""), cut.at.join("\u0001")].join("\0");
    add(section, key); for (const at of [...cut.at, ...(cut.cause ?? [])]) add(section, `${key}\0${at}`);
  });
  if (answer.status === "partial") cuts("cuts", answer.cuts);
  for (const [repo, section] of Object.entries(value.sections)) {
    add(`value.sections.${repo}`, repo);
    if (section.status === "unknown") continue;
    if (section.status === "partial") cuts(`value.sections.${repo}.cuts`, section.cuts);
    for (const [member, sites] of [["callSites", section.value.callSites], ["unmatched", section.value.unmatched], ["external", section.value.external]] as const) for (const site of sites) add(`value.sections.${repo}.value.${member}`, canonicalJson([site.repo, site.file, site.line, site.column, site.symbol, site.transport, site.target, site.stated]));
    for (const site of section.value.unresolved) add(`value.sections.${repo}.value.unresolved`, canonicalJson([repo, site.path, site.line, site.column, site.symbol, site.transport, site.reason, site.diagnostic]));
    for (const gap of section.value.inherited ?? []) {
      add(`value.sections.${repo}.value.inherited`, canonicalJson([repo, gap.causePlace, gap.reason, gap.diagnostic, gap.transport, gap.via]));
      for (const caller of gap.callers) add(`value.sections.${repo}.value.inherited`, canonicalJson([repo, caller.path, caller.line, caller.column, caller.symbol, gap.transport, gap.reason, gap.diagnostic]));
    }
    for (const read of section.value.reads) if (read.fact.status === "unknown") add(`value.sections.${repo}.value.reads`, canonicalJson([read.kind, read.fact]));
    if (section.value.unrelated !== undefined) add(`value.sections.${repo}.value.unrelated`, canonicalJson(section.value.unrelated));
  }
  assertRowsResolve(presentWorkspace(workspaceImpactFixture), (section, key) => keys.get(section)?.has(key) === true);
});

test("same-path call sites remain attributed to their repository", () => {
  const fact = structuredClone(workspaceImpactFixture);
  if (fact.status === "unknown") throw new Error("fixture has no workspace");
  const web = fact.value.sections.web;
  if (web === undefined || web.status === "unknown") throw new Error("fixture has no web section");
  const apiCall = { ...web.value.callSites[0]!, repo: "api", symbol: "serverCall" };
  fact.value.sections = { ...fact.value.sections, api: { ...web, snapshot: { ...web.snapshot, repo: "api" }, status: "complete", value: { ...web.value, reads: [], callSites: [apiCall], unmatched: [], external: [], unresolved: [], inherited: [] } } };
  const text = write(presentWorkspace(fact), "details").text;
  assert.match(text, /web:src\/client\.ts[\s\S]*load/);
  assert.match(text, /api:src\/client\.ts[\s\S]*serverCall/);
});

test("workspace impact names its nested repository argument when no workspace is declared", () => {
  const fact = structuredClone(workspaceImpactFixture);
  if (fact.status === "unknown") throw new Error("fixture has no workspace");
  fact.value.workspace.source = "none";
  const text = write(presentWorkspace(fact), "summary").text;
  assert.match(text, /pass workspace\.repos/);
});

test("identical unknown reads are counted once without losing multiplicity", () => {
  const fact = structuredClone(workspaceImpactFixture);
  if (fact.status === "unknown") throw new Error("fixture has no workspace");
  const section = fact.value.sections.web;
  if (section === undefined || section.status === "unknown") throw new Error("fixture has no web section");
  section.value.reads = [...section.value.reads, section.value.reads[0]!];
  const model = presentWorkspace(fact);
  const reads = model.sections.find(item => item.id === "value.sections.web.value.reads")!.rows;
  assert.equal(reads.length, 1);
  assert.match(plainText(reads[0]!.label), /2 reads/);
});

test("annotated inherited-gap causes retain their provenance", () => {
  const fact = structuredClone(workspaceImpactFixture);
  if (fact.status === "unknown") throw new Error("fixture has no workspace");
  const section = fact.value.sections.web;
  if (section === undefined || section.status === "unknown") throw new Error("fixture has no web section");
  section.value.inherited = section.value.inherited!.map(gap => ({ ...gap, causePlace: { ...gap.causePlace, via: "cause-flow", confidence: 0.7 } }));
  const model = presentWorkspace(fact);
  assert.match(write(model, "details").text, /via cause-flow confidence 0\.7/);
  assert.match(write(model, "summary").text, /1 place/);
});

test("a changed contract document says which side its line belongs to, and a merge base is stated only when it is recorded", async () => {
  const { renderImpact, renderWorkspaceImpact } = await import("../render.ts");
  const fact = structuredClone(workspaceImpactFixture);
  if (fact.status !== "partial") throw new Error("fixture has no workspace");
  const api = fact.value.sections.api;
  if (api === undefined) throw new Error("fixture has no API section");
  const changes = [
    { change: "removed" as const, method: "GET" as const, path: "/removed", document: "openapi.yaml", line: 10 },
    { change: "altered" as const, method: "GET" as const, path: "/changed", document: "openapi.yaml", line: 20 },
  ];
  const mergeBase = "b".repeat(40);
  const impact = { seeds: [], symbols: [], entrypoints: [], cost: { expansionsUsed: 0 }, mergeBase, changedContracts: changes };
  fact.snapshot = { ...fact.snapshot, repo: "api" };
  fact.cuts = [{ kind: "section", reason: "section-partial", at: ["web"], reach: { kind: "anything" } }];
  fact.value.trigger = { repo: "api", mergeBase };
  fact.value.sections = { ...fact.value.sections, api: { ...api, status: "complete", value: { reads: [], callSites: [], unmatched: [], external: [], unresolved: [], impact } } };
  fact.value.links = fact.value.links.map(link => ({ ...link, operations: changes }));
  const text = renderWorkspaceImpact(fact, "details");
  assert.match(text, /^ {2}@base api:openapi\.yaml$/m);
  assert.match(text, /^ {2}@head api:openapi\.yaml$/m);
  assert.ok(text.includes(mergeBase));
  assert.match(text, /@base api:openapi\.yaml:10 calls operation removed/);
  assert.match(text, /@head api:openapi\.yaml:20 calls operation altered/);
  assert.match(text, /api:src\/Controller\.java:12 -> show/);
  assert.doesNotMatch(text, /@base api:src\/Controller\.java/);
  const local = renderImpact({ ...fact, status: "complete", value: impact }, "details");
  assert.match(local, /@base openapi\.yaml/);
  assert.match(local, /@head (?:api:)?openapi\.yaml/);
  const { mergeBase: _mergeBase, ...withoutBase } = impact;
  assert.match(local, new RegExp(`^merge base: ${mergeBase}$`, "m"));
  assert.doesNotMatch(renderImpact({ ...fact, status: "complete", value: withoutBase }, "details"), /^merge base/m);
  const missing = structuredClone(fact);
  delete missing.value.trigger.mergeBase;
  const section = missing.value.sections.api;
  if (section === undefined || section.status === "unknown" || section.value.impact === undefined) throw new Error("fixture has no impact");
  delete section.value.impact.mergeBase;
  const unknown = renderWorkspaceImpact(missing, "details");
  assert.match(unknown, /@base api:openapi\.yaml:10 calls operation removed/);
  assert.doesNotMatch(unknown, /^merge base api/m);
  const same = structuredClone(fact);
  same.value.trigger.mergeBase = "a".repeat(40);
  const sameSection = same.value.sections.api;
  if (sameSection === undefined || sameSection.status === "unknown" || sameSection.value.impact === undefined) throw new Error("fixture has no impact");
  sameSection.value.impact.mergeBase = "a".repeat(40);
  const sameText = renderWorkspaceImpact(same, "details");
  assert.doesNotMatch(sameText, /@base api:openapi\.yaml/);
  assert.match(sameText, /@head api:openapi\.yaml:10 calls operation removed/);
});
