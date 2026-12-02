import { createHash } from "node:crypto";
import { sourceFixture, workspaceValue, entrypointsValue, outlineValue, callersValue, importersValue, factOf, inputsOf, type FixtureSource } from "../core/application/composition/composition-fixtures.testing.ts";
import { consequencesSource } from "../core/application/composition/composition-consequences-fixture.testing.ts";
import { normalizeSource } from "../core/application/composition/composition-normalize.ts";
import { mergeEvidence, materializeEvidence } from "../core/application/composition/compose-evidence.ts";
import { compositionIdentity } from "../core/application/composition/composition-identity.ts";
import type { ComposeQuery } from "../mcp/query-schema.ts";
import type { CompositionResult, CoverageSummary, RepeatRequest } from "../mcp/composition-contract.ts";
import type { ReadOwner } from "../core/ports/evidence-composition.port.ts";
import type { CutOwner, PublicReadOwner } from "../core/domain/composition/source-read.ts";
const digest = { of: (text: string) => createHash("sha256").update(text).digest("hex") };
const ownerOf = (owner: ReadOwner): PublicReadOwner => (owner.kind === "read" ? { kind: "read", repo: owner.repo, index: owner.index } : owner);

/** A coordinator-shaped result over actual normalized and materialized fixtures; requests follow input order. */
export function resultOf(sources: readonly FixtureSource[], requests?: readonly RepeatRequest[]): CompositionResult {
  const sets = sources.map((source) => normalizeSource(source, digest));
  const order = sets.map((set) => set.sources[0]?.id);
  const { graph, issues } = materializeEvidence(sets.slice(1).reduce(mergeEvidence, sets[0]!), digest);
  const coverage: CoverageSummary = {
    reads: {
      complete: graph.reads.filter((read) => read.analysis.status === "complete").length,
      partial: graph.reads.filter((read) => read.analysis.status === "partial").length,
      unknown: graph.reads.filter((read) => read.analysis.status === "unknown").length,
    },
    unknowns: graph.reads.flatMap((read) => (read.analysis.status === "unknown" ? [{ source: read.source, owner: ownerOf(read.owner), reason: read.analysis.reason }] : [])),
    limits: graph.reads.flatMap((read) => {
      if (read.analysis.status !== "partial" || read.owner.kind === "read") return [];
      const owner: CutOwner = read.owner;
      return [...Map.groupBy(read.analysis.cuts ?? [], (cut) => cut.kind)].map(([kind, cuts]) => ({ source: read.source, owner, kind, cuts: cuts.length, places: cuts.reduce((total, cut) => total + cut.at.length, 0) }));
    }),
    issues,
  };
  return {
    graph: { ...graph, sources: graph.sources.map((source) => ({ ...source, requestIndex: order.indexOf(source.id) })) },
    coverage,
    counts: {
      sources: graph.sources.length, reads: graph.reads.length, files: graph.files.length, anchors: graph.anchors.length,
      entities: graph.entities.length, evidence: graph.evidence.length, parts: graph.parts.length, relations: graph.relations.length,
      connections: graph.connections.length, unknownFindings: graph.parts.filter((part) => part.kind === "unknown-finding").length, unknownComponents: 1,
    },
    verification: { status: "available", identity: compositionIdentity(digest, graph.sources.map((source) => source.id)) },
    requests: requests ?? sources.map((source) => ({ status: "available", query: source.query as ComposeQuery, strategy: "fresh-read" })),
  };
}


export const composeFixture = resultOf([sourceFixture("entrypoints"), sourceFixture("outline"), sourceFixture("impact-local"), sourceFixture("callers-local")]);
const outline = outlineValue();
const uniqueFiles = outline.files.map((file, index) => index === 0 ? { ...file, declarations: file.declarations.filter((_, position) => position !== 2) } : file);
const uniqueOutline = sourceFixture("outline", { fact: factOf({ ...outline, files: uniqueFiles }, { inputs: inputsOf({ declaredConfig: { files: ["src/OrderController.java"] } }) }) });
const callers = callersValue();
const spanEntrypoints = entrypointsValue();
const spanFinding = spanEntrypoints.entrypoints.status === "unknown" ? undefined : spanEntrypoints.entrypoints.value[0];
if (spanFinding?.status === "complete" && spanFinding.value.kind === "http-route") delete spanFinding.value.handler.endLine;
const spanOutline = outlineValue();
spanOutline.files = spanOutline.files.map((file, index) => index === 0 ? { ...file, declarations: file.declarations.filter((_, position) => position !== 2).map((declaration, position) => position === 1 ? { ...declaration, endLine: declaration.line } : declaration) } : file);
export const composeSpanFixture = resultOf([sourceFixture("entrypoints", { value: spanEntrypoints }), sourceFixture("outline", { value: spanOutline })]);
export const composeContextFixture = resultOf([sourceFixture("entrypoints"), sourceFixture("callers-local", { value: { ...callers, seeds: callers.seeds.slice(0, 1) } })]);
const manyEntrypoints = entrypointsValue();
if (manyEntrypoints.entrypoints.status !== "unknown") manyEntrypoints.entrypoints.value = Array.from({ length: 30 }, (_, index) => ({ status: "complete" as const, value: { kind: "job" as const, name: `scheduled ${index}`, trigger: { attribute: "cron", value: `${index}` }, handler: { path: `src/Job${index}.java`, line: 1, symbol: `Job${index}.run` } }, evidence: [] }));
export const composeManyContextFixture = resultOf([sourceFixture("entrypoints", { value: manyEntrypoints }), sourceFixture("callers-local", { value: { ...callers, seeds: callers.seeds.slice(0, 1) } })]);
export const composeLegacyOverlapFixture = resultOf([sourceFixture("entrypoints"), uniqueOutline, sourceFixture("impact-local"), sourceFixture("callers-local", { value: { ...callers, seeds: callers.seeds.slice(0, 1) } })]);
export const composeWideFixture = resultOf([sourceFixture("importers"), sourceFixture("trace"), sourceFixture("workspace"), sourceFixture("decisions"), consequencesSource()]);
const sharedWorkspace = workspaceValue();
const sharedFrom = sharedWorkspace.links[0]!.from;
sharedFrom.column = 9;
const sharedSnapshot = sharedWorkspace.repositorySnapshots.find(item => item.repo === sharedFrom.repo)!.snapshot;
const sharedTrace = sourceFixture("trace", { value: { roots: [{ target: `${sharedFrom.file}:run`, steps: [0] }], steps: [{ id: 0, depth: 0, file: sharedFrom.file, symbol: "run", kind: "method", line: 1, endLine: 40, effects: [{ kind: "http", line: sharedFrom.line, column: 9, target: { method: "GET", path: "/orders" } }] }], readingPlan: { ranges: [], lines: 0 }, cost: { expanded: 1 } } });
sharedTrace.read.fact.snapshot = sharedSnapshot;
export const composeSharedFixture = resultOf([sharedTrace, sourceFixture("workspace", { value: sharedWorkspace })]);
const lineOnlyWorkspace = workspaceValue();
lineOnlyWorkspace.links = [{ ...lineOnlyWorkspace.links[0]!, from: { repo: "shop", file: "src/OrderService.java", line: 34, symbol: "other" } }];
const lineOnlyTrace = sourceFixture("trace", { value: { roots: [], steps: [{ id: 0, depth: 0, file: "src/OrderService.java", symbol: "find", kind: "method", line: 31, effects: [{ kind: "http", line: 34, target: { method: "GET", path: "/a" } }] }], readingPlan: { ranges: [], lines: 0 }, cost: { expanded: 1 } } });
export const composeLineOnlyFixture = resultOf([lineOnlyTrace, sourceFixture("workspace", { value: lineOnlyWorkspace })]);
const sharedPlace = { path: "src/common.ts", line: 7 };
const incompatibleEngines = [{ ts: "1" }, {}, { ts: "2" }];
export const composeSupportFixture = resultOf(incompatibleEngines.map((engine, index) => {
  const findings = [{ status: "unknown" as const, reason: (["unresolved", "out-of-scope", "source-unreadable"] as const)[index]!, evidence: [sharedPlace] }];
  const value = { ...entrypointsValue(), entrypoints: factOf(findings, { inputs: inputsOf({ engines: engine }) }) };
  return sourceFixture("entrypoints", { value, arguments: { repo: "shop", revision: "a".repeat(40), scope: { include: [`src/${index}`] } } });
}));
export const LEGACY = {
  "summary": [
    "confidence 0.2",
    "confidence 0.5",
    "confidence 0.9",
    "confidence 1",
    "entry http-route DELETE /orders handler N3 OrderController.drop of diff shop dddddddddddddddddddddddddddddddddddddddd..V1 [S3]",
    "entry http-route GET /orders handler src/OrderController.java:6-9 OrderController.one (unbound: ambiguous) entrypoint-origin requested target (not a change) N1 OrderService.find [S4]; association, not a call chain",
    "entry http-route GET /orders handler src/OrderController.java:6-9 OrderController.one (unbound: ambiguous) entrypoint-origin seed basis lines N1 [S3]",
    "entry http-route GET /orders handler src/OrderController.java:6-9 OrderController.one (unbound: ambiguous) entrypoint-origin seed basis top-level N2 Util.fmt [S3]",
    "entry listener kafka orders handler N4 OrderListener.on of diff shop dddddddddddddddddddddddddddddddddddddddd..V1 [S3]",
    "entry unknown (owners nest)",
    "entry unknown (unnamed)",
    "place api/openapi.yaml:12",
    "place api/openapi.yaml:30",
    "place src/Dynamic.java:4",
    "place src/OrderController.java:30-33",
    "place src/OrderController.java:31-32",
    "place src/OrderController.java:6-9",
    "route DELETE /orders",
    "route DELETE /orders/{id}",
    "route GET /orders",
    "route GET /orders/{id}",
    "via OrderService.find",
    "via fmt"
  ],
  "details": [
    "confidence 0.2",
    "confidence 0.5",
    "confidence 0.9",
    "confidence 1",
    "entry http-route DELETE /orders handler N9 OrderController.drop of diff shop dddddddddddddddddddddddddddddddddddddddd..V1 [S3]",
    "entry http-route GET /orders handler src/OrderController.java:6-9 OrderController.one (unbound: ambiguous) entrypoint-origin requested target (not a change) N1 OrderService.find [S4]; association, not a call chain",
    "entry http-route GET /orders handler src/OrderController.java:6-9 OrderController.one (unbound: ambiguous) entrypoint-origin seed basis lines N1 [S3]",
    "entry http-route GET /orders handler src/OrderController.java:6-9 OrderController.one (unbound: ambiguous) entrypoint-origin seed basis top-level N2 Util.fmt [S3]",
    "entry job cron=0 * * * *, handler N6; route no evidence [S1/entrypoints]",
    "entry listener kafka orders handler N8 of diff shop dddddddddddddddddddddddddddddddddddddddd..V1 [S3]",
    "entry listener kafka orders, handler N8; route evidence src/OrderListener.java:9 [S1/entrypoints]",
    "entry unknown (owners nest)",
    "entry unknown (unnamed)",
    "place api/openapi.yaml:12",
    "place api/openapi.yaml:30",
    "place src/Dynamic.java:4",
    "place src/OrderController.java:30-33",
    "place src/OrderController.java:31-32",
    "place src/OrderController.java:6-9",
    "place src/OrderListener.java:9",
    "place src/app.routes.ts:12",
    "route DELETE /orders",
    "route DELETE /orders/{id}",
    "route GET /orders",
    "route GET /orders/{id}",
    "route POST /orders",
    "via OrderService.find",
    "via fmt"
  ],
  "bytes": {
    "summary": 5899,
    "details": 6129
  }
} as const;
export const WIDE_LEGACY = {
  "summary": [
    "entry unknown (index-unavailable)",
    "entry unknown (owners nest)",
    "place api/openapi.yaml:40",
    "place src/OrderController.java:30-33",
    "place src/app/order.component.ts:11",
    "via member"
  ],
  "details": [
    "confidence 1",
    "entry http-route GET /orders/refresh handler N3 OrdersController.refresh workspace-match basis exact http [S3 confidence 1]",
    "entry http-route POST /orders handler N2 OrderController.create workspace-match basis exact http [S3 confidence 1]; admitted link; not a consequence",
    "entry unknown (index-unavailable)",
    "entry unknown (owners nest)",
    "place (library)/lib/Client.java:17",
    "place api/openapi.yaml:10",
    "place api/openapi.yaml:12",
    "place api/openapi.yaml:40",
    "place app.yml:1",
    "place pom.xml:4",
    "place src/Audit.java:3-3",
    "place src/OrderController.java:30-33",
    "place src/OrderController.java:6-9",
    "place src/OrderService.java:31-38",
    "place src/app/order.component.html:1",
    "place src/app/order.component.html:2",
    "place src/app/order.component.ts:11",
    "place src/app/order.service.ts:16",
    "place src/app/order.service.ts:28",
    "place src/app/order.service.ts:30",
    "place src/dyn.ts:4",
    "place src/dyn.ts:9",
    "place src/dyn.ts:9-11",
    "place src/env.ts:2",
    "place src/orders.client.ts:9",
    "place src/orders.http.ts:5",
    "place src/orders.service.ts:15",
    "place src/orders.service.ts:20",
    "place src/orders.service.ts:30-33",
    "route GET /api/orders/{id}",
    "route GET /orders/refresh",
    "route GET /stock/{}",
    "route POST /api/orders",
    "route POST /orders",
    "route POST /x;",
    "via basis",
    "via call",
    "via environment.remote",
    "via httpClient",
    "via member",
    "via origin",
    "via own-member",
    "via reference"
  ],
  "bytes": {
    "summary": 4012,
    "details": 8378
  }
} as const;
export const LEGACY_OVERLAP = {
  "summary": [
    "confidence 0.2",
    "confidence 0.5",
    "confidence 0.9",
    "confidence 1",
    "entry http-route DELETE /orders handler N6 OrderController.drop of diff shop dddddddddddddddddddddddddddddddddddddddd..V1 [S3]",
    "entry http-route GET /orders handler N1 [S3, S1]; seed associations stay those of the reach",
    "entry http-route GET /orders handler N1 [S4, S1]",
    "entry http-route GET /orders handler N1 entrypoint-origin requested target (not a change) N4 [S4]; association, not a call chain",
    "entry http-route GET /orders handler N1 entrypoint-origin seed basis lines N4 [S3]",
    "entry http-route GET /orders handler N1 entrypoint-origin seed basis top-level N5 Util.fmt [S3]",
    "entry listener kafka orders handler N7 OrderListener.on of diff shop dddddddddddddddddddddddddddddddddddddddd..V1 [S3]",
    "entry unknown (owners nest)",
    "entry unknown (unnamed)",
    "entry unknown (unresolved)",
    "place api/openapi.yaml:12",
    "place api/openapi.yaml:30",
    "place src/Dynamic.java:4",
    "route DELETE /orders",
    "route DELETE /orders/{id}",
    "route GET /orders",
    "route GET /orders/{id}",
    "route POST /orders",
    "via fmt"
  ],
  "details": [
    "confidence 0.2",
    "confidence 0.5",
    "confidence 0.9",
    "confidence 1",
    "entry http-route DELETE /orders handler N12 OrderController.drop of diff shop dddddddddddddddddddddddddddddddddddddddd..V1 [S3]",
    "entry http-route GET /orders handler N1 [S3, S1]; seed associations stay those of the reach",
    "entry http-route GET /orders handler N1 [S4, S1]",
    "entry http-route GET /orders handler N1 entrypoint-origin requested target (not a change) N4 [S4]; association, not a call chain",
    "entry http-route GET /orders handler N1 entrypoint-origin seed basis lines N4 [S3]",
    "entry http-route GET /orders handler N1 entrypoint-origin seed basis top-level N5 Util.fmt [S3]",
    "entry job cron=0 * * * *, handler N9; route no evidence [S1/entrypoints]",
    "entry listener kafka orders handler N11 of diff shop dddddddddddddddddddddddddddddddddddddddd..V1 [S3]",
    "entry listener kafka orders, handler N11; route evidence src/OrderListener.java:9 [S1/entrypoints]",
    "entry unknown (owners nest)",
    "entry unknown (unnamed)",
    "entry unknown (unresolved)",
    "place api/openapi.yaml:12",
    "place api/openapi.yaml:30",
    "place src/Dynamic.java:4",
    "place src/OrderController.java:5",
    "place src/OrderController.java:6-9",
    "place src/OrderListener.java:9",
    "place src/app.routes.ts:12",
    "place src/main/resources/application.yml:1",
    "place src/main/resources/application.yml:3",
    "route DELETE /orders",
    "route DELETE /orders/{id}",
    "route GET /orders",
    "route GET /orders/{id}",
    "route POST /orders",
    "via fmt"
  ],
  "bytes": {
    "summary": 5661,
    "details": 6068
  }
} as const;

const attributionValue = (routeEvidence: { path: string; line: number }[], baseEvidence: { path: string; line: number }[]) => {
  const value = entrypointsValue();
  if (value.entrypoints.status === "unknown") throw new Error("fixture has no entrypoints");
  const first = value.entrypoints.value[0]!;
  if (first.status !== "complete" || first.value.kind !== "http-route") throw new Error("fixture has no HTTP route");
  value.entrypoints = { ...value.entrypoints, value: [{ ...first, evidence: routeEvidence, value: { ...first.value, basePath: { status: "unknown", reason: "unresolved", evidence: baseEvidence } } }] };
  return value;
};
const sharedRouteEvidence = { path: "src/shared-proof.ts", line: 22 };
export const composeAttributionFixture = resultOf([
  sourceFixture("entrypoints", { value: attributionValue([{ path: "src/route-one.ts", line: 11 }, sharedRouteEvidence], [sharedRouteEvidence, { path: "src/base-one.ts", line: 31 }]), arguments: { repo: "shop", revision: "a".repeat(40), scope: { include: ["src/one"] } } }),
  sourceFixture("entrypoints", { value: attributionValue([sharedRouteEvidence, { path: "src/route-two.ts", line: 12 }], [{ path: "src/base-two.ts", line: 32 }]), arguments: { repo: "shop", revision: "a".repeat(40), scope: { include: ["src/two"] } } }),
]);
export const composeImporterCutFixture = resultOf([sourceFixture("importers", { fact: factOf(importersValue(), { cuts: [{ kind: "unresolved-link", reason: "callee-unknown", at: ["src/dyn.ts:91"], reach: { kind: "anything" } }] }) })]);
export const composeEmptyUsesFixture = resultOf([sourceFixture("outline", { value: { focus: [
  { file: "src/a.ts", selector: "checked", path: "checked", ancestors: [], declaration: { kind: "function", name: "checked", line: 3, endLine: 8 }, omitted: 0, uses: [] },
  { file: "src/b.ts", selector: "unread", path: "unread", ancestors: [], declaration: { kind: "function", name: "unread", line: 12, endLine: 18 }, omitted: 0 },
], unheld: [] }, arguments: { repo: "shop", focus: ["src/a.ts:checked", "src/b.ts:unread"] } })]);
