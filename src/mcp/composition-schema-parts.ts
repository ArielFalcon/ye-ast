import { dependencyDiagnostic } from "./dependency-schema.ts";
/**
 * Closed runtime schemas of the domain values a composition carries: shared fact fields, snapshot and
 * read owners, and every `Part` variant. Private to composition-schema.ts; every object is strict and every optional
 * field exact, so an unknown key or an `undefined` member is rejected instead of passed through.
 */
import { z } from "zod";
import { HTTP_METHODS } from "../core/domain/entrypoints/http-route.ts";
import { PARSE_STRICT_TYPES } from "../core/domain/entrypoints/route-parameter.ts";
import { CALL_SITE_CAUSES } from "../core/domain/topology/call-site.ts";
import { SUMMARY_CAUSES } from "../core/domain/topology/request-summary.ts";
import { CUT_REASONS, CUT_SUB_REASONS, TRUST_MODES, UNKNOWN_REASONS, type DeclaredConfig } from "../core/domain/shared/fact.ts";
import type { Part } from "../core/ports/evidence-composition.port.ts";
import { compositionIdSchema as idOf } from "./composition-id-schema.ts";

export const ids = {
  source: idOf("s1"), read: idOf("r1"), snapshot: idOf("v1"), file: idOf("f1"), anchor: idOf("a1"), evidence: idOf("e1"),
  part: idOf("p1"), entity: idOf("n1"), relation: idOf("l1"), connection: idOf("c1"), composition: idOf("mcp-c1"),
  recovery: idOf("mcp-r1"),
};

const int = z.int();
const count = z.int().min(0);
const strings = z.array(z.string());
const propagatedPlaces = z.array(z.strictObject({ kind: z.enum(["body", "leaf"]), file: z.string(), line: count, column: count }));
const issuingPlaces = z.array(z.strictObject({ file: z.string(), line: count, column: count }));
const recordedCollectionState = z.discriminatedUnion("state", [z.strictObject({ state: z.literal("absent") }), z.strictObject({ state: z.literal("present"), count })]);

export const unknownReason = z.enum(UNKNOWN_REASONS);
const cutReach = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("anything"), runtime: z.enum(["java", "typescript"]).exactOptional() }),
  z.strictObject({ kind: z.literal("callers-of"), declarations: strings }),
  z.strictObject({ kind: z.literal("call-at"), place: z.string() }),
  z.strictObject({ kind: z.literal("module"), importer: z.string(), specifiers: z.array(z.strictObject({ specifier: z.string(), package: z.boolean().exactOptional() })) }),
  z.strictObject({ kind: z.literal("call-site"), transport: z.string(), method: z.string().exactOptional(), template: z.string().exactOptional() }),
]);
export const cut = z.strictObject({
  kind: z.enum(["depth", "hub", "caller-budget", "node-cap", "unresolved-link", "build-output", "deadline", "section", "not-exported", "no-extractor"]),
  at: strings,
  reason: z.enum(CUT_REASONS),
  subReason: z.enum(CUT_SUB_REASONS).exactOptional(),
  cause: strings.exactOptional(),
  reach: cutReach,
  dependency: dependencyDiagnostic.exactOptional(),
  limit: z.number().exactOptional(),
});
export const snapshotRef = z.discriminatedUnion("kind", [
  z.strictObject({ repo: z.string(), kind: z.literal("sha"), sha: z.string() }),
  z.strictObject({ repo: z.string(), kind: z.literal("live"), head: z.string(), stateId: z.string() }),
]);
export const evidenceValue = z.strictObject({
  path: z.string(), line: int, column: int.exactOptional(), endLine: int.exactOptional(), via: z.string().exactOptional(), confidence: z.number().exactOptional(),
});
export const producer = z.strictObject({ name: z.string(), version: z.string() });
export const schemaVersion = z.templateLiteral([z.int().min(0), ".", z.int().min(0), ".", z.int().min(0)]);
export const factInputs = z.strictObject({
  trust: z.enum(TRUST_MODES),
  scope: z.string(),
  declaredScope: z.strictObject({
    languages: strings, frameworks: strings, include: strings, exclude: strings, ignored: z.literal("git").exactOptional(),
  }),
  content: z.string(),
  config: z.string(),
  declaredConfig: z.strictObject({
    walk: z.strictObject({ depth: z.number().exactOptional(), hubFanIn: z.number().exactOptional(), expansions: z.number().exactOptional() }).exactOptional(),
    targets: strings.exactOptional(),
    files: strings.exactOptional(),
    focus: strings.exactOptional(),
    changed: strings.exactOptional(),
    hypotheses: strings.exactOptional(),
    base: z.string().exactOptional(),
    head: z.string().exactOptional(),
    exportBudget: z.strictObject({ maxEntries: z.number(), maxBytes: z.number() }).exactOptional(),
  }),
  origin: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("full") }), z.strictObject({ kind: z.literal("sync"), base: z.string() })]).exactOptional(),
  engines: z.record(z.string(), z.string()),
  buildOutputs: z.array(z.strictObject({ kind: z.enum(["node-modules", "java-sources", "jdk"]), at: z.string(), verified: z.boolean(), digest: z.string(), jdk: z.strictObject({ vendor: z.string().exactOptional(), version: z.string(), feature: z.number(), basis: z.literal("declared-jdk") }).exactOptional() })).exactOptional(),
});

/** The strict schema refuses a key the fact may carry, so it names every key of `DeclaredConfig`, and only those. */
type SameKeys<A, B> = [keyof A] extends [keyof B] ? ([keyof B] extends [keyof A] ? true : false) : false;
true satisfies SameKeys<z.infer<typeof factInputs>["declaredConfig"], DeclaredConfig>;

const ownerBase = [
  z.strictObject({ kind: z.literal("fact") }),
  z.strictObject({ kind: z.literal("entrypoints") }),
  z.strictObject({ kind: z.literal("section"), repo: z.string() }),
] as const;
export const recordedReadKind = z.enum(["discovery", "trigger", "upstream", "downstream"]);
/** Who holds cuts: the fact, its entrypoints or a section; a read under a section holds none. */
export const cutOwner = z.discriminatedUnion("kind", ownerBase);
/** A coverage or issue owner of a read: never carries the recorded read kind. */
export const publicReadOwner = z.discriminatedUnion("kind", [...ownerBase, z.strictObject({ kind: z.literal("read"), repo: z.string(), index: count })]);
/** A read record's owner: a `read` owner keeps the kind its section recorded. */
export const readOwner = z.discriminatedUnion("kind", [...ownerBase, z.strictObject({ kind: z.literal("read"), repo: z.string(), index: count, readKind: recordedReadKind })]);

export const support = z.strictObject({ source: ids.source, read: ids.read, pointer: z.string().regex(/^(\/([^~/]|~[01])*)*$/) });
export const supports = z.array(support).min(1);
export const evidenceOrigin = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("snapshot"), snapshot: ids.snapshot }),
  z.strictObject({ kind: z.literal("query-context"), read: ids.read }),
]);
export const snapshotVectorEntry = z.strictObject({ repo: z.string(), snapshot: ids.snapshot });

const evidenceList = z.array(ids.evidence);
function evidenceFinding<T extends z.ZodType>(value: T) {
  return z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("complete"), value, evidence: evidenceList }),
    z.strictObject({ status: z.literal("unknown"), reason: unknownReason, evidence: evidenceList }),
  ]);
}

const httpMethod = z.enum(HTTP_METHODS);
const changedOperation = {
  change: z.enum(["added", "removed", "altered"]), method: httpMethod, path: z.string(), operationId: z.string().exactOptional(),
  document: z.string(), line: int, parts: z.array(z.enum(["request", "response"])).exactOptional(),
};
const protocol = z.enum(["kafka", "rabbit", "jms", "event", "nats"]);
export const entrypointKind = z.enum(["http-route", "ui-route", "listener", "job", "callback"]);
const basePathKeys = z.strictObject({ contextPath: z.string().exactOptional(), servletPath: z.string().exactOptional(), webfluxBasePath: z.string().exactOptional() });
const routeGuard = z.strictObject({ name: z.string(), path: z.string().exactOptional(), external: z.literal(true).exactOptional() });
const accessSource = z.enum(["handler-annotations", "request-filters"]);
const entryData = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("http-route"), name: z.string(), method: httpMethod, path: z.string(), version: z.string().exactOptional(),
    handler: ids.anchor, basePath: evidenceFinding(z.strictObject({ default: basePathKeys, profiles: z.record(z.string(), basePathKeys) })),
    access: z.strictObject({ read: z.array(accessSource), unread: z.array(accessSource), rules: z.array(z.strictObject({ annotation: z.string(), on: z.enum(["method", "class"]), values: z.union([z.array(z.string()), z.literal("unread")]) })) }).exactOptional(),
  }),
  z.strictObject({
    kind: z.literal("ui-route"), name: z.string(), path: z.string(), outlet: z.string().exactOptional(),
    component: z.union([ids.anchor, z.literal("unknown")]),
    guards: z.array(routeGuard),
    resolvers: z.array(routeGuard).exactOptional(),
    exitGuards: z.array(routeGuard).exactOptional(),
  }),
  z.strictObject({ kind: z.literal("listener"), name: z.string(), protocol, destination: z.string(), handler: ids.anchor }),
  z.strictObject({ kind: z.literal("job"), name: z.string(), trigger: z.strictObject({ attribute: z.string(), value: z.string() }), handler: ids.anchor }),
  z.strictObject({ kind: z.literal("callback"), name: z.string(), contract: z.strictObject({ type: z.string(), member: z.string().exactOptional() }), handler: ids.anchor }),
]);
export const comparisonRef = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("available"), value: z.strictObject({ repo: z.string(), mergeBase: z.string(), head: ids.snapshot }) }),
  z.strictObject({ status: z.literal("unavailable"), reason: z.literal("missing-provenance"), read: ids.read }),
]);
export const symbolNameRef = z.strictObject({ file: ids.file, symbol: z.string() });
export const dependenceBasis = z.enum(["call", "reference", "contains", "dispatch", "relation", "import"]);
const dependence = { target: symbolNameRef, lines: z.array(int).exactOptional(), basis: dependenceBasis };
const originReference = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("present"), index: count, part: ids.part }),
  z.strictObject({ status: z.literal("missing"), index: int }),
]);
export const moduleVia = z.strictObject({
  file: z.string(), line: int, specifier: z.string(), kind: z.enum(["import", "reexport"]), typeOnly: z.boolean(),
  form: z.enum(["dynamic-import", "type-query"]).exactOptional(),
});
export const callLocation = z.strictObject({ file: ids.file, line: int, column: int.exactOptional(), endLine: int.exactOptional() });
const requestUrlPart = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), text: z.string() }),
  z.strictObject({ kind: z.literal("runtime"), encoded: z.literal(true).exactOptional() }),
  z.strictObject({ kind: z.literal("unknown"), cause: z.enum(SUMMARY_CAUSES), evidence: z.array(evidenceValue) }),
]);
const stated = z.strictObject({ method: httpMethod, path: z.string().exactOptional(), expressions: z.array(z.array(requestUrlPart)).exactOptional() });
const transport = z.enum(["http", "event"]);
const httpTarget = z.strictObject({ method: httpMethod, path: z.string(), base: z.string().exactOptional() });
const eventTarget = z.strictObject({ protocol, destination: z.string(), role: z.literal("publish") });
export const callSiteDiagnostic = z.strictObject({
  cause: z.enum(CALL_SITE_CAUSES),
  source: z.enum(["not-read", "read"]).exactOptional(),
  unreadableSources: z.array(evidenceValue).exactOptional(),
  alternatives: z.array(z.string()).exactOptional(),
});
export const unresolvedCallSiteSchema = z.strictObject({
  path: z.string(), line: int, column: int.exactOptional(), endLine: int.exactOptional(), symbol: z.string(), transport,
  reason: unknownReason, evidence: z.array(evidenceValue), diagnostic: callSiteDiagnostic.exactOptional(),
  via: z.string().exactOptional(), stated: stated.exactOptional(), deferred: z.literal(true).exactOptional(),
});

export const inheritedGapSchema = z.strictObject({
  causePlace: evidenceValue, reason: unknownReason, transport, diagnostic: callSiteDiagnostic, via: z.string().exactOptional(),
  callers: z.array(z.strictObject({
    path: z.string(), line: int, column: int.exactOptional(), endLine: int.exactOptional(), symbol: z.string(),
    stated: stated.exactOptional(), deferred: z.literal(true).exactOptional(), through: z.array(evidenceValue).exactOptional(),
  })),
});

export const linkDrift = z.array(z.strictObject({ segment: z.string(), parameter: z.string(), type: z.enum(PARSE_STRICT_TYPES) }));
export const linkBasis = z.enum(["exact", "base-path", "suffix", "event-destination", "gateway-prefix", "route-overlap"]);
export const linkEndpoints = {
  from: z.strictObject({ ...callLocation.shape, repo: z.string(), symbol: z.string(), place: ids.evidence.exactOptional() }),
  to: <H extends z.ZodType>(handler: H) => z.strictObject({ repo: z.string(), kind: entrypointKind, name: z.string(), handler }),
};
const outwardKind = z.enum(["http-host", "path-prefix", "configuration-url", "destination", "dependency", "remote", "registry"]);
export const candidateBasis = z.enum(["exact-name", "artifact", "remote", "route-overlap", "event-destination", "link"]);
const workspaceSource = z.enum(["request", "persisted", "none"]);
const gateway = z.strictObject({ prefix: z.string(), repo: z.string(), basis: z.enum(["gateway-prefix", "route-overlap"]) });
const vector = z.array(snapshotVectorEntry);
const workspaceContext = z.union([
  z.strictObject({
    family: z.literal("workspace"),
    workspace: z.strictObject({ repos: strings, gateways: z.array(gateway), source: workspaceSource }),
    repositorySnapshots: vector,
  }),
  z.strictObject({
    family: z.enum(["impact", "callers"]),
    workspace: z.strictObject({
      repos: strings,
      gateways: z.array(gateway),
      unmatchedGateways: z.array(z.strictObject({ prefix: z.string(), repo: z.string() })),
      unserved: strings,
      source: workspaceSource,
    }),
    trigger: z.strictObject({ repo: z.string(), mergeBase: z.string().exactOptional() }),
    repositorySnapshots: vector,
  }),
  z.strictObject({ family: z.literal("decisions"), source: workspaceSource, repositories: vector }),
]);
const decisionOption = z.strictObject({
  value: z.string(),
  basis: z.enum(["exact-name", "artifact", "remote", "route-overlap", "event-destination", "link", "default-branch", "origin"]).exactOptional(),
  evidence: evidenceList,
  recommended: z.boolean(),
});
const fileCategory = z.enum(["importers", "reexporters", "dynamicImporters", "typeImporters", "users", "unresolvedNamers"]);
const fileDependencyCategory = z.enum(["importer", "reexporter", "dynamic-importer", "type-importer", "user", "unresolved-namer", "outline-import"]);

const useFields = { relations: z.array(z.string()), at: z.array(z.strictObject({ line: int, column: int.exactOptional() })) };
const outlineUse = z.union([
  z.strictObject({ declaration: z.strictObject({ anchor: ids.anchor, kindName: z.string() }), ...useFields }),
  z.strictObject({ module: z.string(), ...useFields }),
  z.strictObject({ global: z.string(), ...useFields }),
]);

const outlineImport = z.strictObject({
  line: int,
  endLine: int,
  specifier: z.string().exactOptional(),
  kind: z.enum(["import", "reexport"]),
  form: z.enum(["dynamic-import", "type-query", "require", "import-equals"]).exactOptional(),
  typeOnly: z.boolean(),
  target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("repository"), dependency: ids.part }),
    z.strictObject({ kind: z.literal("external"), module: z.string() }),
    z.strictObject({ kind: z.literal("unresolved"), reason: z.string() }),
  ]),
  bindings: z.array(z.strictObject({
    local: z.string().exactOptional(),
    imported: z.string(),
    typeOnly: z.literal(true).exactOptional(),
    declaration: z.strictObject({ anchor: ids.anchor, kindName: z.string() }).exactOptional(),
  })),
});

// The consequence parts: the verdicts and use operations of the analysis as it records them, with every place an evidence id.

const absence = z.enum(["null", "undefined"]);
const literal = z.union([z.string(), z.number(), z.boolean()]);
const equalityOperator = z.enum(["===", "!==", "==", "!="]);
const predicate = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("truthy") }),
  z.strictObject({ kind: z.literal("absence"), operator: equalityOperator, absence }),
  z.strictObject({ kind: z.literal("literal"), operator: equalityOperator, literal }),
  z.strictObject({ kind: z.literal("typeof"), operator: equalityOperator, type: z.string() }),
  z.strictObject({ kind: z.literal("array") }),
  z.strictObject({ kind: z.literal("one-of"), literals: z.array(literal), absences: z.array(absence) }),
]);
/** One access step or one way a use ends: the kinds never overlap, so one union serves `operation` and a verdict's `failing`. */
const accessStep = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("member"), name: z.string(), optional: z.boolean() }),
  z.strictObject({ kind: z.literal("keyed"), key: z.union([z.string(), z.number()]).exactOptional(), optional: z.boolean() }),
  z.strictObject({ kind: z.literal("call"), optional: z.boolean() }),
]);
const useEnd = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({ kind: z.literal("iterate"), tolerates: z.array(absence) }),
  z.strictObject({ kind: z.literal("destructure"), shape: z.enum(["object", "array"]) }),
  z.strictObject({ kind: z.literal("compare"), operator: z.string(), literal: literal.exactOptional() }),
  z.strictObject({ kind: z.literal("coerce"), operator: z.string() }),
  z.strictObject({ kind: z.literal("consume"), as: z.enum(["shown", "handed-on"]), detail: z.string().exactOptional() }),
  z.strictObject({ kind: z.literal("unmodelled"), detail: z.string() }),
]);
const failing = z.discriminatedUnion("kind", [...accessStep.options, ...useEnd.options]);
const placedGuard = { covers: strings, evidence: ids.evidence };
const guard = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["condition", "early-exit", "optional-chain"]), test: predicate, holds: z.boolean(), ...placedGuard }),
  z.strictObject({
    kind: z.literal("fallback"), test: predicate, holds: z.boolean(), ...placedGuard,
    replacement: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("literal"), value: z.json() }), z.strictObject({ kind: z.literal("opaque") })]),
  }),
  z.strictObject({ kind: z.enum(["non-null-assertion", "type-guard", "assertion", "instanceof", "case", "reassigned"]), ...placedGuard }),
]);
const useVerdict = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("incompatible"), witness: z.string(), at: int, failing, capability: z.enum(["readable", "function", "iterable"]), replacement: z.json().exactOptional() }),
  z.strictObject({ kind: z.literal("admits"), guards: z.array(guard) }),
  z.strictObject({ kind: z.literal("review"), reason: z.enum(["consumed", "unmodelled-sink", "removed-behind-guard", "opaque-guard", "unknown-value", "opaque-replacement", "retired-literal", "meaning"]) }),
]);
const producerVerdict = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("incompatible"),
    witness: z.strictObject({ value: z.string(), at: ids.evidence, conditions: z.array(z.strictObject({ expression: z.string(), holds: z.boolean(), at: ids.evidence })) }),
  }),
  z.strictObject({ kind: z.literal("admits") }),
  z.strictObject({ kind: z.literal("review"), reason: z.enum(["frontier", "approximate", "no-origin", "stops-being-read"]) }),
]);
const flowStep = z.enum([
  "http-call", "response-body", "return", "caller", "pipe", "map", "subscribe", "await", "to-signal", "assign", "fallback", "argument", "resource",
  "iterate", "resolver-input", "input", "route-data", "template-binding", "template-read",
]);
const hop = z.strictObject({ step: flowStep, evidence: ids.evidence, rewrite: z.array(z.strictObject({ from: strings, to: strings })).exactOptional() });
const hypothesisIdentity = z.strictObject({ method: z.string(), path: z.string(), target: z.string(), property: z.string() });
const consequenceLink = z.strictObject({
  id: z.string(), basis: linkBasis, call: z.strictObject({ ...callLocation.shape, symbol: z.string() }), handler: ids.anchor,
});

const part = <K extends string, S extends z.ZodRawShape>(kind: K, shape: S) =>
  z.strictObject({ kind: z.literal(kind), id: ids.part, supports, ...shape });

/** Every `Part` variant, discriminated by `kind`. */
export const partSchema = z.discriminatedUnion("kind", [
  part("entrypoint", { entry: entryData, evidence: evidenceList }),
  part("unknown-finding", { reason: unknownReason, evidence: evidenceList }),
  part("seed", { anchor: ids.anchor, basis: z.enum(["lines", "top-level", "resource", "requested"]), comparison: comparisonRef.exactOptional() }),
  part("symbol-reach", {
    anchor: ids.anchor, kindName: z.string(), depth: count, confidence: z.number(), fanIn: count,
    via: z.strictObject({ ...dependence, asked: z.literal(true).exactOptional() }).exactOptional(),
    also: z.array(z.strictObject({ ...dependence, confidence: z.number() })).exactOptional(),
  }),
  z.discriminatedUnion("kindName", [
    part("entrypoint-reach", { kindName: entrypointKind, name: z.string().exactOptional(), handler: ids.anchor, depth: count, confidence: z.number(), seeds: z.array(originReference) }),
    part("entrypoint-reach", { kindName: z.literal("unknown"), handler: ids.anchor, depth: count, confidence: z.number(), seeds: z.array(originReference), observations: z.tuple([z.strictObject({ status: z.literal("unknown"), reason: unknownReason, evidence: evidenceList })]).rest(z.strictObject({ status: z.literal("unknown"), reason: unknownReason, evidence: evidenceList })) }),
  ]),
  part("entrypoint-change", { change: z.enum(["added", "removed", "altered"]), kindName: entrypointKind, name: z.string(), handler: ids.anchor, comparison: comparisonRef }),
  part("contract-change", { contract: z.strictObject({ ...changedOperation, handlers: z.array(ids.anchor).exactOptional() }), comparison: comparisonRef }),
  part("module-origin", { comparison: comparisonRef, file: z.string(), change: z.enum(["added", "modified", "deleted"]) }),
  part("module-reach", { file: ids.file, side: z.enum(["base", "head"]), depth: count, origins: z.array(originReference), via: moduleVia.exactOptional() }),
  part("file-dependency", { from: ids.file, to: ids.file, category: fileDependencyCategory }),
  part("file-query", { file: ids.file, categories: z.array(z.strictObject({ name: fileCategory, collection: recordedCollectionState })) }),
  part("outline-declaration", { anchor: ids.anchor, kindName: z.string(), placement: z.strictObject({ kind: z.literal("unplaced"), reason: z.literal("unresolved-container"), at: z.strictObject({ line: int, column: int }) }).exactOptional(), children: z.array(ids.part).exactOptional(), uses: z.array(outlineUse).exactOptional(), unproved: z.literal(true).exactOptional() }),
  part("outline-file", { file: ids.file, declarations: z.array(ids.part), imports: z.array(outlineImport) }),
  part("unheld-file", { file: ids.file }),
  part("trace-step", {
    anchor: ids.anchor, kindName: z.string(), step: count, depth: count, parent: count.exactOptional(), seen: count.exactOptional(),
    at: z.strictObject({ line: count, column: count.exactOptional() }).exactOptional(),
    via: z.enum(["call", "own-member", "reference", "member", "dispatch", "template"]).exactOptional(),
    deferred: z.literal(true).exactOptional(),
    leaves: z.array(z.strictObject({ anchor: ids.anchor, deferred: z.literal(true).exactOptional() })).exactOptional(),
    external: z.array(z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("import"), module: z.string(), names: strings }),
      z.strictObject({ kind: z.enum(["global", "unnamed"]), names: strings }),
    ])).exactOptional(),
    alternatives: z.array(ids.anchor).exactOptional(),
    unresolvedEffects: z.array(unresolvedCallSiteSchema).exactOptional(),
    effects: z.array(z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("http"), line: count, column: count.exactOptional(), target: httpTarget, authority: z.literal("undecided").exactOptional(), deferred: z.literal(true).exactOptional(), place: ids.evidence.exactOptional() }),
      z.strictObject({ kind: z.literal("message"), line: count, column: count.exactOptional(), target: eventTarget, deferred: z.literal(true).exactOptional(), place: ids.evidence.exactOptional() }),
      z.strictObject({ kind: z.literal("data"), line: count, column: count.exactOptional(), operation: z.string(), access: z.enum(["read", "write", "unknown"]), target: z.strictObject({ kind: z.enum(["entity", "table", "collection"]), name: z.string() }).exactOptional(), deferred: z.literal(true).exactOptional(), place: ids.evidence.exactOptional() }),
    ])).exactOptional(),
  }),
  part("trace-root", { target: z.string(), steps: z.array(count) }),
  part("reading-range", { file: ids.file, start: count, end: count, steps: z.array(count) }),
  part("outward-name", { origin: evidenceOrigin, name: z.string(), kindName: outwardKind, evidence: evidenceList, disposition: z.enum(["stated", "unserved", "undecided-base"]) }),
  part("name-candidate", { context: ids.read, name: z.string(), repo: z.string(), basis: candidateBasis, evidence: evidenceList }),
  part("call-site", {
    site: z.strictObject({
      repo: z.string(), symbol: z.string(),
      ancestors: z.array(z.strictObject({ symbol: z.string(), line: int, endLine: int })).exactOptional(),
      transport, diagnostic: callSiteDiagnostic.exactOptional(), stated: stated.exactOptional(), propagatedThrough: propagatedPlaces.exactOptional(), location: z.strictObject({ ...callLocation.shape, place: ids.evidence.exactOptional() }),
      target: evidenceFinding(z.union([httpTarget, eventTarget])),
    }),
    disposition: z.enum(["matched", "unmatched", "external"]),
  }),
  part("unresolved-call-site", { site: unresolvedCallSiteSchema }),
  part("inherited-gap", { gap: inheritedGapSchema }),
  part("unrelated-call-sites", { owner: ids.read, unmatched: count, external: count, unresolved: count }),
  part("unlinked-call-site", {
    site: z.strictObject({ from: linkEndpoints.from, transport, method: httpMethod.exactOptional(), outcome: z.enum(["unmatched", "ambiguous", "could-match"]), name: z.string(), repos: strings.exactOptional(), routes: strings.exactOptional(), deferred: z.literal(true).exactOptional(), issuedAt: issuingPlaces.exactOptional(), propagatedThrough: propagatedPlaces.exactOptional() }),
  }),
  part("workspace-link", {
    link: z.strictObject({
      id: z.string(), from: linkEndpoints.from, to: linkEndpoints.to(ids.anchor), transport, basis: linkBasis,
      profiles: strings.exactOptional(), authority: z.literal("undecided").exactOptional(), drift: linkDrift.exactOptional(), deferred: z.literal(true).exactOptional(), issuedAt: issuingPlaces.exactOptional(), propagatedThrough: propagatedPlaces.exactOptional(), confidence: z.number(),
    }),
    direction: z.enum(["upstream", "downstream"]).exactOptional(),
    reach: z.array(z.discriminatedUnion("status", [
      z.strictObject({ status: z.literal("present"), part: ids.part }),
      z.strictObject({ status: z.literal("missing"), linkId: z.string() }),
    ])).exactOptional(),
    operations: z.array(z.strictObject(changedOperation)).exactOptional(),
  }),
  part("workspace-context", { context: workspaceContext }),
  part("decision", {
    context: ids.read, decisionId: z.string(), kindName: z.enum(["membership", "repository", "library", "gateway", "revision", "remote", "trust"]),
    subject: z.string(), outwardKinds: z.array(outwardKind).exactOptional(), allowsFreeText: z.boolean(), required: z.boolean(),
    evidence: evidenceList, options: z.array(decisionOption),
  }),
  part("impact-context", { owner: ids.read, mergeBase: z.string().exactOptional(), changedEntrypoints: recordedCollectionState, changedContracts: recordedCollectionState }),
  part("walk-cost", { owner: ids.read, walk: z.enum(["symbols", "modules"]), expansionsUsed: count }),
  part("trace-totals", { owner: ids.read, lines: count, expanded: count }),
  part("consequence-use", {
    repo: z.string(), hypothesis: hypothesisIdentity, place: ids.evidence, link: consequenceLink, verdict: useVerdict,
    operation: z.strictObject({ steps: z.array(accessStep), end: useEnd }), path: z.string(), changed: z.string(), chain: z.array(hop),
  }),
  part("consequence-producer", { repo: z.string(), hypothesis: hypothesisIdentity, place: ids.evidence, link: consequenceLink, verdict: producerVerdict, path: z.string(), chain: z.array(hop) }),
  part("derived-contract-change", {
    hypothesis: hypothesisIdentity, operation: z.string(), property: z.string(), places: z.strictObject({ base: ids.evidence, head: ids.evidence }), handlers: z.array(ids.anchor),
  }),
]);

/** Compile-time guard: whatever a schema accepts is its contract shape. */
export type Accepts<Contract, Parsed extends Contract> = Parsed;
export type PartSchemaMatchesContract = Accepts<Part, z.output<typeof partSchema>>;
