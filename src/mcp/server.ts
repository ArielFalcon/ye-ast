import { NARROWING } from "./render-budget.ts";
import { dependencyDiagnostic } from "./dependency-schema.ts";
import { callSiteDiagnostic, inheritedGapSchema, unresolvedCallSiteSchema } from "./composition-schema-parts.ts";
import { compactInput } from "./compact-schema.ts";
import { selectedOutputFor } from "./evidence-schema.ts";
import { selectEvidence, type EvidenceSelection, type EvidenceSource, type EvidenceSelectionResult } from "./select-evidence.ts";
import { decodeCursor, validateCursorRequest, validateCursorPosition, assertSourceIdentity, encodeCursor, selectionDigest, PRIMARY_LIST, type CursorV1 } from "./evidence-cursor.ts";
import { renderEvidenceSelection, type EvidencePage } from "./render-evidence.ts";
import { primaryCount, write, writeWithin, type WriteOptions } from "./presentation/writer.ts";
import { joinLines, lineOf, textContent, type ReplyText } from "./presentation/reply-text.ts";
import { answerPointer, delivered, envelopeText, unnamedRootLines, RESULT_META, type EnvelopeParts } from "./presentation/envelope.ts";
import { renderFactStatus, snapshotLine, SESSION_SCOPE } from "./presentation-context.ts";
import { projectFull } from "./full-projection.ts";
import { ANSWER_FILES_META, WITHHELD, answerInputs, keepAnswer, unwrittenReason, withheld, type Delivery } from "./answer-files.ts";
import { keyTraceLinks, keyWorkspaceImpactLinks, keyWorkspaceLinks, withKeyedValue } from "./link-keys.ts";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { repositoryCatalog, type RepositoryBinding } from "./repository-targeting.ts";
import type { ResponseMode, ResponseRenderer } from "./presentation.ts";
import type { QueryFamily } from "../core/ports/evidence-composition.port.ts";
import type { AnswerFiles } from "../core/ports/answer-files.port.ts";
import { TRUST_MODES, UNKNOWN_REASONS } from "../core/domain/shared/fact.ts";
import { canonicalJson } from "../core/domain/shared/canonical-json.ts";
import { compareText } from "../core/domain/shared/code-node.ts";
import type { Fact } from "../core/domain/shared/fact.ts";
import { TOOL_INPUTS, callersRecipe, impactRecipe, recipeArguments, type ComposeQuery, type SemanticQuery, type ToolArguments } from "./query-schema.ts";
import type { ResultIdentity } from "./recovery.ts";
import { executeQuery, type ExecutedSource, type QueryExecutionDeps } from "./query-runner.ts";
import type { PublicRead } from "../core/ports/evidence-composition.port.ts";
import { COMPOSE_INPUT, composeOutput } from "./composition-schema.ts";
import { runComposition } from "./compose-request.ts";
import type { CompositionResult } from "./composition-contract.ts";
import { composeFull, composeReceipt, renderComposition } from "./render-composition.ts";
import { present as presentComposition } from "./presentation/families/compose.ts";
import type { Presentation } from "./presentation/model.ts";
import { controlFault, faultContext, renderFault, type CodedFault, type FaultQueryContext, type PublicFault } from "./fault-presentation.ts";
import { renderContractConsequences, renderDecisions, renderEntrypointMap, renderImpact, renderImporters, renderOutline, renderRefresh, renderTrace, renderStale, renderWorkspace, renderWorkspaceImpact } from "./render.ts";

/** The key of the result's `_meta` that carries a stale notice. */
const LIVE_META = "ye-ast/live";
export const WORKSPACE_LIVE_META = "ye-ast/workspace-live";
/** The key of the result's `_meta` that carries the fault of an `isError` answer, beside the text that names its kind first. */
export const FAULT_META = "ye-ast/fault";
export { RESULT_META };
/** Opens the line of a fault's text that carries its fields beyond kind, detail and entries. */
const FAULT_FIELDS_LABEL = "fault fields: ";

/** A bound that does not hold the status and the counts of an answer: the arguments that make it smaller, and nothing else. */
interface BoundRefusal { bound: number; mode: ResponseMode; status: string; narrow: readonly string[] }
function boundRefusal({ bound, mode, status, narrow }: BoundRefusal, meta: Record<string, unknown> = {}): CallToolResult {
  const explanation = lineOf(`answer-over-bound: ${bound} bytes; requested ${mode}; status ${status}; narrow: ${narrow.join(", ")}`);
  return { isError: true, content: Buffer.byteLength(explanation) <= bound ? textContent(explanation) : [], _meta: { ...meta, kind: "answer-over-bound", bound, mode, status, narrow } };
}

/** The text of a reply between the lines that frame it, within `bound` bytes when one is set; undefined when the bound holds no answer. */
function replyText(presentation: Presentation, mode: ResponseMode, frame: Omit<EnvelopeParts, "body">, bound: number | undefined, options: Pick<WriteOptions, "page" | "continuation"> = {}): ReplyText | undefined {
  const body = bound === undefined
    ? write(presentation, mode, options)
    : writeWithin(presentation, mode, bound - Buffer.byteLength(envelopeText({ ...frame, body: lineOf("") })), options);
  return body === undefined ? undefined : envelopeText({ ...frame, body: body.text });
}

/** The read query families plus presentation. The one writer is `answerFiles`, which writes ye-ast's own answer files only and reaches no query family (ADR-0110). */
export interface McpDeps extends QueryExecutionDeps {
  version: string;
  answerBytes?: number;
  answerFiles?: AnswerFiles;
  /** The cache directory the answer folders live under; the instructions name it so a reply's relative pointer resolves. */
  answerCacheRoot?: string;
  /** Default repository binding, plus additional host-declared targets. */
  repository: RepositoryBinding;
  repositories?: readonly RepositoryBinding[];
}

/** When each tool answers, and the rules every reply and every shared argument follow; a rule of one tool or field is in its own description. */
export function instructionsFor(repository: McpDeps["repository"], declared: readonly RepositoryBinding[] = [repository], answerCacheRoot?: string): string {
  const roots = [...declared].sort((a, b) => compareText(a.repoId, b.repoId)).map(({ repoId, path }) => `${repoId} -> ${path}`).join(", ");
  const { languages, frameworks } = SESSION_SCOPE;
  return `ye-ast: read-only facts from the code, Git and declared contracts of ${repository.path} (id ${repository.repoId}). They state dependencies and reach, not quality or approval.

When to call:
- ye_ast_entrypoints: where a request, event or job enters the code; a good first call.
- ye_ast_outline: what a file declares and imports, before reading it.
- ye_ast_trace: what some code runs, and which lines to read.
- ye_ast_callers: each use of code you may change, and every entrypoint reaching it.
- ye_ast_impact: what a diff reaches.
- ye_ast_importers: who imports or names a file.
- ye_ast_contract_consequences: who an HTTP request or response change breaks.
- ye_ast_workspace: which repositories this one names, to choose clones.
- ye_ast_decisions: what only the user can settle about a workspace.
- ye_ast_compose: several of these in one answer.

Reading a reply: status, snapshot, rows, then "answer: answers/<tool>/<key>*/answer.json"${answerCacheRoot === undefined ? "" : ` under ${answerCacheRoot}`}: the whole result, to query with jq. * is the rest of a folder's name: keep it out of quotes in a shell, or open the folder that starts with <key>. _meta "ye-ast/result" repeats mode, status and snapshot, and adds recovery. mode details adds signatures (short lists), evidence and cut places. "+N ..." counts rows left out of the file, step or section above; each section names their list in answer.json once. "next:" names what lifts a cut or gap. A file or a qualified name is in full once, then … and its end (…/b.ts, ….Bean); calls take it in full.
complete holds within the declared scope and the caller's narrowing; partial also lists cuts, where the analysis stopped; N undecided is the number of unknown rows, printed or counted; unknown never means no impact. A row is a static reference: it need not execute. confidence is how surely it was resolved, not how safe a change is. A number before a row is its zero-based position in its list. "origins" name the declarations or files a reach starts from: an association, not a call chain.
Paths, given or printed, are relative to their repository; base-side lines belong to the merge-base commit, not to your working copy. Declared scope: languages ${languages.join(", ")}; frameworks ${frameworks.join(", ")}; a reply states its own only if different.

Repositories: declared repositories (id -> root): ${roots}. repo selects one (default ${repository.repoId}); answer.json holds the root of any other clone. revision (impact: head) names a commit, default HEAD; live reads the working tree instead, only where the user declared the repository trusted, and again on every call: compare head and stateId across answers.
workspace adds other repositories to ye_ast_callers, ye_ast_impact and ye_ast_trace: {} takes the persisted members, repos names local Git roots instead (id defaults to the folder name), gateways maps a URL prefix to the repository serving it.

Narrowing: scope globs, relative to the repository, choose the files analysed (exclude wins, omitted = all); what depends on the rest is unknown, and includes that match nothing are a fault. page {limit, cursor?} alone pages the main list of any tool; send the same query and limit with the cursor.

isError is a fault, not an empty fact; its text says what to correct.`;
}

const recoverySchema = z.discriminatedUnion("status", [
  z.strictObject({ version: z.literal(1), status: z.literal("available"), resultIdentity: z.string().regex(/^mcp-r1:[0-9a-f]{64}$/), query: z.strictObject({ name: z.literal("ye_ast_entrypoints"), arguments: recipeArguments }) }),
  z.strictObject({ version: z.literal(1), status: z.literal("unavailable"), reason: z.enum(["deadline", "unresolved-context", "redacted-context"]) }),
]);

const impactRecoverySchema = z.discriminatedUnion("status", [
  z.strictObject({ version: z.literal(1), status: z.literal("available"), resultIdentity: z.string().regex(/^mcp-r1:[0-9a-f]{64}$/), query: z.strictObject({ name: z.literal("ye_ast_impact"), arguments: impactRecipe }) }),
  z.strictObject({ version: z.literal(1), status: z.literal("unavailable"), reason: z.enum(["deadline", "unresolved-context", "redacted-context"]) }),
]);
const callersRecoverySchema = z.discriminatedUnion("status", [
  z.strictObject({ version: z.literal(1), status: z.literal("available"), resultIdentity: z.string().regex(/^mcp-r1:[0-9a-f]{64}$/), query: z.strictObject({ name: z.literal("ye_ast_callers"), arguments: callersRecipe }) }),
  z.strictObject({ version: z.literal(1), status: z.literal("unavailable"), reason: z.enum(["deadline", "unresolved-context", "redacted-context"]) }),
]);

const evidence = z.looseObject({ path: z.string(), line: z.int() });

const snapshot = z.discriminatedUnion("kind", [
  z.looseObject({ repo: z.string(), kind: z.literal("sha"), sha: z.string() }),
  z.looseObject({ repo: z.string(), kind: z.literal("live"), head: z.string(), stateId: z.string() }),
]);
const cut = z.looseObject({ kind: z.string(), at: z.array(z.string()), dependency: dependencyDiagnostic.optional() });
const baseFact = {
  schema: z.string(),
  snapshot,
  producer: z.looseObject({ name: z.string(), version: z.string() }),
  inputs: z.looseObject({
    trust: z.enum(TRUST_MODES),
    declaredScope: z.looseObject({ languages: z.array(z.string()), frameworks: z.array(z.string()) }),
  }),
  evidence: z.array(evidence),
  scopeSelection: z.strictObject({ unmatchedIncludes: z.array(z.string()), selectedFiles: z.int().min(0) }).optional(),
};
const workspaceLiveSnapshot = z.strictObject({ repo: z.string(), kind: z.literal("live"), head: z.string(), stateId: z.string() });
const workspaceLiveNotice = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("stale"), repo: z.string(), snapshot: workspaceLiveSnapshot, notice: z.strictObject({ stateId: z.string(), changed: z.array(z.string()) }) }),
  z.strictObject({ kind: z.literal("staleness-unavailable"), repo: z.string(), snapshot: workspaceLiveSnapshot, cause: z.strictObject({ kind: z.enum(["live-requires-trusted", "unsupported-object-format", "live-mirror-failed", "unknown-revision", "git-failed", "not-repository-root", "unreadable", "object-missing", "no-merge-base", "export-write-failed", "aborted"]), detail: z.string() }) }),
]);
const sidecars = {
  workspaceLive: z.array(workspaceLiveNotice).optional(),
  repositoryRoots: z.array(z.looseObject({ repo: z.string(), path: z.string() })).optional(),
  freshness: z.array(z.looseObject({
    repo: z.string(),
    url: z.string(),
    freshness: z.looseObject({ status: z.enum(["verified", "unverified"]) }),
  })).optional(),
  resolution: z.array(z.looseObject({
    repo: z.string(),
    step: z.string(),
    consulted: z.array(z.looseObject({ branch: z.string() })),
  })).optional(),
  live: z.looseObject({ stateId: z.string(), changed: z.array(z.string()) }).optional(),
};
/** The text of a reply: the only content block a tool returns. */
const text = z.string();
const receipt = z.discriminatedUnion("status", [
  z.strictObject({ text, mode: z.enum(["summary", "details"]), status: z.literal("complete"), snapshot }),
  z.strictObject({ text, mode: z.enum(["summary", "details"]), status: z.literal("partial"), snapshot }),
  z.strictObject({ text, mode: z.enum(["summary", "details"]), status: z.literal("unknown"), snapshot, reason: z.string() }),
]);
/** A nested fact states only what differs from its answer (ADR-0109 decision 2); a missing part is the answer's. */
const nestedBase = { ...baseFact, schema: baseFact.schema.optional(), snapshot: snapshot.optional(), producer: baseFact.producer.optional(), inputs: z.looseObject({}).optional() };
const nestedFactOf = (value: z.ZodType) => z.discriminatedUnion("status", [
  z.looseObject({ ...nestedBase, status: z.literal("complete"), value }),
  z.looseObject({ ...nestedBase, status: z.literal("partial"), value, cuts: z.array(cut).min(1) }),
  z.looseObject({ ...nestedBase, status: z.literal("unknown"), reason: z.string() })
    .refine((fact) => !("value" in fact))
    .meta({ not: { required: ["value"] } }),
]);
const nestedProvenance = z.discriminatedUnion("status", [
  z.looseObject({ ...nestedBase, status: z.enum(["complete", "partial"]) }),
  z.looseObject({ ...nestedBase, status: z.literal("unknown"), reason: z.string() }),
]);
const sameAsHandler = z.strictObject({ sameAs: z.literal("handler") });
const strings = z.array(z.string());
const position = z.looseObject({ file: z.string(), symbol: z.string(), line: z.number() });
const handler = z.looseObject({ path: z.string(), symbol: z.string(), line: z.number() });
const unknownObservation = z.looseObject({ status: z.literal("unknown"), reason: z.enum(UNKNOWN_REASONS), evidence: z.array(evidence) });
const impact = z.looseObject({
  seeds: z.array(position),
  symbols: z.array(position),
  entrypoints: z.array(z.discriminatedUnion("kind", [
    z.looseObject({ kind: z.enum(["http-route", "ui-route", "listener", "job", "callback"]), handler, seeds: z.array(z.number()) }),
    z.looseObject({ kind: z.literal("unknown"), handler, seeds: z.array(z.number()), observations: z.tuple([unknownObservation]).rest(unknownObservation) }),
  ])),
  cost: z.looseObject({ expansionsUsed: z.number() }),
  modules: z.looseObject({
    origins: z.array(z.looseObject({ file: z.string(), change: z.string() })),
    modules: z.array(z.looseObject({
      file: z.string(),
      snapshot: z.string(),
      depth: z.number(),
      origins: z.array(z.number()),
    })),
    cost: z.looseObject({ expansionsUsed: z.number() }),
  }).optional(),
});
const snapshots = z.array(z.looseObject({ repo: z.string(), snapshot }));
const workspaceIdentity = z.looseObject({ repos: strings, source: z.string() });
const callTarget = z.discriminatedUnion("status", [
  z.looseObject({
    status: z.literal("complete"),
    value: z.union([
      z.looseObject({ method: z.string(), path: z.string() }),
      z.looseObject({ protocol: z.enum(["kafka", "rabbit", "jms", "event", "nats"]), destination: z.string(), role: z.literal("publish") }),
    ]),
    evidence: z.array(evidence),
  }),
  z.looseObject({ status: z.literal("unknown"), reason: z.string(), evidence: z.array(evidence) })
    .refine((target) => !("value" in target))
    .meta({ not: { required: ["value"] } }),
]);
const callSite = z.looseObject({
  repo: z.string(),
  file: z.string(),
  line: z.number(),
  symbol: z.string(),
  transport: z.enum(["http", "event"]),
  target: callTarget,
  diagnostic: callSiteDiagnostic.optional(),
});
const unresolvedCallSite = unresolvedCallSiteSchema;
const workspaceLink = z.looseObject({
  id: z.string(), from: z.looseObject({ repo: z.string(), file: z.string(), line: z.number(), column: z.number().optional(), symbol: z.string() }),
  to: z.looseObject({ repo: z.string(), kind: z.string(), name: z.string(), handler }),
  transport: z.enum(["http", "event"]), basis: z.string(), confidence: z.number(), profiles: strings.optional(),
});
const unlinkedCallSite = z.looseObject({
  from: workspaceLink.shape.from, transport: z.enum(["http", "event"]), method: z.string().optional(), outcome: z.enum(["unmatched", "ambiguous", "could-match"]), name: z.string(), repos: strings.optional(), routes: strings.optional(),
});
const workspaceImpact = z.looseObject({
  workspace: workspaceIdentity,
  repositorySnapshots: snapshots,
  trigger: z.looseObject({ repo: z.string() }),
  sections: z.record(z.string(), nestedFactOf(z.looseObject({
    reads: z.array(z.looseObject({ kind: z.string(), fact: nestedProvenance })),
    impact: impact.optional(),
    callSites: z.array(callSite),
    unmatched: z.array(callSite),
    external: z.array(callSite),
    unresolved: z.array(unresolvedCallSite),
    inherited: z.array(inheritedGapSchema).optional(),
    unrelated: z.looseObject({ unmatched: z.number(), external: z.number(), unresolved: z.number() }).optional(),
  }))),
  links: z.array(z.looseObject({
    link: z.looseObject({
      id: z.string(),
      from: z.looseObject({ repo: z.string(), file: z.string(), symbol: z.string(), line: z.number() }),
      to: z.looseObject({ repo: z.string(), name: z.string(), handler }),
    }),
    direction: z.string(),
    reach: strings,
    operations: z.array(z.looseObject({ change: z.string(), method: z.string(), path: z.string(), document: z.string(), line: z.number() })).optional(),
  })),
});
const repositoryEvidence = z.looseObject({ repo: z.string(), path: z.string(), line: z.number() });
const outwardName = z.looseObject({ name: z.string(), kind: z.string(), evidence: z.array(evidence) });
const repoOutwardName = z.looseObject({ name: z.string(), kind: z.string(), evidence: z.array(repositoryEvidence) });
const candidate = z.looseObject({ name: z.string(), repo: z.string(), basis: z.string(), evidence: z.array(repositoryEvidence) });
const decision = z.looseObject({
  id: z.string().optional(),
  kind: z.string(),
  subject: z.string(),
  evidence: z.array(repositoryEvidence),
  options: z.array(z.looseObject({ value: z.string(), evidence: z.array(repositoryEvidence), recommended: z.boolean() })),
  allowsFreeText: z.boolean(),
  required: z.boolean(),
});
const entrypoint = z.discriminatedUnion("kind", [
  z.looseObject({ kind: z.enum(["http-route", "listener", "job", "callback"]), name: z.string(), handler }),
  z.looseObject({ kind: z.literal("ui-route"), name: z.string(), component: z.union([handler, z.literal("unknown")]) }),
]);
const findingEvidence = z.union([z.array(evidence), sameAsHandler]);
const finding = z.discriminatedUnion("status", [
  z.looseObject({ status: z.literal("complete"), value: entrypoint, evidence: findingEvidence }),
  z.looseObject({ status: z.literal("unknown"), reason: z.string(), evidence: z.array(evidence) })
    .refine((item) => !("value" in item))
    .meta({ not: { required: ["value"] } }),
]);
const outlineDeclaration = z.looseObject({ kind: z.string(), name: z.string(), line: z.number(), endLine: z.number(), placement: z.strictObject({ kind: z.literal("unplaced"), reason: z.literal("unresolved-container"), at: z.strictObject({ line: z.number(), column: z.number() }) }).optional() });
const moduleTarget = z.union([
  z.looseObject({ kind: z.literal("repository"), file: z.string() }),
  z.looseObject({ kind: z.literal("external"), module: z.string() }),
  z.looseObject({ kind: z.literal("unresolved"), reason: z.string() }),
]);
const outlineImport = z.looseObject({
  line: z.number(),
  endLine: z.number(),
  specifier: z.string().optional(),
  kind: z.enum(["import", "reexport"]),
  typeOnly: z.boolean(),
  target: moduleTarget,
  bindings: z.array(z.looseObject({ imported: z.string(), declaration: outlineDeclaration.extend({ file: z.string() }).optional() })),
});
const consequenceFinding = z.looseObject({ status: z.enum(["complete", "unknown"]), evidence: z.array(repositoryEvidence) });
const shapes = {
  entrypoints: z.looseObject({ entrypoints: nestedFactOf(z.array(finding)) }),
  impact: z.union([impact, workspaceImpact]),
  importers: z.looseObject({
    files: z.array(z.looseObject({ file: z.string(), importers: strings, users: strings, unresolvedNamers: strings, places: z.array(z.looseObject({ file: z.string(), line: z.number() })).optional() })),
  }),
  outline: z.union([
    z.looseObject({
      files: z.array(z.looseObject({
        file: z.string(),
        declarations: z.array(outlineDeclaration),
        imports: z.array(outlineImport),
      })),
      unheld: strings,
    }),
    z.looseObject({
      focus: z.array(z.looseObject({ file: z.string(), selector: z.string(), path: z.string().optional(), ancestors: z.array(outlineDeclaration), declaration: outlineDeclaration, omitted: z.number(), uses: z.array(z.looseObject({ relations: strings, at: z.array(z.looseObject({ line: z.number() })) })).optional() })),
      unheld: strings,
    }),
  ]),
  trace: z.looseObject({
    repositorySnapshots: snapshots.optional(), links: z.array(workspaceLink).optional(), unlinked: z.array(unlinkedCallSite).optional(),
    roots: z.array(z.looseObject({ target: z.string(), steps: z.array(z.number()) })),
    steps: z.array(z.looseObject({ id: z.number(), depth: z.number(), file: z.string(), symbol: z.string(), kind: z.string(), line: z.number(), unresolvedEffects: z.array(unresolvedCallSite).optional() })),
    readingPlan: z.looseObject({ ranges: z.array(z.looseObject({ file: z.string(), start: z.number(), end: z.number(), steps: z.array(z.number()) })), lines: z.number() }),
  }),
  workspace: z.looseObject({
    links: z.array(workspaceLink), internalLinks: z.array(workspaceLink), unlinked: z.array(unlinkedCallSite),
    workspace: workspaceIdentity,
    repositorySnapshots: snapshots,
    sections: z.record(z.string(), nestedFactOf(z.looseObject({
      names: z.array(outwardName),
      unresolved: z.array(unresolvedCallSite),
    inherited: z.array(inheritedGapSchema).optional(),
    }))),
    candidates: z.array(candidate),
    unserved: z.array(repoOutwardName),
  }),
  decisions: z.looseObject({ decisions: z.array(decision), repositories: snapshots, source: z.string() }),
  contract_consequences: z.looseObject({
    repositorySnapshots: snapshots,
    answers: z.array(z.looseObject({
      hypothesis: z.looseObject({ method: z.string(), path: z.string(), target: z.string(), property: z.string() }),
      status: z.enum(["complete", "partial", "unknown"]),
      findings: z.array(z.union([consequenceFinding, z.strictObject({ sharedFinding: z.int().min(0) })])).optional(),
    })),
    sharedFindings: z.array(consequenceFinding).optional(),
    change: z.looseObject({
      base: z.string(),
      head: z.string(),
      snapshots: z.looseObject({ base: z.string(), head: z.string() }),
      derivation: nestedFactOf(z.looseObject({
        differences: z.array(z.looseObject({ rule: z.string(), level: z.enum(["breaking", "review", "compatible"]), target: z.string(), operation: z.string(), delta: z.string(), places: z.looseObject({ base: repositoryEvidence.optional(), head: repositoryEvidence.optional() }) })),
        frontiers: z.array(z.looseObject({ kind: z.string(), reason: z.string(), evidence: z.array(repositoryEvidence) })),
      })),
    }).optional(),
  }),
};
/** Validate the envelope and public containers used by navigation; domain unions remain owned by the core. */
function outputFor(value: z.ZodType, recovery?: z.ZodType) {
  const extra = recovery ? { recovery } : {};
  const textReceipt = recovery ? z.discriminatedUnion("status", [
    z.strictObject({ text, mode: z.enum(["summary", "details"]), status: z.literal("complete"), snapshot, recovery }),
    z.strictObject({ text, mode: z.enum(["summary", "details"]), status: z.literal("partial"), snapshot, recovery }),
    z.strictObject({ text, mode: z.enum(["summary", "details"]), status: z.literal("unknown"), snapshot, reason: z.string(), recovery }),
  ]) : receipt;
  const full = z.discriminatedUnion("status", [
    z.looseObject({ ...baseFact, ...sidecars, ...extra, text, mode: z.literal("full"), status: z.literal("complete"), value }),
    z.looseObject({ ...baseFact, ...sidecars, ...extra, text, mode: z.literal("full"), status: z.literal("partial"), value, cuts: z.array(cut).min(1) }),
    z.looseObject({ ...baseFact, ...sidecars, ...extra, text, mode: z.literal("full"), status: z.literal("unknown"), reason: z.string() })
      .refine((fact) => !("value" in fact))
      .meta({ not: { required: ["value"] } }),
  ]);
  const branches = z.union([textReceipt, full]);
  const json = z.toJSONSchema(branches, { target: "draft-7" });
  return z.looseObject({}).refine((result) => branches.safeParse(result).success).meta({ anyOf: json.anyOf });
}
function withSelections(original: z.ZodType, tool: "entrypoints" | "impact" | "callers", recovery: z.ZodType) {
  const selected = selectedOutputFor(tool, { recovery, baseFact });
  const union = z.union([original, selected]);
  const ordinaryJson = z.toJSONSchema(original, { target: "draft-7" });
  const selectedJson = z.toJSONSchema(selected, { target: "draft-7" });
  return z.looseObject({}).refine((value) => union.safeParse(value).success).meta({ anyOf: [ordinaryJson, selectedJson] });
}
export const ENTRYPOINTS_OUTPUT = withSelections(outputFor(shapes.entrypoints, recoverySchema), "entrypoints", recoverySchema);
export const IMPACT_OUTPUT = withSelections(outputFor(shapes.impact, impactRecoverySchema), "impact", impactRecoverySchema);
export const CALLERS_OUTPUT = withSelections(outputFor(shapes.impact, callersRecoverySchema), "callers", callersRecoverySchema);
export const IMPORTERS_OUTPUT = outputFor(shapes.importers);
export const OUTLINE_OUTPUT = outputFor(shapes.outline);
export const TRACE_OUTPUT = outputFor(shapes.trace);
export const WORKSPACE_OUTPUT = outputFor(shapes.workspace);
export const DECISIONS_OUTPUT = outputFor(shapes.decisions);
export const CONTRACT_CONSEQUENCES_OUTPUT = outputFor(shapes.contract_consequences);
const OUTPUTS: Readonly<Record<QueryFamily, z.ZodType>> = { entrypoints: ENTRYPOINTS_OUTPUT, impact: IMPACT_OUTPUT, callers: CALLERS_OUTPUT, importers: IMPORTERS_OUTPUT, outline: OUTLINE_OUTPUT, trace: TRACE_OUTPUT, workspace: WORKSPACE_OUTPUT, decisions: DECISIONS_OUTPUT, contract_consequences: CONTRACT_CONSEQUENCES_OUTPUT };

type Refusal = (fault: CodedFault) => CallToolResult;
type Controls = { select?: EvidenceSelection | undefined; page?: { limit: number; cursor?: string | undefined } | undefined; expect?: string | undefined; answerBytes?: number | undefined };

export function createMcpServer(deps: McpDeps): McpServer {
  const { redaction } = deps;
  const catalog = repositoryCatalog(deps.repository, deps.repositories);
  if (!catalog.valid) throw new Error("Invalid repository catalog");
  const declared = [deps.repository, ...(deps.repositories ?? [])].filter((binding, at, all) => all.findIndex((other) => other.repoId === binding.repoId) === at);
  const server = new McpServer({ name: "ye-ast", version: deps.version }, { instructions: redaction.redact(instructionsFor(deps.repository, declared, deps.answerCacheRoot)) });

  /**
   * The shared runner reads, filters and redacts; this presents the public read. Summary and details carry a minimal
   * receipt and convey response-level limits in their text; the full fact, with its response siblings, is `answer.json`
   * of the answer folder. Every success is validated before delivery in content.
   */
  async function answer(query: SemanticQuery, mode: ResponseMode, signal: AbortSignal, controls: Controls): Promise<CallToolResult> {
    const context = faultContext(query, controls);
    const limit = controls.answerBytes ?? deps.answerBytes;
    const selectionFailure = (fault: CodedFault): CallToolResult => failure(controlFault(fault), context, limit);
    if (controls.answerBytes === 0) return failure(controlFault({ code: "invalid-answer-bytes" }), context);
    try {
      if (controls.select !== undefined && canonicalJson(redaction.redactValue(controls.select)) !== canonicalJson(controls.select)) {
        return selectionFailure({ code: "replay-unavailable", reason: "redacted-context" });
      }
      let cursor: CursorV1 | undefined;
      if (controls.page?.cursor !== undefined) {
        const decoded = decodeCursor(controls.page.cursor);
        if (!decoded.ok) return selectionFailure(decoded.fault);
        const checked = validateCursorRequest(decoded.value, controls.select ?? PRIMARY_LIST, controls.page.limit, controls.expect, deps.digest);
        if (!checked.ok) return selectionFailure(checked.fault);
        cursor = checked.value;
      }
      const executed = await executeQuery(query, { deps, catalog, signal });
      if (!executed.ok) return failure(executed.fault, context, limit);
      return await present(executed.value, mode, controls, cursor, selectionFailure, limit);
    } catch (error) {
      return failure({ kind: "internal-fault", detail: redaction.redactError(error) }, context, limit);
    }
  }

  /** The renderer and selection source of each public payload; the dispatch itself lives in the runner. */
  function present(source: ExecutedSource, mode: ResponseMode, controls: Controls, cursor: CursorV1 | undefined, selectionFailure: Refusal, answerBytes: number | undefined): Promise<CallToolResult> {
    switch (source.family) {
      case "entrypoints":
        return respond(source, source.read, renderEntrypointMap, mode, controls, cursor, selectionFailure, answerBytes, (fact) => ({ kind: "entrypoints", fact }));
      case "impact":
      case "callers":
        return source.branch === "local"
          ? respond(source, source.read, renderImpact, mode, controls, cursor, selectionFailure, answerBytes, (fact) => ({ kind: "local", fact }))
          : respond(source, withKeyedValue(source.read, keyWorkspaceImpactLinks), renderWorkspaceImpact, mode, controls, cursor, selectionFailure, answerBytes, (fact) => ({ kind: "workspace", fact }));
      case "importers":
        return respond(source, source.read, renderImporters, mode, controls, cursor, selectionFailure, answerBytes);
      case "outline":
        return respond(source, source.read, renderOutline, mode, controls, cursor, selectionFailure, answerBytes);
      case "trace":
        return respond(source, withKeyedValue(source.read, keyTraceLinks), renderTrace, mode, controls, cursor, selectionFailure, answerBytes);
      case "workspace":
        return respond(source, withKeyedValue(source.read, keyWorkspaceLinks), renderWorkspace, mode, controls, cursor, selectionFailure, answerBytes);
      case "decisions":
        return respond(source, source.read, renderDecisions, mode, controls, cursor, selectionFailure, answerBytes);
      case "contract_consequences":
        return respond(source, source.read, renderContractConsequences, mode, controls, cursor, selectionFailure, answerBytes);
    }
  }

  async function respond<V>(
    source: ExecutedSource,
    read: PublicRead<V>,
    render: ResponseRenderer<V>,
    mode: ResponseMode,
    controls: Controls,
    cursor: CursorV1 | undefined,
    selectionFailure: Refusal,
    answerBytes: number | undefined,
    sourceFor?: (fact: Fact<V>) => EvidenceSource,
  ): Promise<CallToolResult> {
    const { fact, repositoryRoots, refresh, workspaceLive } = read;
    const { recovery, identity, live: stale } = source;
    const tool: QueryFamily = source.family;
    const renderContext = { tool, ...(recovery === undefined ? {} : { recovery }) };
    const expected = cursor?.resultIdentity ?? controls.expect;
    if (expected !== undefined) {
      const verified = assertSourceIdentity(identity(), expected);
      if (!verified.ok) return selectionFailure(verified.fault);
    }
    const meta = { ...(stale === undefined ? {} : { [LIVE_META]: stale }), ...(workspaceLive === undefined ? {} : { [WORKSPACE_LIVE_META]: workspaceLive }) };
    const sidecar = [
      ...(stale === undefined ? [] : [renderStale(stale)]),
      ...(workspaceLive === undefined ? [] : workspaceLive.map((item) => `workspace live: ${JSON.stringify(item)}`)),
      ...(refresh === undefined ? [] : renderRefresh(refresh)),
    ];
    const roots = unnamedRootLines(repositoryRoots, declared, source.query);
    const emit = (text: ReplyText | undefined, fields: Record<string, unknown>, siblings: Record<string, unknown> = meta): CallToolResult => {
      if (text === undefined || (answerBytes !== undefined && Buffer.byteLength(text) > answerBytes)) return boundRefusal({ bound: answerBytes!, mode, status: fact.status, narrow: NARROWING[tool] }, siblings);
      OUTPUTS[tool].parse({ text, ...fields });
      return delivered(text, fields, siblings);
    };
    if (controls.select !== undefined && controls.page !== undefined && recovery !== undefined && sourceFor !== undefined) {
      if (recovery.status === "unavailable" && recovery.reason === "deadline") return selectionFailure({ code: "replay-unavailable", reason: recovery.reason });
      const selected = selectEvidence(sourceFor(fact), controls.select);
      if (!selected.ok) return recovery.status === "unavailable"
        ? selectionFailure({ code: "replay-unavailable", reason: recovery.reason })
        : selectionFailure(selected.fault);
      let records: EvidenceSelectionResult = selected.value;
      if (cursor !== undefined && records.availability === "unavailable") return selectionFailure({ code: "invalid-cursor" });
      let page: EvidencePage | undefined;
      if (records.availability === "available") {
        if (recovery.status === "unavailable") return selectionFailure({ code: "replay-unavailable", reason: recovery.reason });
        const total = records.items.length;
        let offset = 0;
        if (cursor !== undefined) {
          const position = validateCursorPosition(cursor, total);
          if (!position.ok) return selectionFailure(position.fault);
          offset = position.value;
        }
        const end = Math.min(total, offset + controls.page.limit);
        let nextCursor: string | undefined;
        if (end < total) {
          const encoded = encodeCursor({ version: 1, resultIdentity: recovery.resultIdentity, selection: selectionDigest(controls.select, deps.digest), limit: controls.page.limit, next: end });
          if (!encoded.ok) return selectionFailure(encoded.fault);
          nextCursor = encoded.value;
        }
        switch (records.kind) {
          case "handler-origins": records = { ...records, items: records.items.slice(offset, end) }; break;
          case "module-origins": records = { ...records, items: records.items.slice(offset, end) }; break;
          case "entrypoint-evidence": records = { ...records, items: records.items.slice(offset, end) }; break;
          case "cut-places": records = { ...records, items: records.items.slice(offset, end) }; break;
          case "workspace-link-evidence": records = { ...records, items: records.items.slice(offset, end) }; break;
        }
        page = { limit: controls.page.limit, offset, returned: end - offset, total, ...(nextCursor === undefined ? {} : { nextCursor }) };
      }
      const projected = records.source;
      const shared = { projectionSchema: 1, source: projected, select: controls.select, recovery };
      const fields = records.availability === "available"
        ? { ...shared, kind: "projection-receipt", availability: "available", page }
        : { ...shared, kind: "projection-receipt", availability: "unavailable", reason: records.reason };
      const selectedText = envelopeText({
        lead: [...renderFactStatus(fact), snapshotLine(fact.snapshot), ...sidecar],
        body: renderEvidenceSelection({ select: controls.select, records, ...(page === undefined ? {} : { page }) }),
        roots,
        closing: withheld(WITHHELD.selectedProjection).line,
      });
      return emit(selectedText, fields);
    }
    const buildFull = () => {
      const location = "full result: the result JSON";
      const projection = projectFull(tool, {
        ...fact,
        mode: "full",
        ...(recovery === undefined ? {} : { recovery }),
        ...(repositoryRoots === undefined ? {} : { repositoryRoots }),
        ...(refresh === undefined ? {} : { freshness: refresh.freshness, resolution: refresh.resolution }),
        ...(stale === undefined ? {} : { live: stale }),
        ...(workspaceLive === undefined ? {} : { workspaceLive }),
      });
      const guidance = [
        ...projection.guidance,
        ...(repositoryRoots === undefined ? [] : ["Repository locations: repositoryRoots[].path is the clone of repositoryRoots[].repo; evidence paths are relative to its snapshot."]),
        ...(refresh === undefined ? [] : ["Remote context: inspect freshness and resolution for the repositories used; pinned revisions do not imply verified freshness."]),
        ...(stale === undefined ? [] : ["Live context: inspect live.stateId and live.changed before comparing this result with the current working tree."]),
        ...(workspaceLive === undefined ? [] : ["Workspace live context: inspect workspaceLive for captured snapshots and stale or unavailable checks. Captures are not an atomic workspace instant."]),
      ];
      return {
        fields: projection.fields,
        text: [`status: ${fact.status}\n${location}`, render(fact, "full", renderContext), ...guidance].filter((part) => part !== "").join("\n"),
      };
    };
    const presentation = render.present(fact);
    const plainText = (detail: "summary" | "details"): string => joinLines([...sidecar.map(lineOf), write(presentation, detail).text, ...roots.map(lineOf)]);
    const keepFiles = async (): Promise<Delivery> => {
      if (deps.answerFiles === undefined) return withheld(WITHHELD.noCacheDirectory);
      const unwritten = unwrittenReason(fact);
      if (unwritten !== undefined) return withheld(unwritten);
      const { text, fields } = buildFull();
      if (!OUTPUTS[tool].safeParse({ text, ...fields }).success) return withheld(WITHHELD.notValid);
      const folder = await keepAnswer(deps.answerFiles, tool, answerInputs(source.query, fact), { guide: text, fields, summary: plainText("summary"), details: plainText("details") });
      return folder === null ? withheld(WITHHELD.notWritten) : { folder, line: redaction.redact(answerPointer(folder)) };
    };
    const paging: Pick<WriteOptions, "page" | "continuation"> = {};
    if (controls.page !== undefined) {
      const position = cursor === undefined ? { ok: true as const, value: 0 } : validateCursorPosition(cursor, primaryCount(presentation) ?? 0);
      if (!position.ok) return selectionFailure(position.fault);
      paging.page = { limit: controls.page.limit, offset: position.value };
    }
    if (controls.page !== undefined || answerBytes !== undefined) paging.continuation = continuationOf(identity, controls.page?.limit);
    const kept = await keepFiles();
    const siblings = kept.folder === undefined ? meta : { ...meta, [ANSWER_FILES_META]: kept.folder };
    return emit(
      replyText(presentation, mode, { lead: sidecar, roots, closing: kept.line }, answerBytes, paging),
      {
        mode,
        status: fact.status,
        snapshot: fact.snapshot,
        ...(recovery === undefined ? {} : { recovery }),
        ...(fact.status === "unknown" ? { reason: fact.reason } : {}),
      },
      siblings,
    );
  }

  /** Issues the cursors of a primary list over one answer: the caller's page limit, or as many entries as the reply printed; none without an identity. */
  function continuationOf(identity: () => ResultIdentity, limit: number | undefined): NonNullable<WriteOptions["continuation"]> {
    const selection = selectionDigest(PRIMARY_LIST, deps.digest);
    return (next, shown) => {
      const asserted = identity();
      if (asserted.status === "unavailable") return undefined;
      const encoded = encodeCursor({ version: 1, resultIdentity: asserted.resultIdentity, selection, limit: limit ?? shown, next });
      return encoded.ok ? { limit: limit ?? shown, cursor: encoded.value } : undefined;
    };
  }

  /**
   * A fault is an `isError` result: the text names its kind on the first line, and `_meta` carries the same shape for a
   * client that branches on it. `context` names the faulted query's arguments, for a composition source the query it
   * failed in. A text past `limit` bytes gives way to the kind with its next step, then to the kind.
   */
  function failure(fault: PublicFault, context?: FaultQueryContext, limit = Number.POSITIVE_INFINITY): CallToolResult {
    // Capture diagnostics can contain host paths. Repository IDs remain opaque, even when they contain separators.
    const safeCaptureText = (text: string): string => /[\\/]/.test(text) ? "[path omitted]" : text;
    const publicFault = fault.kind === "workspace-capture-unavailable" && "cause" in fault
      ? { ...fault, detail: safeCaptureText(fault.detail), cause: { ...fault.cause, detail: safeCaptureText(fault.cause.detail) } }
      : fault.kind === "composition-source-fault" && "cause" in fault && fault.cause.kind === "workspace-capture-unavailable"
        ? { ...fault, cause: { ...fault.cause, detail: safeCaptureText(fault.cause.detail), cause: { ...fault.cause.cause, detail: safeCaptureText(fault.cause.cause.detail) } } }
      : fault;
    const published = redaction.redactValue(publicFault) as Record<string, unknown>;
    const { kind: _kind, detail: _detail, entries: _entries, ...fields } = published;
    const fieldLine = Object.keys(fields).length === 0 ? [] : [`${FAULT_FIELDS_LABEL}${JSON.stringify(fields)}`];
    const { whole, brief } = renderFault(publicFault, context);
    const redacted = (lines: readonly string[]) => lines.map((line) => redaction.redact(line));
    const forms = [[...redacted(whole), ...fieldLine], redacted(brief), redacted(brief.slice(0, 1))].map((lines) => joinLines(lines.map(lineOf)));
    const text = forms.find((form) => Buffer.byteLength(form) <= limit);
    return {
      isError: true,
      content: text === undefined ? [] : textContent(text),
      _meta: { [FAULT_META]: published },
    };
  }

  /** The context of the query a composition source fault names; every index of one query key holds the same query. */
  function sourceContext(queries: readonly ComposeQuery[], fault: PublicFault): FaultQueryContext | undefined {
    if (fault.kind !== "composition-source-fault") return undefined;
    const query = queries[fault.requestIndices[0] ?? -1];
    if (query === undefined) return undefined;
    const { expect, ...semantic } = query;
    return faultContext(semantic, { expect });
  }

  const annotations = { readOnlyHint: true, openWorldHint: false };
  /** The handler of every read tool: the semantic query its arguments ask for, and the presentation controls beside it. */
  const reads = <F extends QueryFamily>(family: F) => (args: ToolArguments<F>, ctx: { mcpReq: { signal: AbortSignal } }): Promise<CallToolResult> => {
    const { mode, select, page, expect, answerBytes, ...semantic } = args as ToolArguments<F> & Controls & { mode: ResponseMode };
    return answer({ name: `ye_ast_${family}`, arguments: semantic } as unknown as SemanticQuery, mode, ctx.mcpReq.signal, { select, page, expect, answerBytes });
  };
  const output = composeOutput(deps.evidenceComposition);

  /** The composition's own answer folder: keyed by its identity and delivery sidecars, never written without an identity (ADR-0113 decision 6). */
  async function keepComposition(result: CompositionResult): Promise<Delivery> {
    if (deps.answerFiles === undefined) return withheld(WITHHELD.noCacheDirectory);
    const { verification } = result;
    if (verification.status === "unavailable") return withheld(`the composition has no identity (${verification.reason})`);
    const full = composeFull(result);
    if (!output.safeParse(full).success) return withheld(WITHHELD.notValid);
    const folder = await keepAnswer(deps.answerFiles, "compose", { identity: verification.identity, ...(result.delivery === undefined ? {} : { delivery: result.delivery }) }, { guide: renderComposition(result, "full"), fields: full, summary: renderComposition(result, "summary"), details: renderComposition(result, "details") });
    return folder === null ? withheld(WITHHELD.notWritten) : { folder, line: redaction.redact(answerPointer(folder)) };
  }

  server.registerTool("ye_ast_compose", {
    title: "Compose evidence from related queries",
    description: "Runs 1 to 16 queries in order and merges what they share, keeping each one's status and snapshot. Repositories are captured per query, not atomically, and nothing is stored. A dependency does not prove breakage; a recommended decision is a rule's output, not the user's approval. Limit: 1 MiB of canonical JSON.",
    inputSchema: compactInput(COMPOSE_INPUT),
    annotations,
  }, async (input, ctx) => {
    try {
      const result = await runComposition(input, { deps, catalog, signal: ctx.mcpReq.signal });
      if (!result.ok) return failure(result.fault, sourceContext(input.queries, result.fault), deps.answerBytes);
      const fields = composeReceipt(result.value, input.mode);
      output.parse(fields);
      const kept = await keepComposition(result.value);
      const siblings = kept.folder === undefined ? {} : { [ANSWER_FILES_META]: kept.folder };
      const text = replyText(presentComposition(result.value), input.mode, { lead: [], roots: [], closing: kept.line }, deps.answerBytes);
      return text === undefined ? boundRefusal({ bound: deps.answerBytes!, mode: input.mode, status: "per-source", narrow: NARROWING.compose }, siblings) : delivered(text, fields, siblings);
    } catch (error) {
      return failure({ kind: "internal-fault", detail: redaction.redactError(error) }, undefined, deps.answerBytes);
    }
  });

  server.registerTool(
    "ye_ast_entrypoints",
    {
      title: "Entrypoints of a revision",
      description: "HTTP and UI routes, listeners, jobs and callbacks, each with its handler. A route the sources do not resolve is an unknown row and a cut. Guards are those of the route itself, not inherited ones; access rules come from annotations, request filters are not read.",
      inputSchema: compactInput(TOOL_INPUTS.entrypoints),
      annotations,
    },
    reads("entrypoints"),
  );

  server.registerTool(
    "ye_ast_impact",
    {
      title: "Impact of a change",
      description: "What the diff from merge-base(base, head) to head reaches: changed declarations, their dependents, reached entrypoints, and entrypoints and contracts added, removed or altered. @base and @head say which side a contract line is on. JVM and TypeScript test files and Angular template bindings are left out. With workspace, a downstream link is a call the change makes; its destination is not necessarily affected.",
      inputSchema: compactInput(TOOL_INPUTS.impact),
      annotations,
    },
    reads("impact"),
  );

  server.registerTool(
    "ye_ast_callers",
    {
      title: "Callers of symbols or line ranges",
      description: "Every place that uses the declarations or line ranges you name, and every entrypoint that reaches them, directly or through other code, so ye_ast_entrypoints adds nothing to it. Further dependents are counted by level when they are many. A name selects every declaration it matches; an unknown one is a fault. JVM and TypeScript test files are left out (ye_ast_importers lists them), and so are Angular template bindings (trace the UI route). workspace adds calls from other repositories.",
      inputSchema: compactInput(TOOL_INPUTS.callers),
      annotations,
    },
    reads("callers"),
  );

  server.registerTool(
    "ye_ast_importers",
    {
      title: "Importers of files",
      description: "Files that import, re-export, dynamically or type-only import a file, through TypeScript aliases and barrels, tests included; additional users use its declarations without importing it. An import does not prove use, and an unresolved name match proves nothing. details adds the recorded lines; a file without one has none recorded.",
      inputSchema: compactInput(TOOL_INPUTS.importers),
      annotations,
    },
    reads("importers"),
  );

  server.registerTool(
    "ye_ast_outline",
    {
      title: "Shape of files",
      description: "Declarations with their signatures and spans, nested by containment, and where imports lead; no source text. files lists files whole. focus selects declarations by dotted path or line, with their containers, members, a count of the rest and what their bodies use outside, without imports. A file the index lacks is a cut.",
      inputSchema: compactInput(TOOL_INPUTS.outline),
      annotations,
    },
    reads("outline"),
  );

  server.registerTool(
    "ye_ast_trace",
    {
      title: "What declarations execute",
      description: "Calls forward, in source order, from declarations, line ranges or entrypoints. Every call of a body is listed, whichever branch makes it; a declaration expands once, then reads seen #n. Adds leaves, external calls, effects (HTTP, messages, data), and unsettled calls with their candidates; answer.json holds a reading plan of spans per file. workspace reads declared library sources and links requests.",
      inputSchema: compactInput(TOOL_INPUTS.trace),
      annotations,
    },
    reads("trace"),
  );

  server.registerTool(
    "ye_ast_workspace",
    {
      title: "Repositories a workspace names",
      description: "Names that point outside the repository (HTTP hosts and prefixes, configuration URLs, message destinations, dependencies, remotes, registries), the repositories that may serve them with evidence, the unserved ones, and links from calls to routes and listeners. A suffix link means the full path is declared elsewhere, such as a gateway prefix. Downloads and guesses nothing.",
      inputSchema: compactInput(TOOL_INPUTS.workspace),
      annotations,
    },
    reads("workspace"),
  );

  server.registerTool(
    "ye_ast_decisions",
    {
      title: "Gaps a workspace leaves to the user",
      description: "Gaps in a workspace declaration (membership, identity, gateways, trust, remotes) with options and their evidence. A recommended option is a rule's output, not the user's decision or approval. Changes nothing.",
      inputSchema: compactInput(TOOL_INPUTS.decisions),
      annotations,
    },
    reads("decisions"),
  );

  server.registerTool(
    "ye_ast_contract_consequences",
    {
      title: "Consequences of a contract change",
      description: "Consumers and producers an HTTP request or response change affects, each with a verdict and the code that shows it, templates included; unknown where the data flow is lost. Ask with hypotheses or with a base..head diff. workspace reads other clones.",
      inputSchema: compactInput(TOOL_INPUTS.contract_consequences),
      annotations,
    },
    reads("contract_consequences"),
  );

  return server;
}
