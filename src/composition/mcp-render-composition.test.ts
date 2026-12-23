import type { UnresolvedCallSite } from "../core/domain/topology/call-site.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { callersValue, entrypointsValue, factOf, importersValue, inputsOf, liveRef, outlineValue, shaRef, SHA_A, SHA_B, sourceFixture, type FixtureSource, workspaceImpactValue, workspaceValue } from "../core/application/composition/composition-fixtures.testing.ts";
import { normalizeSource } from "../core/application/composition/composition-normalize.ts";
import { consequencesSource, FRONTIER_PLACE, TEMPLATE_FILE } from "../core/application/composition/composition-consequences-fixture.testing.ts";
import { mergeEvidence, materializeEvidence } from "../core/application/composition/compose-evidence.ts";
import { compositionIdentity } from "../core/application/composition/composition-identity.ts";
import { readFileSync, readdirSync } from "node:fs";
import { renderEntrypointMap, renderImpact, renderOutline } from "../mcp/render.ts";
import { present as presentComposition } from "../mcp/presentation/families/compose.ts";
import { countedTokens, readInFull } from "../mcp/presentation/migration.testing.ts";
import { composeReceipt, renderComposition as renderCompositionText } from "../mcp/render-composition.ts";
import { composeOutput } from "../mcp/composition-schema.ts";
import { createEvidenceComposition } from "../core/application/composition/evidence-composition.ts";
import type { ComposeQuery } from "../mcp/query-schema.ts";
const renderComposition = readInFull(renderCompositionText);
/** The label of the line that closed a reply in the recorded run, which is measured in the format it was recorded in. */
const RESULT_JSON_LABEL = "result JSON: ";
import { blockBytes } from "../mcp/presentation-sharing.ts";
import type { ComposeFull, CompositionResult, CoverageSummary, RepeatRequest } from "../mcp/composition-contract.ts";
import type { ReadOwner } from "../core/ports/evidence-composition.port.ts";
import type { CutOwner, PublicReadOwner } from "../core/domain/composition/source-read.ts";

const digest = { of: (text: string) => createHash("sha256").update(text).digest("hex") };
const COMPOSE_OUTPUT = composeOutput(createEvidenceComposition(digest));
const ownerOf = (owner: ReadOwner): PublicReadOwner => (owner.kind === "read" ? { kind: "read", repo: owner.repo, index: owner.index } : owner);

/** A coordinator-shaped result over actual normalized and materialized fixtures; requests follow input order. */
function resultOf(sources: readonly FixtureSource[], requests?: readonly RepeatRequest[]): CompositionResult {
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

/** The outline without its duplicated `one` declaration, so the handler binds one unique declaration. */
function uniqueOutline(snapshot = shaRef("shop")): FixtureSource {
  const value = outlineValue();
  const [controller, ...rest] = value.files;
  assert.ok(controller);
  const files = [{ ...controller, declarations: controller.declarations.filter((_, index) => index !== 2) }, ...rest];
  return sourceFixture("outline", { fact: factOf({ ...value, files }, { snapshot, inputs: inputsOf({ declaredConfig: { files: ["src/OrderController.java"] } }) }) });
}

/** Callers of the one `OrderService.find` declaration the diff seeds, so its `via` resolves exactly as impact's does. */
function singleTargetCallers(): FixtureSource {
  const value = callersValue();
  return sourceFixture("callers-local", { value: { ...value, seeds: value.seeds.slice(0, 1) } });
}

const overlap = [sourceFixture("entrypoints"), uniqueOutline(), sourceFixture("impact-local"), singleTargetCallers()];
const overlapResult = resultOf(overlap);
const LABEL = /\b([SVNLCP])(\d+)\b/g;
const lines = (text: string) => text.split("\n");
const definition = (text: string, label: string) => lines(text).filter((line) => new RegExp(`^\\s*(?:(?:@\\S+ )?[^\\s]*[/:][^\\s]* )?(?:\\d+(?::\\d+)?(?:-\\d+)? )?${label}(?:\\s|$)`).test(line));

for (const mode of ["summary", "details"] as const) {
  test(`${mode}: every cited label is declared exactly once in the same text`, () => {
    const text = renderComposition(overlapResult, mode);
    const cited = new Set([...text.matchAll(LABEL)].map((match) => match[0]));
    assert.ok(cited.size > 3);
    for (const label of cited) assert.equal(definition(text, label).length, 1, `${label} declared once in:\n${text}`);
    assert.doesNotMatch(text, /[0-9a-f]{64}/, "no repeated 64-hex ids in compact text");
  });
}

test("handler and outline declaration are one subject with aliases, its routes and recorded basePath limits", () => {
  const text = renderComposition(overlapResult, "details");
  const entity = overlapResult.graph.entities.find((item) => item.kind === "declaration" && item.anchors.some(id => overlapResult.graph.anchors.find(anchor => anchor.id === id)?.symbol === "OrderController.one"));
  assert.ok(entity);
  const label = `N${overlapResult.graph.entities.indexOf(entity) + 1}`;
  const subject = definition(text, label);
  assert.equal(subject.length, 1);
  assert.match(subject[0]!, /6-9/);
  assert.match(subject[0]!, /one, OrderController\.one/);
  const route = /(N\d+) http-route GET \/orders; handler (N\d+)/.exec(text);
  assert.equal(route?.[2], label);
  assert.match(text, /basePath unknown \(unresolved\)/);
  assert.match(text, /POST \/orders v2[\s\S]*basePath default contextPath=\/api; prod servletPath=\/v/);
  assert.match(text, new RegExp(`handler-declaration: ${route![1]} \\[S2, S1\\]`));
});

test("a dependence attested by impact and callers is one relation with both supports and its sites", () => {
  const text = renderComposition(overlapResult, "details");
  const relations = overlapResult.graph.relations.filter(relation => relation.value.kind === "symbol-dependence");
  const rendered = lines(text).filter(line => line.includes("symbol-dependence"));
  assert.equal(rendered.length, relations.length);
  const line = rendered.find(line => line.includes("basis call"));
  assert.ok(line && line.includes("no breakage claim"));
  const at = lines(text).indexOf(line);
  const rest = lines(text).slice(at + 1);
  const end = rest.findIndex(line => !/^ {4}/.test(line));
  const following = (end < 0 ? rest : rest.slice(0, end)).join("\n");
  const q = (source: number) => /Q\d+/.exec(lines(text).find(line => new RegExp(`Q\\d+ S${source}/`).test(line)) ?? "")?.[0];
  const impact = q(3), callers = q(4);
  assert.ok(impact && callers);
  assert.match(line, new RegExp(`attested (?:${impact} and ${callers}|${callers} and ${impact}), confidence 0\\.9`));
  assert.match(following, new RegExp(`7 site (?:${impact}, ${callers}|${callers}, ${impact})`));
  assert.match(following, new RegExp(`:8 site ${impact}`));
});

test("imports, uses and unresolved names stay distinct from symbol dependences and keep their categories", () => {
  const text = renderComposition(resultOf([sourceFixture("importers"), uniqueOutline(), sourceFixture("callers-local"), sourceFixture("impact-local")]), "details");
  const imports = lines(text).filter(line => line.includes("file-import"));
  assert.ok(imports.length > 0);
  assert.ok(text.includes("type-importer"));
  assert.ok(lines(text).some(line => line.includes("unresolved-file-name") && line.includes("not a dependency")));
  assert.ok(lines(text).some(line => line.includes("file-use") && line.includes("not an import")));
  assert.match(text, /via fmt[^\n]*basis reference/);
  assert.match(text, /^issues: .*\+2 unresolved-endpoint.*: answer\.json coverage\.issues$/m);
  assert.match(text, /not static\/runtime evidence nor a symbol use/);
});

test("an import two sources attest by different categories keeps one line per category", () => {
  const importers = sourceFixture("importers", { value: { files: [{ file: "src/OrderService.java", importers: ["src/OrderController.java"], users: [], unresolvedNamers: [] }] } });
  const text = renderComposition(resultOf([importers, uniqueOutline()]), "details");
  assert.match(text, /file-import \(categories per attestation; [^\n]*\)\n/);
  for (const category of ["importer", "outline-import"]) assert.equal(lines(text).filter(line => new RegExp(`attested by Q\\d+; category ${category}$`).test(line)).length, 1, text);
});

test("different snapshots and live states stay separate contexts and are declared incompatible", () => {
  const sha = renderComposition(resultOf([sourceFixture("impact-local"), uniqueOutline(shaRef("shop", SHA_B))]), "summary");
  assert.match(sha, new RegExp(`V\\d+ shop @ ${SHA_A}`));
  assert.match(sha, new RegExp(`V\\d+ shop @ ${SHA_B}`));
  assert.match(sha, /^issues: .*\+1 snapshot-difference.*: answer\.json coverage\.issues$/m);
  const live = renderComposition(resultOf([sourceFixture("outline", { fact: factOf(outlineValue(), { snapshot: liveRef("shop", "y") }) }), uniqueOutline(liveRef("shop", "x"))]), "summary");
  assert.match(live, new RegExp(`shop @ live head ${SHA_A} state x`));
  assert.match(live, new RegExp(`shop @ live head ${SHA_A} state y`));
  assert.match(live, /^issues: .*\+1 snapshot-difference/m);
  assert.doesNotMatch(live, /handler-declaration/);
});

test("partial, unknown, cuts and unknown findings are explicit in every compact mode", () => {
  const all = resultOf([sourceFixture("entrypoints"), sourceFixture("impact-local"), sourceFixture("impact-workspace")]);
  for (const mode of ["summary", "details"] as const) {
    const text = renderComposition(all, mode);
    assert.match(text, /S2 impact\/local[^\n]*partial/);
    assert.match(text, /depth \(limit 2\)/);
    assert.match(text, /no-extractor not-indexed/);
    assert.match(text, /unknown \(revision-unavailable\)/);
    assert.match(text, /unknown entrypoint finding \(unresolved\)/);
    assert.match(text, /component unknown/);
    assert.match(text, /^issues: .*\+1 missing-link-reference/m);
  }
  const details = renderComposition(all, "details");
  assert.ok(details.includes("src/Root.java") && details.includes("src/Report.java"));
});

test("a composed answer states the other uses of what was asked beside the path a symbol was reached through", () => {
  const details = renderComposition(resultOf([sourceFixture("impact-local")]), "details");
  assert.match(details, /via [^\n]*fmt[^\n]*also uses OrderService\.find in [^\n]*OrderService\.java basis call lines 12 confidence 0\.4/);
});

test("decisions keep every option, basis, recommendation and evidence count; a recommendation is not a choice", () => {
  const result = resultOf([sourceFixture("decisions")]);
  const text = renderComposition(result, "summary");
  const decisions = result.graph.parts.flatMap((part) => (part.kind === "decision" ? [part] : []));
  assert.ok(decisions.length > 0);
  for (const decision of decisions) {
    assert.ok(text.includes(decision.subject), decision.subject);
    for (const option of decision.options) {
      const line = lines(text).find((candidate) => candidate.includes(`option ${JSON.stringify(option.value)}`));
      assert.ok(line, option.value);
      if (option.recommended) assert.match(line, /recommended/);
      else assert.doesNotMatch(line, /recommended/);
      if (option.basis !== undefined) assert.ok(line.includes(`basis ${option.basis}`));
    }
  }
});

test("summary counts omitted evidence and complete recovery controls stay in the receipt", () => {
  const value = entrypointsValue();
  value.entrypoints = factOf([{ status: "unknown" as const, reason: "unresolved" as const, evidence: [{ path: "src/first.ts", line: 3 }, { path: "src/second.ts", line: 9 }] }]);
  const sources = [sourceFixture("entrypoints", { value }), uniqueOutline(), sourceFixture("decisions")];
  const entrypointQuery = { name: "ye_ast_entrypoints" as const, arguments: { repo: "shop", revision: SHA_A }, expect: `mcp-r1:${"1".repeat(64)}` as const };
  const result = resultOf(sources, [{ status: "available", query: entrypointQuery, strategy: "pinned-replay" }, { status: "available", query: sources[1]!.query as ComposeQuery, strategy: "fresh-read" }, { status: "unavailable", reason: "redacted-context" }]);
  const summary = renderComposition(result, "summary");
  assert.match(summary, /(?:\d+ places?|\+\d+ more)/);
  assert.deepEqual(composeReceipt(result, "summary").requests, result.requests);
  assert.match(summary, /S3[^\n]*unavailable \(redacted-context\)/);
  assert.doesNotMatch(summary, /select\/page/);
  const details = renderComposition(result, "details");
  assert.ok(blockBytes(lines(details)) >= blockBytes(lines(summary)));
  const counted = [...countedTokens(presentComposition(result))].join("\n");
  assert.ok(result.graph.evidence.every(({ value }) => (details.includes(value.path) && details.includes(`${value.line}`)) || counted.includes(`${value.path}:${value.line}`)));
});

test("compose details is not larger than the separate replies on overlapping queries", () => {
  const details = renderCompositionText(overlapResult, "details");
  const [entrypoints, outline, impact, callers] = overlap.map(source => source.read.fact);
  const separate = [
    renderEntrypointMap(entrypoints as Parameters<typeof renderEntrypointMap>[0], "details"),
    renderOutline(outline as Parameters<typeof renderOutline>[0], "details"),
    renderImpact(impact as Parameters<typeof renderImpact>[0], "details"),
    renderImpact(callers as Parameters<typeof renderImpact>[0], "details"),
  ].join("\n");
  assert.ok(Buffer.byteLength(details) <= Buffer.byteLength(separate), `${Buffer.byteLength(details)} > ${Buffer.byteLength(separate)}`);
  for (const required of ["GET /orders", "POST /orders v2", "kafka orders", "OrderService.find", "DELETE /orders", "src/gone.ts", "partial", "depth (limit 2)", "no-extractor not-indexed", "basePath unknown (unresolved)", "src/Missing.java"]) assert.ok(details.includes(required), required);
});

/**
 * The prepared evaluation run keeps each case's real `full` composition (whose result JSON is the coordinator's whole
 * result) next to the original tools' own details responses over the same fixture. Re-rendering that result measures
 * the current presentation against what a client receives from the original tools: the whole content block, UTF-8.
 */
const RUN = new URL("../../docs/evaluations/mcp-composition/runs/2026-11-05-integrated/outputs/", import.meta.url);
type Channels = { text: string; structured?: unknown };
const readJson = <T>(path: string): T => JSON.parse(readFileSync(new URL(path, RUN), "utf8")) as T;
const channelBytes = (channels: Channels) => Buffer.byteLength(channels.structured === undefined ? channels.text : `${channels.text}\n${RESULT_JSON_LABEL}${JSON.stringify(channels.structured)}`, "utf8");
function realCase(id: string): { result: CompositionResult; baseline: number } {
  const full = readJson<{ structured: ComposeFull }>(`${id}/composed/full.json`).structured;
  const baseline = readdirSync(new URL(`${id}/baseline/`, RUN)).filter((name) => name.endsWith(".details.json"))
    .reduce((total, name) => total + channelBytes(readJson<Channels>(`${id}/baseline/${name}`)), 0);
  const { graph, coverage, counts, verification, requests, delivery } = full;
  return { result: { graph, coverage, counts, verification, requests, ...(delivery === undefined ? {} : { delivery }) }, baseline };
}

/**
 * Every overlap acceptance measures both channels and retains complete safe replay recipes.
 */
for (const id of ["handler-outline", "change-duplicate-dependence", "seven-families"]) {
  test(`real deliberate overlap ${id}: details text plus receipt is smaller than the original details and keeps every limit`, () => {
    const { result, baseline } = realCase(id);
    const receipt = composeReceipt(result, "details");
    const text = renderComposition(result, "details");
    const composed = channelBytes({ text: renderCompositionText(result, "details"), structured: receipt });
    assert.ok(composed < baseline, `${id}: composed ${composed} >= original ${baseline}`);
    assert.equal(COMPOSE_OUTPUT.safeParse(receipt).success, true);
    assert.deepEqual(receipt.requests, result.requests, "every repeat recipe stays complete in the receipt");
    assert.deepEqual(receipt.verification, result.verification);
    const graph = result.graph;
    for (const snapshot of graph.snapshots) assert.ok(text.includes(snapshot.value.kind === "sha" ? snapshot.value.sha : snapshot.value.stateId), "every snapshot");
    for (const record of graph.evidence) assert.ok(text.includes(`${record.value.line}`) && text.includes(record.value.path), "every evidence coordinate");
    for (const anchor of graph.anchors) assert.ok(text.includes(anchor.symbol) && text.includes(`${anchor.line}`), `anchor ${anchor.symbol}`);
    for (const read of graph.reads) {
      if (read.analysis.status === "partial") for (const cut of read.analysis.cuts ?? []) for (const place of cut.at) assert.ok(text.includes(place), `cut place ${place}`);
      if (read.analysis.status === "unknown") assert.ok(text.includes(`unknown (${read.analysis.reason})`));
    }
    for (const issue of result.coverage.issues) assert.ok(text.includes(issue.kind), issue.kind);
    const sourceOf = new Map(graph.reads.map(read => [read.id, read.source]));
    const joining = graph.relations.filter(relation => new Set(relation.attestations.flatMap(attestation => attestation.reads.map(id => sourceOf.get(id)))).size > 1);
    for (const relation of joining.filter(relation => relation.value.kind !== "serves-entrypoint")) assert.equal(definition(text, `L${graph.relations.indexOf(relation) + 1}`).length, 1, relation.value.kind);
    for (const { value } of graph.relations) if (value.kind === "serves-entrypoint") {
      const [entrypoint, handler] = [value.entrypoint, value.handler].map(id => `N${graph.entities.findIndex(entity => entity.id === id) + 1}`);
      assert.match(definition(text, entrypoint!)[0]!, new RegExp(`; handler ${handler}\\b`));
    }
    for (const connection of graph.connections.filter(({ supports }) => new Set(supports.map(({ source }) => source)).size > 1)) assert.match(text, new RegExp(`C${graph.connections.indexOf(connection) + 1}\\b`), connection.rule);
    for (const root of (result.delivery ?? []).flatMap((delivery) => delivery.repositoryRoots ?? [])) assert.equal(text.includes(root.path), false, "no host path");
    for (const source of graph.sources) {
      const status = source.analysis.status === "unknown" ? `unknown (${source.analysis.reason})` : source.analysis.status;
      assert.match(text, new RegExp(`S${source.requestIndex + 1} ${source.family}[^\\n]*: ${status.replace(/[()]/g, "\\$&")}`));
    }
  });
}

test("the places of one repository leave it to the snapshots; those of several name it", () => {
  assert.doesNotMatch(renderComposition(overlapResult, "details"), /shop:/);
  const several = renderComposition(resultOf([sourceFixture("impact-workspace")]), "details");
  for (const repo of ["web", "shop"]) assert.match(several, new RegExp(`^  (?:@\\S+ )?${repo}:\\S+$`, "m"));
});

test("a reach that a relation of two sources states points at it, and one of a single source names what it goes through", () => {
  const relation = overlapResult.graph.relations.findIndex(({ value, attestations }) => value.kind === "symbol-dependence" && attestations.length > 1);
  const text = renderComposition(overlapResult, "details");
  assert.equal(lines(text).filter(line => new RegExp(`reached \\[method\\] .*via L${relation + 1}\\b`).test(line)).length, 2);
  assert.match(text, /seeds N\d+, N\d+ \(depth 1/, "a start recorded twice is named once");
  assert.match(renderComposition(resultOf([singleTargetCallers()]), "details"), /reached \[method\] \(depth 1, confidence 0\.9, fan-in 1, via N\d+ basis call lines 7, Q1\)/);
});

test("an unknown entrypoint reached from several declarations states its evidence once", () => {
  const value = callersValue();
  const handler = (symbol: string, line: number) => ({ path: "src/Api.java", symbol, line, endLine: line + 2 });
  const evidence = [{ path: "src/Api.java", line: 1, endLine: 90, via: "GeneratedApi" }, { path: "src/Api.java", line: 40 }];
  const reached = (symbol: string, line: number, found = evidence): (typeof value.entrypoints)[number] => ({ kind: "unknown" as const, handler: handler(symbol, line), seeds: [0], depth: 1, confidence: 1, observations: [{ status: "unknown" as const, reason: "no-extractor" as const, evidence: found }] });
  const source = sourceFixture("callers-local", { value: { ...value, entrypoints: [reached("Api.a", 10), reached("Api.b", 20), reached("Api.c", 30, evidence.slice(1)), reached("Api.d", 50, evidence.slice(1))] } });
  const text = renderCompositionText(resultOf([source]), "details");
  assert.equal(text.split("via GeneratedApi").length - 1, 1, text);
  const citing = [...text.matchAll(/unknown \(no-extractor\); evidence as under (N\d+)\n/g)];
  assert.equal(citing.length, 1, text);
  const block = text.slice(text.indexOf(definition(text, citing[0]![1]!)[0]!));
  assert.match(block, /^.*\n(?: {6,}.*\n)*? {10}evidence: :1-90 via GeneratedApi, :40\n/);
});

test("an unknown entrypoint is counted under its declaration when the row of its type states the cause, and one beside a known one of its file is a row", () => {
  const callers = callersValue();
  const finding = (path: string, line: number, endLine: number) => ({ status: "unknown" as const, reason: "unresolved" as const, evidence: [{ path, line, endLine }] });
  const cause = finding("src/Type.java", 1, 90);
  const unknown = (symbol: string, line: number, endLine: number, observation: ReturnType<typeof finding>): (typeof callers.entrypoints)[number] => ({ kind: "unknown", handler: { path: observation.evidence[0]!.path, symbol, line, endLine }, seeds: [0], depth: 1, confidence: 1, observations: [observation] });
  const entrypoints = entrypointsValue();
  if (entrypoints.entrypoints.status === "unknown") throw new Error("fixture");
  const known = "src/OrderController.java";
  const value = { ...entrypoints, entrypoints: factOf([...entrypoints.entrypoints.value, finding(known, 77, 78)]) };
  const text = renderComposition(resultOf([sourceFixture("entrypoints", { value }), sourceFixture("callers-local", { value: { ...callers, entrypoints: [...callers.entrypoints, unknown("Type", 1, 90, cause), unknown("Type.run", 10, 20, cause), unknown("Beside.run", 60, 62, finding(known, 60, 62))] } })]), "details");
  const under = (symbol: string) => new RegExp(`^ {4}\\d+-\\d+ N\\d+ ${symbol.replace(".", "\\.")}\\n((?: {6,}.*\\n)*)`, "m").exec(text)![1]!;
  assert.match(under("Type"), /reached unknown/);
  assert.match(under("Type.run"), /^ {6}\+1 unknown as its type is[^\n]*\n$/);
  assert.match(under("Beside.run"), /reached unknown/);
  assert.match(text, /77-78 unknown entrypoint finding/);
  assert.equal(text.match(/\+1 unknown as its type is/g)?.length, 1);
});

test("a composition counts a type that only contains a dependent, and names a trace target only when it selected no step", () => {
  const callers = callersValue();
  const holder: (typeof callers.symbols)[number] = { file: "src/Holder.java", symbol: "Holder", kind: "class", line: 3, depth: 1, confidence: 1, fanIn: 0, via: { file: "src/Holder.java", symbol: "Holder.find", lines: [], basis: "contains" } };
  const steps = [{ id: 0, depth: 0, file: "src/api.ts", symbol: "get", kind: "method", line: 10 }];
  const roots = [{ target: "src/api.ts:get", steps: [0] }, { target: "src/api.ts:gone", steps: [] }];
  const text = renderComposition(resultOf([
    sourceFixture("callers-local", { value: { ...callers, symbols: [...callers.symbols, holder, { ...holder, symbol: "Holder.find", kind: "method", line: 8, via: { ...holder.via!, basis: "call" } }] } }),
    sourceFixture("trace", { value: { roots, steps, readingPlan: { ranges: [], lines: 0 }, cost: { expanded: 1 } } }),
  ]), "details");
  assert.match(text, /\+1 enclosing class/);
  assert.match(text, /reached \[method\]/);
  assert.doesNotMatch(text, /reached[^\n]* \[class\]/);
  assert.match(text, /src\/api\.ts:gone/);
  assert.doesNotMatch(text, /src\/api\.ts:get/);
});

test("the receipt contains verification and complete repeat requests without duplicating findings or coverage", () => {
  const { result } = realCase("seven-families");
  const receipt = composeReceipt(result, "summary");
  assert.deepEqual(Object.keys(receipt).sort(), ["compositionSchema", "kind", "mode", "requests", "verification"]);
  assert.deepEqual(receipt.requests, result.requests);
  assert.deepEqual(receipt.verification, result.verification);
  assert.ok(result.coverage.limits.length > 0 && result.coverage.issues.length > 0);
});

test("every recorded declaration is stated by exactly one row, whatever sections cite it", () => {
  for (const result of [overlapResult, realCase("seven-families").result, realCase("handler-outline").result]) {
    const text = renderComposition(result, "details");
    for (const [index, entity] of result.graph.entities.entries()) {
      if (entity.kind !== "declaration") continue;
      const label = `N${index + 1}`;
      const rows = definition(text, label);
      assert.equal(rows.length, 1, `${label} declared once`);
      const at = lines(text).indexOf(rows[0]!);
      const rest = lines(text).slice(at + 1);
      const indent = rows[0]!.match(/^ */)![0].length;
      const end = rest.findIndex(line => line.match(/^ */)![0].length <= indent);
      const block = [rows[0], ...(end < 0 ? rest : rest.slice(0, end))].join("\n");
      for (const id of entity.anchors) {
        const anchor = result.graph.anchors.find(item => item.id === id)!;
        assert.ok(block.includes(anchor.symbol));
        assert.ok(block.includes(`${anchor.line}${anchor.endLine === undefined || anchor.endLine === anchor.line ? "" : `-${anchor.endLine}`}`));
      }
    }
  }
});

test("a context field shared by every read is stated once; a differing one names each value with its reads", () => {
  const { result } = realCase("seven-families");
  const text = renderComposition(result, "details");
  assert.equal(lines(text).filter(line => line.includes("trust untrusted")).length, 1);
  const producers = [...new Set(result.graph.reads.map(read => `${read.producer.name} ${read.producer.version}`))];
  assert.ok(producers.length > 1);
  for (const producer of producers) assert.ok(lines(text).some(line => line.includes(`producer ${producer}`) && /Q\d+/.test(line)), producer);
  assert.doesNotMatch(renderComposition(realCase("handler-outline").result, "details"), /producer/);
});

test("details states changed contract operations, unresolved workspace call sites and the changed operations a link calls", () => {
  const text = renderComposition(resultOf([sourceFixture("impact-workspace")]), "details");
  for (const required of ["api/openapi.yaml", "contract altered GET /orders/{id} operation getOrder; data changed: response", "contract removed DELETE /orders/{id}", "OrdersService.remote", "calls changed operations altered GET /orders/{id} (response)"]) assert.ok(text.includes(required), required);
});

test("an impact says which changes it does not hold; the ones it holds are rows", () => {
  assert.match(renderComposition(realCase("seven-families").result, "details"), /impact Q\d+: diff V3\.\.V2; no entrypoint changes; contract changes not provided$/m);
  assert.match(renderComposition(overlapResult, "details"), /impact Q\d+: diff V2\.\.V1$/m);
});

test("each relation or connection caveat is stated on the first object of its type", () => {
  const seven = renderComposition(realCase("seven-families").result, "details");
  for (const [text, needle, kind] of [[seven, "no breakage claim", "symbol-dependence"], [seven, "admitted link, not a consequence", "workspace-match"], [seven, "not an import", "file-use"], [renderComposition(overlapResult, "details"), "not proof of breakage", "change-dependent"]] as const) {
    const carrying = lines(text).filter(line => line.includes(needle));
    const first = lines(text).find(line => line.includes(kind) && (kind === "change-dependent" ? /\bC\d+/.test(line) : /\bL\d+/.test(line)));
    assert.ok(carrying.length > 0 && carrying[0] === first, `${kind}: ${text}`);
  }
});

test("a used import states once that the dependence is not proven to go through the import", () => {
  const importers = sourceFixture("importers", { value: { files: [{ file: "src/OrderService.java", importers: ["src/OrderController.java"], users: [], unresolvedNamers: [] }] } });
  const text = renderComposition(resultOf([importers, singleTargetCallers()]), "details");
  const carrying = lines(text).filter(line => line.includes("not proof of runtime dependence through this import"));
  assert.equal(carrying.length, 1);
  assert.match(carrying[0]!, /used-import/);
});

test("an unavailable verification or repeat request is stated in text; an available one is left to the receipt", () => {
  const { result } = realCase("handler-outline");
  assert.doesNotMatch(renderComposition(result, "details"), /verification unavailable|fresh-read|pinned-replay/);
  const unavailable: CompositionResult = { ...result, verification: { status: "unavailable", reason: "redacted-context" }, requests: result.requests.map(() => ({ status: "unavailable", reason: "redacted-context" })) };
  const text = renderComposition(unavailable, "details");
  assert.match(text, /verification unavailable \(redacted-context\)/);
  assert.equal(lines(text).filter(line => /^\s*S\d+ [^\n]*request unavailable \(redacted-context\)/.test(line)).length, result.graph.sources.length);
});

test("full text navigates the structured tables without a second listing", () => {
  const text = renderComposition(overlapResult, "full");
  for (const table of ["snapshots", "sources", "reads", "files", "anchors", "evidence", "parts", "entities", "bindings", "relations", "connections"]) {
    assert.match(text, new RegExp(`graph\\.${table}`));
  }
  assert.match(text, /coverage\.issues/);
  assert.doesNotMatch(text, /src\/OrderController\.java|GET \/orders/);
  assert.ok(blockBytes(lines(text)) < blockBytes(lines(renderComposition(overlapResult, "summary"))));
  for (const id of ["handler-outline", "seven-families"]) {
    const { result } = realCase(id);
    assert.ok(blockBytes(lines(renderComposition(result, "full"))) < blockBytes(lines(renderComposition(result, "summary"))), `${id}: full navigation is not a per-answer manual`);
  }
});

test("rendering is deterministic and independent of the merge order of the same requests", () => {
  const reversed = [...overlap].reverse();
  const sets = reversed.map((source) => normalizeSource(source, digest));
  const merged = materializeEvidence(sets.slice(1).reduce(mergeEvidence, sets[0]!), digest);
  const same = { ...overlapResult, graph: { ...merged.graph, sources: overlapResult.graph.sources } };
  for (const mode of ["summary", "details", "full"] as const) {
    assert.equal(renderComposition(overlapResult, mode), renderComposition(overlapResult, mode));
    assert.equal(renderComposition(same, mode), renderComposition(overlapResult, mode));
  }
});

test("summary lists every declaration of an outline file, children included, as the outline summary does", () => {
  const text = renderComposition(resultOf([uniqueOutline()]), "summary");
  const [file] = outlineValue().files;
  assert.ok(file);
  const listed = file.declarations.filter((_, index) => index !== 2).flatMap(declaration => [declaration, ...(declaration.children ?? [])]);
  for (const declaration of listed) assert.match(text, new RegExp(`${declaration.line}-${declaration.endLine} N\\d+ [^\\n]*${declaration.name}`));
  assert.match(text, new RegExp(`outline ${listed.length} declarations`));
});

test("summary locates an unknown entrypoint finding by its evidence", () => {
  const text = renderComposition(resultOf([sourceFixture("entrypoints")]), "summary");
  assert.match(text, /src\/Dynamic\.java[\s\S]*4 unknown entrypoint finding \(unresolved\)/);
});

test("summary states a reached entrypoint under the declaration that handles it", () => {
  const text = renderComposition(resultOf([singleTargetCallers()]), "summary");
  const block = text.slice(text.indexOf(" OrderController.one\n"), text.indexOf("src/OrderService.java\n"));
  assert.match(block, /^ {6}reached http-route GET \/orders; seeds N\d+ /m);
});

test("summary states cuts and details retains their places", () => {
  const importers = sourceFixture("importers", { fact: factOf(importersValue(), { cuts: [{ kind: "unresolved-link", at: ["src/dyn.ts"], reason: "callee-unknown", reach: { kind: "anything" } }] }) });
  const result = resultOf([importers, sourceFixture("impact-local")]);
  const summary = renderComposition(result, "summary");
  assert.match(summary, /unresolved-link callee-unknown/);
  assert.match(summary, /depth \(limit 2\)/);
  const details = renderComposition(result, "details");
  for (const place of ["src/dyn.ts", "src/Root.java", "src/Report.java"]) assert.ok(details.includes(place), place);
});

test("an unknown entrypoint finding keeps the evidence it does not share with another finding of its source", () => {
  const shared = { path: "src/Dynamic.java", line: 4 };
  const entrypoints = factOf([{ status: "complete", value: { kind: "job", name: "scheduled cron=0 * * * *", trigger: { attribute: "cron", value: "0 * * * *" }, handler: { path: "src/Jobs.java", symbol: "Jobs.tick", line: 20, endLine: 22 } }, evidence: [shared] }, { status: "unknown", reason: "unresolved", evidence: [shared, { path: "src/Lost.java", line: 9 }] }]) as ReturnType<typeof entrypointsValue>["entrypoints"];
  const result = resultOf([sourceFixture("entrypoints", { value: { entrypoints } })]);
  const summary = renderComposition(result, "summary");
  assert.ok(summary.includes("src/Lost.java:9") || /\d+ places?/.test(summary));
  assert.match(renderComposition(result, "details"), /src\/Lost\.java:9/);
});

test("a link the workspace map and a workspace callers answer both admit is one workspace-match relation with two attestations, and no link line repeats it", () => {
  const callers = workspaceImpactValue("callers");
  const shared = callers.links[0]!.link;
  const map = sourceFixture("workspace", { value: { ...workspaceValue(), repositorySnapshots: callers.repositorySnapshots, sections: {}, candidates: [], unserved: [], links: [shared], unlinked: [] } });
  const result = resultOf([map, sourceFixture("callers-workspace")]);
  const matches = result.graph.relations.filter(relation => relation.value.kind === "workspace-match" && relation.value.from.symbol === shared.from.symbol);
  assert.equal(matches.length, 1);
  assert.equal(matches[0]!.attestations.length, 2);
  const text = renderComposition(result, "details");
  const naming = lines(text).filter(line => line.includes(`${shared.from.symbol} →`));
  assert.equal(naming.length, 1, text);
  assert.match(naming[0]!, /workspace-match/);
});

test("an unlinked call site that states its HTTP method is rendered with it", () => {
  const text = renderComposition(resultOf([sourceFixture("workspace")]), "details");
  assert.match(text, /24 unmatched call OrdersService\.gone http GET "\/orders\/gone"/);
});

test("targeted summary separates enumerated context from joined answers", () => {
  const result = resultOf([sourceFixture("entrypoints"), singleTargetCallers()]);
  const summary = renderComposition(result, "summary");
  assert.match(summary, /reached-handler/);
  assert.match(summary, /http-route GET \/orders/);
  assert.match(summary, /unknown entrypoint finding \(unresolved\)/);
  assert.match(summary, /\/orders \(aux\)/);
  assert.match(summary, /other (?:subjects|relations|connections):/);
  const details = renderComposition(result, "details");
  for (const item of ["kafka orders", "Jobs.tick", "/orders (aux)"]) assert.ok(details.includes(item), item);
});

test("with no read that declares a subject, summary lists every enumerated observation", () => {
  const text = renderComposition(resultOf([sourceFixture("entrypoints")]), "summary");
  for (const listed of ["kafka orders", "Jobs.tick", "/orders (aux)"]) assert.ok(text.includes(listed), `${listed}:\n${text}`);
  assert.doesNotMatch(text, /Enumeration context/);
});

test("summary presents sources and joined connections before their relations", () => {
  const result = resultOf([sourceFixture("importers"), sourceFixture("entrypoints"), singleTargetCallers()]);
  const text = renderComposition(result, "summary");
  const all = lines(text);
  const source = all.findIndex(line => /^\s*S3 callers\/local/.test(line));
  const connection = all.findIndex(line => /\bC\d+ reached-handler/.test(line));
  const relation = all.findIndex(line => /\bL\d+ file-import/.test(line));
  assert.ok(source >= 0 && connection > source && relation > connection, text);
  const alone = renderComposition(resultOf([sourceFixture("importers"), uniqueOutline()]), "summary");
  assert.match(alone, /S1 importers/);
  assert.match(alone, /S2 outline/);
});

test("subject labels are declared once before their references", () => {
  const text = renderComposition(overlapResult, "details");
  const route = lines(text).find(line => /N\d+ http-route GET \/orders;/.test(line));
  assert.ok(route);
  const label = /N\d+/.exec(route)![0];
  const definitions = definition(text, label);
  assert.equal(definitions.length, 1);
  assert.equal(definitions[0], route);
  const first = lines(text).findIndex(line => new RegExp(`\\b${label}\\b`).test(line));
  assert.equal(lines(text)[first], route);
  assert.ok(lines(text).slice(first + 1).some(line => new RegExp(`\\b${label}\\b`).test(line)));
});

test("sources without connections are never attributed to a connection", () => {
  for (const id of ["seven-families", "workspace-link-cut", "imports-vs-symbols"]) {
    const { result } = realCase(id);
    const text = renderComposition(result, "summary");
    const isolated = result.graph.sources.filter(source => !result.graph.connections.some(connection => connection.supports.some(support => support.source === source.id)));
    for (const source of isolated) {
      const label = `S${source.requestIndex + 1}`;
      assert.ok(definition(text, label).length === 1);
      for (const line of lines(text).filter(line => /\bC\d+ (?:reached-handler|handler-declaration|change-dependent|shared-file-import|used-import|shared-support|linked-entrypoint):/.test(line))) {
        const sources = /\[([^\]]*)\]/.exec(line)?.[1]?.split(", ") ?? [];
        assert.ok(!sources.includes(label), `${id}: ${label} incorrectly attached to ${line}`);
      }
    }
  }
});

test("composed unresolved rows retain the diagnostic and causal evidence", () => {
  const text = renderComposition(resultOf([sourceFixture("impact-workspace")]), "details");
  assert.match(text, /unresolved call OrdersService\.remote[^\n]*destination-undecidable[^\n]*read/);
  assert.match(text, /\(library\)\/lib\/Client\.java:17/);
});

test("composition text retains dependency selection diagnostics next to their cuts", () => {
  const value = workspaceValue();
  const section = value.sections.web;
  assert.ok(section && section.status !== "unknown");
  const cut = { kind: "unresolved-link" as const, reason: "dependency-unresolved" as const, reach: { kind: "anything" as const }, at: ["pom.xml", "pom.xml:4"], dependency: { name: "com.acme:clients", reason: "unproven-coordinates" as const, candidates: ["clients"] } };
  const result = resultOf([sourceFixture("workspace", { value: { ...value, sections: { ...value.sections, web: { ...section, status: "partial", cuts: [cut] } } } })]);
  for (const mode of ["summary", "details"] as const) assert.match(renderComposition(result, mode), /com.acme:clients.*unproven-coordinates.*clients/);
});

test("details states a trace step's effects with their targets and lines", () => {
  const text = renderComposition(resultOf([sourceFixture("trace")]), "details");
  assert.match(text, /trace #1/);
  assert.match(text, /34 http GET \/stock\/\{\}/);
  assert.match(text, /36 message kafka orders\.found/);
});

test("a trace step states its unplaced requests without an empty effects section, and the calls nothing names", () => {
  const site: UnresolvedCallSite = { path: "src/api.ts", line: 12, symbol: "get", transport: "http", reason: "unresolved", evidence: [{ path: "src/api.ts", line: 12, column: 3 }], stated: { method: "GET", path: "/orders" }, deferred: true };
  const value = { roots: [], steps: [{ id: 0, depth: 0, file: "src/api.ts", symbol: "get", kind: "method", line: 10, unresolvedEffects: [site], external: [{ kind: "global" as const, names: ["fetch"] }, { kind: "unnamed" as const, names: ["rows.at", "rows.flat"] }] }], readingPlan: { ranges: [], lines: 0 }, cost: { expanded: 1 } };
  const result = resultOf([sourceFixture("trace", { value })]);
  for (const mode of ["summary", "details"] as const) {
    const text = renderComposition(result, mode);
    assert.match(text, /src\/api\.ts\n(?: {4,}.*\n)* +12 unresolved request GET \/orders deferred/);
    assert.match(text, /^ {8}external unnamed: rows\.at, rows\.flat$/m);
    assert.match(text, /external global: fetch/);
    assert.doesNotMatch(text, /effects \(0\)/);
  }
});

test("consequences: an unknown finding is named a consequence finding, and a use and a derived change state their place and handler", () => {
  const result = resultOf([consequencesSource()]);
  const summary = renderComposition(result, "summary");
  assert.match(summary, /unknown consequence finding \(unresolved\)/);
  assert.ok(summary.includes(FRONTIER_PLACE.path));
  assert.doesNotMatch(summary, /unknown entrypoint finding/);
  const details = renderComposition(result, "details");
  assert.match(details, /use GET \/api\/orders\/\{id\} response customer: incompatible/);
  assert.ok(details.includes(TEMPLATE_FILE));
  assert.match(details, /derived contract GET \/api\/orders\/\{id\} customer/);
});

function relatesEffectToLink(result: ReturnType<typeof resultOf>): boolean {
  const kindOf = (id: string) => result.graph.parts.find(p => p.id === id)?.kind;
  return result.graph.connections.some(c => c.rule === "shared-support" && c.parts.some(id => kindOf(id) === "trace-step") && c.parts.some(id => kindOf(id) === "workspace-link"));
}

test("trace effects share call-place evidence with links across compatible sources", () => {
  const workspace = workspaceValue();
  const from = workspace.links[0]!.from;
  from.column = 9;
  const snapshot = workspace.repositorySnapshots.find(item => item.repo === from.repo)!.snapshot;
  const trace = sourceFixture("trace", { value: { roots: [{ target: `${from.file}:run`, steps: [0] }], steps: [{ id: 0, depth: 0, file: from.file, symbol: "run", kind: "method", line: 1, endLine: 40, effects: [{ kind: "http", line: from.line, column: 9, target: { method: "GET", path: "/orders" } }] }], readingPlan: { ranges: [], lines: 0 }, cost: { expanded: 1 } } });
  trace.read.fact.snapshot = snapshot;
  const result = resultOf([trace, sourceFixture("workspace", { value: workspace })]);
  assert.equal(relatesEffectToLink(result), true);
  assert.match(renderComposition(resultOf([trace]), "summary"), /http GET \/orders/);
  if (trace.read.fact.status !== "unknown") trace.read.fact.value.steps[0]!.effects![0]!.column = 27;
  assert.equal(relatesEffectToLink(resultOf([trace, sourceFixture("workspace", { value: workspace })])), false);
});

test("line-only call places never relate a trace effect to a workspace link", () => {
  const w = workspaceValue();
  const value = { roots: [], steps: [{ id: 0, depth: 0, file: "src/OrderService.java", symbol: "find", kind: "method", line: 31, effects: [{ kind: "http" as const, line: 34, target: { method: "GET" as const, path: "/a" } }] }], readingPlan: { ranges: [], lines: 0 }, cost: { expanded: 1 } };
  w.links = [{ ...w.links[0]!, from: { repo: "shop", file: "src/OrderService.java", line: 34, symbol: "other" } }];
  const result = resultOf([sourceFixture("trace", { value }), sourceFixture("workspace", { value: w })]);
  assert.equal(relatesEffectToLink(result), false);
});
