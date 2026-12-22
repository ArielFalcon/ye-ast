import { canSelect, literalSelection, sharedLookup } from "./presentation-guidance.ts";
import type { ImpactOwner } from "./select-evidence.ts";
import type { CutOwner } from "../core/domain/composition/source-read.ts";
import type { RenderDetail, RenderContext, ReplyParts, ResponseMode, ResponseRenderer } from "./presentation.ts";
import type { ImpactValue } from "../core/domain/impact/impact-fact.ts";
import type { ImportedFile, ImportersValue } from "../core/domain/impact/importers-fact.ts";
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
const ROW_NUMBER_NOTE = "select entrypoint-evidence: findingIndex is the row number";
const GUARD_NOTE = "Only each route's own guards are recorded; inherited or runtime restrictions are not established here.";
const DECISIONS_HINT = "ye_ast_decisions lists the declarations that would resolve these gaps, with evidence-backed options.";

/** A family's renderer: the guide of its answer file, and the parts the writer turns into the text of a mode. */
function renderer<T>(guide: (fact: Fact<T>, context?: RenderContext) => string, parts: ResponseRenderer<T>["parts"]): ResponseRenderer<T> {
  const render = (fact: Fact<T>, detail: RenderDetail = "summary", context?: RenderContext): string => {
    if (detail === "full") return guide(fact, context);
    const { presentation, guidance } = parts(fact, detail, context);
    return write(presentation, detail, { guidance }).text;
  };
  return Object.assign(render, { parts });
}
const NO_VALUE_GUIDE = "Inspect reason and evidence; the result has no value.";
/** The guide of an answer file whose fact may be unknown: how to read its value, when it has one. */
const guideOf = <T>(guide: string | ((fact: Fact<T> & { status: "complete" | "partial" }) => string)) => (fact: Fact<T>): string =>
  fact.status === "unknown" ? NO_VALUE_GUIDE : typeof guide === "string" ? guide : guide(fact as Fact<T> & { status: "complete" | "partial" });

function cutsOf(fact: Fact<unknown>): readonly Cut[] {
  return fact.status === "partial" ? fact.cuts : [];
}

/** One selector template per cut owner; row indices always refer to the original array. */
function cutContextLine(owner: CutOwner, cutIndex: number, context?: RenderContext): string {
  const example = { kind: "cut-places", owner, cutIndex } as const;
  const selectable = context === undefined || canSelect(context, example, owner.kind === "section");
  return selectable
    ? sharedLookup("Cut", "cutIndex <n>", "cutIndex", example)
    : `  Recorded cut context: ${JSON.stringify({ kind: "cut-places", owner })}; each row supplies its cutIndex.`;
}

function cutCoordinates(cuts: readonly Cut[], owner: CutOwner, detail: RenderDetail, context?: RenderContext): string[] {
  if (cuts.length === 0) return [];
  const shown = new Set<Cut["kind"]>();
  const rows = cuts.flatMap((cut, cutIndex) => {
    if (detail === "summary" && shown.has(cut.kind)) return [];
    shown.add(cut.kind);
    return [{ cutIndex, anchor: detail === "summary" ? "" : ` (anchor ${JSON.stringify(cut.at[0])})` }];
  });
  const first = rows[0]!;
  const example = { kind: "cut-places", owner, cutIndex: first.cutIndex } as const;
  const selectable = context === undefined || canSelect(context, example, owner.kind === "section");
  const literal = rows.map(({ cutIndex, anchor }) => `  ${!selectable ? "recorded coordinates" : "lookup example"}: ${literalSelection({ kind: "cut-places", owner, cutIndex })}${anchor}`);
  const shared = [
    cutContextLine(owner, first.cutIndex, context),
    ...rows.map(({ cutIndex, anchor }) => `  cutIndex ${cutIndex}${anchor}`),
  ];
  return size(shared) < size(literal) ? shared : literal;
}

function entrypointsGuide(fact: Fact<EntrypointMap>, context?: RenderContext): string {
  if (fact.status === "unknown") return NO_VALUE_GUIDE;
  const section = fact.value.entrypoints;
  return section.status === "unknown"
    ? "Check value.entrypoints.status, reason and evidence; this section has no value."
    : `${context?.recovery?.status === "unavailable" ? `Recovery unavailable (${context.recovery.reason}); recorded coordinates` : "Selection lookup"}: findingIndex is the zero-based position in value.entrypoints.value. Check value.entrypoints.status; match each complete finding (value.entrypoints.value[].value) by kind/name and handler or component coordinates. HTTP routes: inspect basePath status and evidence. Unknown findings carry reason and evidence; partial sections carry cuts.${section.value.some((item) => item.status === "complete" && item.value.kind === "ui-route") ? " UI routes: inspect value.entrypoints.value[].value.guards; they are the route's own, not inherited or runtime restrictions." : ""}`;
}

function entrypointsGuidance(fact: Fact<EntrypointMap>, mode: ResponseMode, context?: RenderContext): string[] {
  if (fact.status === "unknown") return [];
  const section = fact.value.entrypoints;
  const findings = section.status === "unknown" ? [] : section.value;
  return [
    ...(findings.length > 0 ? [ROW_NUMBER_NOTE] : []),
    ...(findings.some((item) => item.status === "complete" && item.value.kind === "ui-route") ? [GUARD_NOTE] : []),
    ...cutCoordinates(cutsOf(fact), { kind: "fact" }, mode, context),
    ...cutCoordinates(cutsOf(section), { kind: "entrypoints" }, mode, context),
  ];
}

export const renderEntrypointMap = renderer<EntrypointMap>(entrypointsGuide, (fact, mode, context) => ({ presentation: presentEntrypoints(fact), guidance: entrypointsGuidance(fact, mode, context) }));

function literalHandlers(value: ImpactValue, owner: ImpactOwner, context?: RenderContext): boolean {
  const handler = value.entrypoints[0]?.handler;
  if (handler === undefined || !value.entrypoints.some((entrypoint) => /\s/.test(entrypoint.handler.symbol))) return false;
  return context === undefined || canSelect(context, { kind: "handler-origins", owner, handler: { path: handler.path, symbol: handler.symbol, line: handler.line } }, owner.kind === "section");
}

function impactGuidance(value: ImpactValue, owner: ImpactOwner, context?: RenderContext): string[] {
  const handler = value.entrypoints[0]?.handler;
  const module = value.modules?.modules[0];
  const handlerExample = handler === undefined ? undefined : { kind: "handler-origins", owner, handler: { path: handler.path, symbol: handler.symbol, line: handler.line } } as const;
  const moduleExample = module === undefined ? undefined : { kind: "module-origins", owner, module: { file: module.file, snapshot: module.snapshot } } as const;
  return [
    ...(handlerExample === undefined || value.entrypoints.some((entrypoint) => /\s/.test(entrypoint.handler.symbol)) || (context !== undefined && !canSelect(context, handlerExample, owner.kind === "section")) ? [] : [value.entrypoints.length === 1 ? `  lookup example: ${literalSelection(handlerExample)}` : sharedLookup("Handler", "<path>:<line>[-<endLine>] -> <symbol>", "handler path, line and symbol (not endLine)", handlerExample)]),
    ...(moduleExample === undefined || (context !== undefined && !canSelect(context, moduleExample, owner.kind === "section")) ? [] : [value.modules!.modules.length === 1 ? `  lookup example: ${literalSelection(moduleExample)}` : sharedLookup("Module", "<file> <snapshot>", "module snapshot and file", moduleExample)]),
    ...(value.entrypoints.some((entrypoint) => entrypoint.seeds.length > 0) ? ["Origin indexes join seeds; an association is not a complete call chain."] : []),
    ...(owner.kind === "local" && context?.recovery?.status === "unavailable" ? [`Recovery unavailable (${context.recovery.reason}); recorded coordinates do not establish an executable replay.`] : []),
  ];
}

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
  if (value.entrypoints.length > 0) lines.push(`  Reached entrypoints: ${path}.entrypoints by kind/name and handler.path, handler.symbol, handler.line; seeds are zero-based indexes into ${path}.seeds (associated origins, not a call chain).`);
  if (value.symbols.length > 0) lines.push(`  Dependencies: ${path}.symbols by file, symbol, line. via.file/symbol is the recorded dependency; via.lines are lines of that symbol's own file (via.resource when present), not of via.file. Keep via.basis, via.derivation and confidence: a name-match may be no dependence.`);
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

function baseModuleGuides(value: ImpactValue, repo: string, mergeBase = value.mergeBase, path = "value", reuseLocalBase = false, full = false): string[] {
  const modules = (value.modules?.modules ?? []).filter((module) => module.snapshot === "base");
  if (modules.length === 0) return [];
  const literalCoordinate = mergeBase === undefined ? "revision unavailable" : `revision ${JSON.stringify(mergeBase)}`;
  const coordinate = reuseLocalBase && Buffer.byteLength("the base recorded below") < Buffer.byteLength(literalCoordinate) ? "the base recorded below" : literalCoordinate;
  const literal = modules.map((module) => `  Base module: repo ${JSON.stringify(repo)}, ${coordinate}, file ${JSON.stringify(module.file)}; use outline only at that recorded merge base.`);
  const shared = [`  Base modules: repo ${JSON.stringify(repo)}, ${coordinate}; inspect ${path}.modules.modules[] for each base module's file; use outline only at that recorded merge base.`];
  const listed = [`  Base modules (${modules.length}): repo ${JSON.stringify(repo)}, ${coordinate}; each base module's file is in the module dependencies above where listed, and answer.json lists every one; use outline only at that recorded merge base.`];
  const bounded = full ? shared : listed;
  return size(bounded) < size(literal) ? bounded : literal;
}

/**
 * An unknown impact has no value, and no mode adds the missing analysis. The text header already prints its reason and
 * evidence; only the guide of `answer.json` points at their result fields.
 */
function unknownImpactGuide(fact: Fact<unknown> & { status: "unknown" }, detail: RenderDetail, context?: RenderContext): string[] {
  const narrower = context?.tool === "callers" ? "fewer targets" : "a narrower changed selection";
  return [
    "Analysis is unknown, not a verified absence of impact; no mode adds the missing analysis.",
    ...(fact.reason === "deadline" ? [`  It hit its deadline: a narrower scope or ${narrower} may let a new query finish.`] : []),
    ...(detail === "full" ? ["  reason and evidence in the result JSON hold its diagnostic; there is no value."] : []),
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
    ...localQueryCoordinates(fact, context, "full"),
  ];
}

function localQueryCoordinates(fact: Fact<ImpactValue> & { status: "complete" | "partial" }, context: RenderContext | undefined, mode: RenderDetail): string[] {
  return [
    ...baseModuleGuides(fact.value, fact.snapshot.repo, fact.value.mergeBase, "value", fact.snapshot.kind === "sha" && fact.value.mergeBase !== undefined && context?.tool !== "callers", mode === "full"),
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
    ...(crossRepository(value) ? [workspaceOwnerGuide("full")] : []),
    ...workspaceBaseModuleGuides(value, "full"),
    ...new Set(value.links.map(({ link }) => {
      const snapshot = value.repositorySnapshots.find((entry) => entry.repo === link.to.repo)?.snapshot;
      const coordinate = snapshot === undefined ? "snapshot unavailable" : snapshot.kind === "sha" ? `revision ${JSON.stringify(snapshot.sha)}` : `earlier live head ${JSON.stringify(snapshot.head)} stateId ${JSON.stringify(snapshot.stateId)}; a fresh live query must be compared`;
      return `  Destination: repo ${JSON.stringify(link.to.repo)}, ${coordinate}, file ${JSON.stringify(link.to.handler.path)}, symbol ${JSON.stringify(link.to.handler.symbol)}.`;
    })),
    workspaceSnapshotGuide(fact, context),
  ];
}

function workspaceOwnerGuide(mode: RenderDetail): string {
  const snapshots = mode === "full" ? "value.repositorySnapshots" : "the repositories line";
  return `  For callers or outline on head evidence choose the recorded owner with repo and its own snapshot from ${snapshots}; base-side modules use their walk's recorded merge base. An undeclared owner needs a host registration update or an instance bound to that clone. A symbol name may match several declarations.`;
}

/** Evidence owned by a repository other than the bound one: only then does a follow-up query need to choose an owner. */
function crossRepository(value: WorkspaceImpactValue): boolean {
  return value.links.length > 0 || Object.entries(value.sections).some(([repo, section]) => repo !== value.trigger.repo && section.status !== "unknown" && section.value.impact !== undefined);
}

function impactHasRecords(value: ImpactValue): boolean {
  return value.seeds.length + value.symbols.length + value.entrypoints.length + (value.modules?.modules.length ?? 0) + (value.changedEntrypoints?.length ?? 0) > 0;
}

function workspaceBaseModuleGuides(value: WorkspaceImpactValue, mode: RenderDetail): string[] {
  return Object.entries(value.sections).flatMap(([repo, section]) => section.status === "unknown" || section.value.impact === undefined ? [] : baseModuleGuides(section.value.impact, repo, section.value.impact.mergeBase ?? (repo === value.trigger.repo ? value.trigger.mergeBase : undefined), `value.sections[${JSON.stringify(repo)}].value.impact`, false, mode === "full"));
}

function workspaceSnapshotGuide(fact: Fact<WorkspaceImpactValue> & { status: "complete" | "partial" }, context?: RenderContext): string {
  const { value } = fact;
  return impactSnapshotGuide(fact.snapshot, value.trigger.mergeBase, context, Object.values(value.sections).some((section) => section.status !== "unknown" && section.value.impact?.modules?.modules.some((module) => module.snapshot === "base")));
}

/**
 * Summary and details carry no fact JSON, so JSON paths belong to the guide of `answer.json`, and each omitted category
 * already names what recovers it; the text keeps only the coordinates a follow-up query needs.
 */
function textModeGuide(coordinates: readonly string[]): string[] {
  return ["Investigation guide:", ...coordinates];
}

function impactReplyGuidance(fact: Fact<ImpactValue>, mode: ResponseMode, context?: RenderContext): string[] {
  if (fact.status === "unknown") return unknownImpactGuide(fact, mode, context);
  const { value } = fact;
  const investigated = fact.status === "partial" || value.modules !== undefined || value.entrypoints.some((entrypoint) => entrypoint.seeds.length > 1) || value.symbols.some((symbol) => symbol.depth > 1 || symbol.via?.basis === "contains" || symbol.via?.basis === "dispatch");
  return [
    ...impactGuidance(value, { kind: "local" }, context),
    ...cutCoordinates(cutsOf(fact), { kind: "fact" }, mode, context),
    ...walkBoundRemedies(cutsOf(fact), fact.inputs.declaredConfig.walk),
    ...(investigated ? textModeGuide(localQueryCoordinates(fact, context, mode)) : []),
  ];
}

export const renderImpact = renderer<ImpactValue>(
  (fact, context) => (fact.status === "unknown" ? unknownImpactGuide(fact, "full", context) : localImpactGuide(fact, context)).join("\n"),
  (fact, mode, context) => ({ presentation: presentImpact(fact, fact.status !== "unknown" && literalHandlers(fact.value, { kind: "local" }, context)), guidance: impactReplyGuidance(fact, mode, context) }),
);

function importersGuidance(fact: Fact<ImportersValue>): string[] {
  if (fact.status === "unknown") return [];
  const entries = fact.value.files;
  const paths = (entry: ImportedFile): string[] => [...entry.importers, ...(entry.reexporters ?? []), ...(entry.dynamicImporters ?? []), ...(entry.typeImporters ?? []), ...entry.users, ...entry.unresolvedNamers];
  const related = entries.some((entry) => paths(entry).length > 0);
  const hasPlaces = entries.some((entry) => (entry.places?.length ?? 0) > 0);
  return [
    ...(related ? ["  Indices are zero-based positions in each original category; additional users have no module category."] : []),
    ...(entries.some((entry) => entry.unresolvedNamers.length > 0) ? ["    Unresolved name matches do not establish additional dependencies."] : []),
    ...(!hasPlaces && related ? ["  These relationships are paths only; no relationship line locations were recorded."] : []),
    ...(hasPlaces && entries.some((entry) => paths(entry).some((path) => !entry.places?.some((place) => place.file === path))) ? ["  Relationship lines are recorded where a place was read; a related file without one names no recorded line."] : []),
  ];
}

export const renderImporters = renderer<ImportersValue>(
  guideOf("Select value.files by file; inspect importers and users for recorded links and unresolvedNamers for unconfirmed matches. Inspect places for recorded relationship lines; related files without a place have no recorded line. Inspect cuts for partial results."),
  (fact) => ({ presentation: presentImporters(fact), guidance: importersGuidance(fact) }),
);

const OUTLINE_FOCUS_GUIDE = "Select value.focus: one entry per matched declaration with file, selector, path when its binding is proven (a dotted declaration path), ancestors outermost first (kind, name, line, endLine), declaration (kind, name, line, endLine and children of the same shape), omitted, how many of the file's declarations were left out, and uses, what the declaration's own body uses outside itself in order of first use: a declaration (file, name, kind, line, endLine), a module (package) or a global, each with relations (edge kinds) and at (use lines and columns); a member on a local value is not a use. Imports are not listed. Inspect value.unheld for unavailable files and cuts when partial: an unresolved-link cut at[0] \"file::path\" names the focused declaration, then each place \"file:line spelling\" of a use no binding proves.";
const OUTLINE_FILES_GUIDE = "Select value.files by file; declarations are the top-level ones and contain name, kind, line, endLine and, when a contains edge places declarations inside one, children of the same shape; imports list each module statement or runtime reference with line, endLine, specifier, kind, form, typeOnly, target (repository file, external module, or unresolved with reason) and bindings (local, imported, typeOnly, and the declaration reached with file, name, kind, line, endLine when proven). Inspect value.unheld for unavailable files and cuts when partial: an unresolved-link cut names a binding whose declaration is not proven.";

export const renderOutline = renderer<OutlineValue>(
  guideOf((fact) => fact.value.focus !== undefined ? OUTLINE_FOCUS_GUIDE : OUTLINE_FILES_GUIDE),
  (fact) => ({ presentation: presentOutline(fact), guidance: [] }),
);

const TRACE_FULL_GUIDE = "Select value.steps in pre-order: id, parent, depth, file, symbol, kind, line, endLine, at (the call in the parent), via, deferred, seen (the id that expanded it), leaves (folded terminal declarations with file, start, end) and external (calls leaving the repository by module), alternatives (every body a body-less method may run, when proven; one expands below it via dispatch) and effects (each HTTP request, published message or data operation a declared client makes in its body: kind http with target method, path and base, kind message with target protocol and destination, or kind data with operation, access and optional proven target, at its line). With workspace, value.links and value.unlinked retain matches at executed effects, and at effects marked deferred (a request inside a function value that a combinator such as defer or switchMap takes, which runs later, if at all; the match then carries deferred: true; a match the workspace sites at an outer caller is also retained when the trace reaches the leaf calls that issue its request, listed in issuedAt), and value.repositorySnapshots pins both endpoints; match basis does not prove host ownership. value.roots lists the root step ids per target; value.readingPlan.ranges lists file, start, end and the step ids each range covers, with the total lines. When partial, an unresolved-link cut is at[0] \"file:line spelling\" followed by its candidates, each \"file::Owner.member\" by containment path.";

const TRACE_BRANCHES = "branches are not evaluated: every call in a body is listed, whichever branch makes it";

export const renderTrace = renderer<TraceValue>(guideOf(TRACE_FULL_GUIDE), (fact) => ({ presentation: presentTrace(fact), guidance: fact.status === "unknown" ? [] : [TRACE_BRANCHES] }));

/** What a line says of a request whose path the snapshot states after a base URL it does not decide (ADR-0054). */
export { BASE_UNDECIDED } from "./presentation/rows.ts";

function workspaceImpactGuidance(fact: Fact<WorkspaceImpactValue>, mode: ResponseMode, context?: RenderContext): string[] {
  if (fact.status === "unknown") return unknownImpactGuide(fact, mode, context);
  const { value } = fact;
  const sections = value.workspace.repos.flatMap((repo) => {
    const section = value.sections[repo];
    if (section === undefined || section.status === "unknown") return [];
    return [
      ...(section.value.impact === undefined ? [] : impactGuidance(section.value.impact, { kind: "section", repo }, context)),
      ...cutCoordinates(cutsOf(section), { kind: "section", repo }, mode, context),
      ...walkBoundRemedies(cutsOf(section), section.inputs.declaredConfig.walk),
    ];
  });
  const recorded = value.links.length > 0 || Object.values(value.sections).some((section) => section.status !== "unknown" && section.value.impact !== undefined && impactHasRecords(section.value.impact));
  return [
    ...(context?.recovery?.status === "unavailable" ? [`Recovery unavailable (${context.recovery.reason}); recorded coordinates do not establish an executable replay.`] : []),
    ...(value.workspace.unserved.length > 0 || value.workspace.unmatchedGateways.length > 0 ? [DECISIONS_HINT] : []),
    ...cutCoordinates(cutsOf(fact), { kind: "fact" }, mode, context),
    ...walkBoundRemedies(cutsOf(fact), fact.inputs.declaredConfig.walk),
    ...sections,
    ...(fact.status === "partial" || recorded ? textModeGuide([...(crossRepository(value) ? [workspaceOwnerGuide(mode)] : []), ...workspaceBaseModuleGuides(value, mode), workspaceSnapshotGuide(fact, context)]) : []),
  ];
}

function literalOwners(fact: Fact<WorkspaceImpactValue>, context?: RenderContext): ReadonlySet<string> {
  return new Set(fact.status === "unknown" ? [] : Object.entries(fact.value.sections).flatMap(([repo, section]) => section.status !== "unknown" && section.value.impact !== undefined && literalHandlers(section.value.impact, { kind: "section", repo }, context) ? [repo] : []));
}

export const renderWorkspaceImpact = renderer<WorkspaceImpactValue>(
  (fact, context) => (fact.status === "unknown" ? unknownImpactGuide(fact, "full", context) : [...workspaceImpactGuide(fact, context), REQUEST_SITE_GUIDE]).join("\n"),
  (fact, mode, context) => ({ presentation: presentWorkspaceImpact(fact, literalOwners(fact, context)), guidance: workspaceImpactGuidance(fact, mode, context) }),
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
  (fact) => ({ presentation: presentWorkspace(fact), guidance: fact.status === "unknown" ? [] : [...(fact.value.unserved.length === 0 ? [] : [DECISIONS_HINT]), REQUEST_SITE_GUIDE] }),
);

export const renderDecisions = renderer<DecisionValue>(
  guideOf("Select value.decisions by kind and subject; inspect evidence, options[].basis and options[].recommended; value.undecidedBase lists the names written only after an undecided base, which raise no decision. Match evidence repositories to value.repositories snapshots."),
  (fact) => ({ presentation: presentDecisions(fact), guidance: [] }),
);

const CONSEQUENCES_FULL_GUIDE = "Match value.answers by index (the order asked, or sorted by operation and property for a change) and check each answer's status, reason and cuts; findings[].value.chain and verdict.witness hold the chains and witnesses, and an unknown finding carries its reason and places. A change's value.change.derivation holds every classified difference (rule, level, operation, property, places) and the derivation frontiers; answers[].derivedFrom.rules names the rules a derived answer follows; value.repositorySnapshots names the snapshot of every repository read.";

export const renderContractConsequences = renderer<ConsequencesValue>(guideOf(CONSEQUENCES_FULL_GUIDE), (fact) => ({ presentation: presentConsequences(fact), guidance: [] }));
