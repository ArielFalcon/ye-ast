import { canSelect, literalSelection } from "./presentation-guidance.ts";
import type { RenderDetail, RenderContext, ResponseRenderer } from "./presentation.ts";
import type { ImpactValue } from "../core/domain/impact/impact-fact.ts";
import type { ImportersValue } from "../core/domain/impact/importers-fact.ts";
import type { OutlineValue } from "../core/domain/outline/outline-fact.ts";
import type { TraceValue } from "../core/domain/trace/trace-fact.ts";
import type { EntrypointMap } from "../core/domain/map/entrypoint-map.ts";
import type { ConsequencesValue } from "../core/domain/contracts/consequence-fact.ts";
import type { Cut, Fact, SnapshotRef, WalkBounds } from "../core/domain/shared/fact.ts";
import type { LiveStaleNotice } from "../core/ports/live-queries.port.ts";
import type { WorkspaceRefresh, WorkspaceValue } from "../core/ports/workspace-queries.port.ts";
import type { DecisionValue } from "../core/ports/decision-queries.port.ts";
import type { RepositoryResolution } from "../core/domain/topology/remote-snapshot.ts";
import type { WorkspaceImpactValue } from "../core/ports/workspace-impact-queries.port.ts";
import { blockBytes as size } from "./presentation-sharing.ts";
import { present as presentTrace } from "./presentation/families/trace.ts";
import { present as presentOutline } from "./presentation/families/outline.ts";
import { present as presentImporters } from "./presentation/families/importers.ts";
import { present as presentEntrypoints } from "./presentation/families/entrypoints.ts";
import { present as presentWorkspace } from "./presentation/families/workspace.ts";
import { present as presentDecisions } from "./presentation/families/decisions.ts";
import { write } from "./presentation/writer.ts";
import { present as presentImpact, presentWorkspace as presentWorkspaceImpact } from "./presentation/families/impact.ts";
import { present as presentConsequences, ROOT_PATH_TEXT } from "./presentation/families/consequences.ts";
export { ROOT_PATH_TEXT };
/** A family's renderer: the text of a mode, written from its presentation, or the guide its answer file opens with. */
function renderer<T>(guide: (fact: Fact<T>, context?: RenderContext) => string, present: ResponseRenderer<T>["present"]): ResponseRenderer<T> {
  const render = (fact: Fact<T>, detail: RenderDetail = "summary", context?: RenderContext): string => detail === "full" ? guide(fact, context) : write(present(fact), detail).text;
  return Object.assign(render, { present });
}
const NO_VALUE_GUIDE = "Inspect reason and evidence; the result has no value.";
/** The guide of an answer file whose fact may be unknown: how to read its value, when it has one. */
const guideOf = <T>(guide: string | ((fact: Fact<T> & { status: "complete" | "partial" }) => string)) => (fact: Fact<T>): string =>
  fact.status === "unknown" ? NO_VALUE_GUIDE : typeof guide === "string" ? guide : guide(fact as Fact<T> & { status: "complete" | "partial" });

function cutsOf(fact: Fact<unknown>): readonly Cut[] {
  return fact.status === "partial" ? fact.cuts : [];
}

function entrypointsGuide(fact: Fact<EntrypointMap>, context?: RenderContext): string {
  if (fact.status === "unknown") return NO_VALUE_GUIDE;
  const section = fact.value.entrypoints;
  return section.status === "unknown"
    ? "Check value.entrypoints.status, reason and evidence; this section has no value."
    : `${context?.recovery?.status === "unavailable" ? `Recovery unavailable (${context.recovery.reason}); recorded coordinates` : "Selection lookup"}: findingIndex is the zero-based position in value.entrypoints.value. Check value.entrypoints.status; match each complete finding (value.entrypoints.value[].value) by kind/name and handler or component coordinates; either carries a signature when its language states one. HTTP routes: inspect basePath status and evidence. Unknown findings carry reason and evidence; partial sections carry cuts.${section.value.some((item) => item.status === "complete" && item.value.kind === "ui-route") ? " UI routes: inspect value.entrypoints.value[].value.guards; they are the route's own, not inherited or runtime restrictions." : ""}`;
}

export const renderEntrypointMap = renderer<EntrypointMap>(entrypointsGuide, presentEntrypoints);

function walkBoundRemedies(cuts: readonly Cut[], walk: WalkBounds | undefined): string[] {
  return ([["depth", "depth"], ["hub", "hubFanIn"]] as const).flatMap(([kind, field]) => {
    const limit = walk?.[field];
    return limit !== undefined && cuts.some((cut) => cut.kind === kind && cut.limit === limit)
      ? [`  ${kind} cuts stopped at the walk bound budget.${field} ${limit}; a new query with a larger budget.${field} walks further at more cost; it does not filter this result.`]
      : [];
  });
}

function impactLookups(value: ImpactValue, path: string, context?: RenderContext): string[] {
  const lines: string[] = [];
  if (value.entrypoints.length > 0) lines.push(`  Reached entrypoints: ${path}.entrypoints by kind/name and handler.path, handler.symbol, handler.line, with handler.signature when stated; seeds are zero-based indexes into ${path}.seeds (associated origins, not a call chain).`);
  if (value.symbols.length > 0) lines.push(`  Dependencies: ${path}.symbols by file, symbol, line, with signature when stated. via.file/symbol is the recorded dependency; via.lines are lines of that symbol's own file (via.resource when present), not of via.file. A row uses what was asked when via.asked is true or it has also, which lists its other uses in the same shape with their own confidence; any other row of depth above 0 depends on it through those or through its type. Keep via.basis, via.derivation and confidence: a name-match may be no dependence.`);
  if (value.seeds.length > 0 && value.entrypoints.length === 0) lines.push(`  Walk origins: ${path}.seeds by file, symbol, line; basis tells requested targets from change-derived origins.`);
  if (value.modules !== undefined && (value.modules.origins.length > 0 || value.modules.modules.length > 0)) lines.push(`  Modules: ${path}.modules.modules; origin indexes join ${path}.modules.origins. Module dependencies are not symbol impact.`);
  if ((value.changedEntrypoints?.length ?? 0) > 0) lines.push(`  Entrypoints added, removed or altered by the diff: ${path}.changedEntrypoints by change, kind/name and handler; not the reached ones.`);
  if (lines.length > 0 && context?.recovery?.status !== "unavailable") lines.unshift(`  Selection lookup: use handler path, symbol and line with owner ${path === "value" ? '{kind:"local"}' : '{kind:"section",repo:<repository key>}'}${context?.tool === "callers" || value.modules === undefined ? "." : "; modules: file and snapshot (base or head), same owner."}`);
  return lines;
}

function impactCutLookup(cuts: readonly Cut[], path: string, context?: RenderContext, walk?: WalkBounds): string[] {
  if (cuts.length === 0) return [];
  const example = { kind: "cut-places", owner: { kind: "fact" }, cutIndex: 0 } as const;
  return [
    ...(context !== undefined && canSelect(context, example, false) ? [`  lookup example: ${literalSelection(example)}`] : []),
    `  ${context?.recovery?.status === "unavailable" ? "Recorded coordinates" : "Selection lookup"}: cutIndex is the zero-based position in ${path}; owner names the fact, entrypoints section, repository section or indexed read.
  Before treating this as exhaustive, inspect ${path} by kind and anchor (at): a limit says where coverage stopped; full JSON does not extend it.`,
    ...(cuts.some((cut) => cut.kind === "unresolved-link") ? [`  unresolved-link in ${path}: at[0] is the unresolved file/declaration anchor, the rest potential references, not verified calls.`] : []),
    ...walkBoundRemedies(cuts, walk),
  ];
}

function impactSnapshotGuide(snapshot: SnapshotRef, mergeBase?: string, context?: RenderContext, hasBaseModules = false): string {
  if (context?.tool === "callers" && snapshot.kind === "sha") return `  Repeat callers with repo ${JSON.stringify(snapshot.repo)} and revision ${JSON.stringify(snapshot.sha)}, same scope and targets.`;
  if (snapshot.kind === "live") return `  A fresh live query on repo ${JSON.stringify(snapshot.repo)} captures current state; compare its head and stateId with this identity. A past live state cannot be requested.`;
  const selector = mergeBase === undefined ? `revision ${JSON.stringify(snapshot.sha)}` : `head ${JSON.stringify(snapshot.sha)} and base ${JSON.stringify(mergeBase)}`;
  return `  Repeat with repo ${JSON.stringify(snapshot.repo)} and the same snapshot (${selector}), same scope and change selection. For callers/outline/importers on head evidence use revision ${JSON.stringify(snapshot.sha)}${hasBaseModules ? "; base-side modules: their recorded merge-base revision" : ""}.`;
}

function baseModuleGuides(value: ImpactValue, repo: string, mergeBase = value.mergeBase, path = "value", reuseLocalBase = false): string[] {
  const modules = (value.modules?.modules ?? []).filter((module) => module.snapshot === "base");
  if (modules.length === 0) return [];
  const literalCoordinate = mergeBase === undefined ? "revision unavailable" : `revision ${JSON.stringify(mergeBase)}`;
  const coordinate = reuseLocalBase && Buffer.byteLength("the base recorded below") < Buffer.byteLength(literalCoordinate) ? "the base recorded below" : literalCoordinate;
  const literal = modules.map((module) => `  Base module: repo ${JSON.stringify(repo)}, ${coordinate}, file ${JSON.stringify(module.file)}; use outline only at that recorded merge base.`);
  const shared = [`  Base modules: repo ${JSON.stringify(repo)}, ${coordinate}; inspect ${path}.modules.modules[] for each base module's file; use outline only at that recorded merge base.`];
  return size(shared) < size(literal) ? shared : literal;
}

function unknownImpactGuide(fact: Fact<unknown> & { status: "unknown" }, context?: RenderContext): string[] {
  const narrower = context?.tool === "callers" ? "fewer targets" : "a narrower changed selection";
  return [
    "Analysis is unknown, not a verified absence of impact; no mode adds the missing analysis.",
    ...(fact.reason === "deadline" ? [`  It hit its deadline: a narrower scope or ${narrower} may let a new query finish.`] : []),
    "  reason and evidence in the result JSON hold its diagnostic; there is no value.",
  ];
}

function localImpactGuide(fact: Fact<ImpactValue> & { status: "complete" | "partial" }, context?: RenderContext): string[] {
  const lookups = impactLookups(fact.value, "value", context);
  if (lookups.length === 0 && fact.status === "complete") return ["There are no recorded consequences or walk origins within the declared scope and change selection."];
  return [
    "Investigation guide:",
    "  Paths are relative to the result JSON.",
    ...lookups,
    ...(lookups.length === 0 ? ["  There are no recorded consequences or walk origins in this answer. Read inputs.declaredScope and inputs.declaredConfig before interpreting that scoped emptiness."] : []),
    ...impactCutLookup(cutsOf(fact), "cuts", context, fact.inputs.declaredConfig.walk),
    ...localQueryCoordinates(fact, context),
  ];
}

function localQueryCoordinates(fact: Fact<ImpactValue> & { status: "complete" | "partial" }, context: RenderContext | undefined): string[] {
  return [
    ...baseModuleGuides(fact.value, fact.snapshot.repo, fact.value.mergeBase, "value", fact.snapshot.kind === "sha" && fact.value.mergeBase !== undefined && context?.tool !== "callers"),
    impactSnapshotGuide(fact.snapshot, fact.value.mergeBase, context, fact.value.modules?.modules.some((module) => module.snapshot === "base")),
  ];
}

function workspaceImpactGuide(fact: Fact<WorkspaceImpactValue> & { status: "complete" | "partial" }, context?: RenderContext): string[] {
  const { value } = fact;
  const trigger = value.sections[value.trigger.repo];
  const originPath = `value.sections[${JSON.stringify(value.trigger.repo)}].value.impact`;
  const otherImpacts = Object.entries(value.sections).flatMap(([repo, section]) => repo === value.trigger.repo || section.status === "unknown" || section.value.impact === undefined ? [] : [section.value.impact]);
  return [
    "Investigation guide:",
    "  Paths are relative to the result JSON.",
    ...(Object.keys(value.sections).length === 0 ? [] : ["  Select value.sections by exact repository key. Before using a section's evidence check section.status and, when present, section.reason/cuts and section.value.reads[].fact status/reason; an unknown section has no value."]),
    ...(trigger?.status !== "unknown" && trigger?.value.impact !== undefined ? [`  The originating walk is at ${originPath}.`, ...impactLookups(trigger.value.impact, originPath, context)] : []),
    ...(otherImpacts.length === 0 ? [] : ["  Other repository walks: value.sections[repo].value.impact when present; entrypoints[].seeds index that walk's own seeds, never across repositories."]),
    ...(value.links.length === 0 ? [] : ["  Cross-repository consequences: filter value.links by link.from (repo/file/symbol/line) or link.to (repo/name/handler). reach lists link.id values, nearest the change first, the link numbers the text prints. Keep direction, basis and confidence; reach does not prove a path inside a repository."]),
    ...(value.workspace.unserved.length === 0 ? [] : ["  Missing service coverage: value.workspace.unserved and, for the call sites sent onward, section.value.unmatched and section.value.external (section.value.unrelated counts the others). ye_ast_workspace lists them with outward-name evidence and candidate repositories; adding workspace.repos changes coverage, it does not filter this fact."]),
    ...impactCutLookup(cutsOf(fact), "cuts", context, fact.inputs.declaredConfig.walk),
    ...(Object.values(value.sections).some((section) => section.status === "partial") ? ["  Repository-local limits are in value.sections[repo].cuts and its section.value.reads[].fact; a complete read does not resolve an unknown contributing one."] : []),
    ...(crossRepository(value) ? [workspaceOwnerGuide()] : []),
    ...workspaceBaseModuleGuides(value),
    ...new Set(value.links.map(({ link }) => {
      const snapshot = value.repositorySnapshots.find((entry) => entry.repo === link.to.repo)?.snapshot;
      const coordinate = snapshot === undefined ? "snapshot unavailable" : snapshot.kind === "sha" ? `revision ${JSON.stringify(snapshot.sha)}` : `earlier live head ${JSON.stringify(snapshot.head)} stateId ${JSON.stringify(snapshot.stateId)}; a fresh live query must be compared`;
      return `  Destination: repo ${JSON.stringify(link.to.repo)}, ${coordinate}, file ${JSON.stringify(link.to.handler.path)}, symbol ${JSON.stringify(link.to.handler.symbol)}.`;
    })),
    workspaceSnapshotGuide(fact, context),
  ];
}

function workspaceOwnerGuide(): string {
  return `  For callers or outline on head evidence choose the recorded owner with repo and its own snapshot from value.repositorySnapshots; base-side modules use their walk's recorded merge base. An undeclared owner needs a host registration update or an instance bound to that clone. A symbol name may match several declarations.`;
}

/** Evidence owned by a repository other than the bound one: only then does a follow-up query need to choose an owner. */
function crossRepository(value: WorkspaceImpactValue): boolean {
  return value.links.length > 0 || Object.entries(value.sections).some(([repo, section]) => repo !== value.trigger.repo && section.status !== "unknown" && section.value.impact !== undefined);
}

function workspaceBaseModuleGuides(value: WorkspaceImpactValue): string[] {
  return Object.entries(value.sections).flatMap(([repo, section]) => section.status === "unknown" || section.value.impact === undefined ? [] : baseModuleGuides(section.value.impact, repo, section.value.impact.mergeBase ?? (repo === value.trigger.repo ? value.trigger.mergeBase : undefined), `value.sections[${JSON.stringify(repo)}].value.impact`, false));
}

function workspaceSnapshotGuide(fact: Fact<WorkspaceImpactValue> & { status: "complete" | "partial" }, context?: RenderContext): string {
  const { value } = fact;
  return impactSnapshotGuide(fact.snapshot, value.trigger.mergeBase, context, Object.values(value.sections).some((section) => section.status !== "unknown" && section.value.impact?.modules?.modules.some((module) => module.snapshot === "base")));
}

export const renderImpact = renderer<ImpactValue>((fact, context) => (fact.status === "unknown" ? unknownImpactGuide(fact, context) : localImpactGuide(fact, context)).join("\n"), presentImpact);

export const renderImporters = renderer<ImportersValue>(
  guideOf("Select value.files by file; inspect importers and users for recorded links and unresolvedNamers for unconfirmed matches. Inspect places for recorded relationship lines; related files without a place have no recorded line. Inspect cuts for partial results."),
  presentImporters,
);

const OUTLINE_FOCUS_GUIDE = "Select value.focus: one entry per matched declaration with file, selector, path when its binding is proven (a dotted declaration path), ancestors outermost first (kind, name, line, endLine), declaration (kind, name, line, endLine, signature when its language states one, and children of the same shape), omitted, how many of the file's declarations were left out, and uses, what the declaration's own body uses outside itself in order of first use: a declaration (file, name, kind, line, endLine), a module (package) or a global, each with relations (edge kinds) and at (use lines and columns); a member on a local value is not a use. Imports are not listed. Inspect value.unheld for unavailable files and cuts when partial: an unresolved-link cut at[0] \"file::path\" names the focused declaration, then each place \"file:line spelling\" of a use no binding proves.";
const OUTLINE_FILES_GUIDE = "Select value.files by file; declarations are the top-level ones and contain name, kind, line, endLine, signature when their language states one and, when a contains edge places declarations inside one, children of the same shape; imports list each module statement or runtime reference with line, endLine, specifier, kind, form, typeOnly, target (repository file, external module, or unresolved with reason) and bindings (local, imported, typeOnly, and the declaration reached with file, name, kind, line, endLine when proven). Inspect value.unheld for unavailable files and cuts when partial: an unresolved-link cut names a binding whose declaration is not proven.";

export const renderOutline = renderer<OutlineValue>(
  guideOf((fact) => fact.value.focus !== undefined ? OUTLINE_FOCUS_GUIDE : OUTLINE_FILES_GUIDE),
  presentOutline,
);

const TRACE_FULL_GUIDE = "Select value.steps in pre-order: id, parent, depth, file, symbol, signature (its header as the source writes it, when its language states one), kind, line, endLine, at (the call in the parent), via, deferred, seen (the id that expanded it), leaves (folded terminal declarations with file, start, end) and external (calls leaving the repository by module), alternatives (every body a body-less method may run, when proven; one expands below it via dispatch) and effects (each HTTP request, published message or data operation a declared client makes in its body: kind http with target method, path and base, kind message with target protocol and destination, or kind data with operation, access and optional proven target, at its line). With workspace, value.links and value.unlinked retain matches at executed effects, and at effects marked deferred (a request inside a function value that a combinator such as defer or switchMap takes, which runs later, if at all; the match then carries deferred: true; a match the workspace sites at an outer caller is also retained when the trace reaches the leaf calls that issue its request, listed in issuedAt), and value.repositorySnapshots pins both endpoints; match basis does not prove host ownership. value.roots lists the root step ids per target; value.readingPlan.ranges lists file, start, end and the step ids each range covers, with the total lines. When partial, an unresolved-link cut is at[0] \"file:line spelling\" followed by its candidates, each \"file::Owner.member\" by containment path.";

export const renderTrace = renderer<TraceValue>(guideOf(TRACE_FULL_GUIDE), presentTrace);

/** What a line says of a request whose path the snapshot states after a base URL it does not decide (ADR-0054). */
export { BASE_UNDECIDED } from "./presentation/rows.ts";

export const renderWorkspaceImpact = renderer<WorkspaceImpactValue>(
  (fact, context) => (fact.status === "unknown" ? unknownImpactGuide(fact, context) : [...workspaceImpactGuide(fact, context), REQUEST_SITE_GUIDE]).join("\n"),
  presentWorkspaceImpact,
);

/** The line that opens the text of a live answer the working tree has moved past. */
export function renderStale(notice: LiveStaleNotice): string {
  return `stale: the working tree changed after this answer, which reflects state ${notice.stateId}: ${notice.changed.join(", ")}`;
}

/** A remote the query refreshed: whether it verified it, and why not. */
function remoteLine({ repo, url, freshness }: WorkspaceRefresh["freshness"][number]): string {
  if (freshness.status === "verified") return `remote: ${repo} ${url} verified`;
  const last = freshness.lastVerifiedAt === undefined ? "" : `, last verified ${freshness.lastVerifiedAt}`;
  return `remote: ${repo} ${url} unverified (${freshness.reason}${last})${freshness.detail === undefined ? "" : `: ${freshness.detail}`}`;
}

/** The sha a refreshed repository was read at, and the rule step that chose it. */
function pinnedLine({ repo, asked, step, consulted, tie, sha }: RepositoryResolution): string {
  const asking = asked === undefined ? "" : ` asked ${asked}`;
  const refs = consulted.length === 0 ? "" : ` (consulted ${consulted.map((ref) => (ref.sha === undefined ? ref.branch : `${ref.branch} ${ref.sha}`)).join(", ")})`;
  const tied = tie === undefined ? "" : ` (tie: ${tie.join(", ")})`;
  return `pinned: ${repo}${asking} by ${step} -> ${sha ?? "unpinned"}${refs}${tied}`;
}

/** The response-level lines a refreshed answer opens with, before the fact. */
export function renderRefresh(refresh: WorkspaceRefresh): string[] {
  return [...refresh.freshness.map(remoteLine), ...refresh.resolution.map(pinnedLine)];
}

const REQUEST_SITE_GUIDE = "A wrapper request is sited at the call supplying its parameters; the stated request names the path written in code. For a suffix-only match, inspect the gateway prefix or server configuration that would declare the full path.";

export const renderWorkspace = renderer<Omit<WorkspaceValue, "repositories">>(
  guideOf("Match value.sections by repository and check each section status, reason and cuts; value.repositorySnapshots identifies each revision. Inspect value.candidates by name and repo for basis and evidence, value.unserved for unmatched names, value.undecidedBase for the names written only after an undecided base, value.links for the links between repositories, value.internalLinks for those inside one repository and value.unlinked for the call sites without one. " + REQUEST_SITE_GUIDE),
  presentWorkspace,
);

export const renderDecisions = renderer<DecisionValue>(
  guideOf("Select value.decisions by kind and subject; inspect evidence, options[].basis and options[].recommended; value.undecidedBase lists the names written only after an undecided base, which raise no decision. Match evidence repositories to value.repositories snapshots."),
  presentDecisions,
);

const CONSEQUENCES_FULL_GUIDE = "Match value.answers by index (the order asked, or sorted by operation and property for a change) and check each answer's status, reason and cuts; findings[].value.chain and verdict.witness hold the chains and witnesses, and an unknown finding carries its reason and places. A change's value.change.derivation holds every classified difference (rule, level, operation, property, places) and the derivation frontiers; answers[].derivedFrom.rules names the rules a derived answer follows; value.repositorySnapshots names the snapshot of every repository read.";

export const renderContractConsequences = renderer<ConsequencesValue>(guideOf(CONSEQUENCES_FULL_GUIDE), presentConsequences);
