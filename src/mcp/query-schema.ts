import { z } from "zod";
import { pageShape, recoveryControlShapeFor, recoveryControlIssues, SELECT_NEEDS_PAGE } from "./evidence-schema.ts";
import { crossField, type CrossField } from "./compact-schema.ts";
import { responseModeSchema } from "./presentation.ts";
import type { QueryFamily } from "../core/ports/evidence-composition.port.ts";
import { isWorkspaceReplayContext } from "../core/domain/topology/workspace-replay.ts";
import { FULL_OBJECT_ID_PATTERN, isFullObjectId } from "../core/domain/shared/revision.ts";
import type { WalkBoundsField } from "../core/domain/shared/fact.ts";
import { isValidGlob } from "../core/domain/shared/scope.ts";
import { SUPPORTED_ENTRIES } from "../core/domain/contracts/hypothesis.ts";
import { ENTRYPOINT_KINDS, mixesTargetKinds, type TRACE_BOUND_FIELDS, type TraceTarget } from "../core/ports/trace-queries.port.ts";

/**
 * The input contracts of the nine query families. Each family has a semantic schema, which carries only the fields that
 * decide what is analysed, and the full schema its tool publishes, built from the same fields plus the presentation and
 * recovery controls. Both share the same refinements, so a semantic query is valid exactly when the original tool would
 * accept it without controls.
 */

export const repo = z.string().min(1).optional().describe("Repo ID; default=launch.");
const revision = z.string().min(1).optional().describe("Commit/ref; default HEAD; match inspected source.");
const workspaceRevision = z.string().regex(/\S/).optional().describe("Commit/ref; default HEAD.");
const live = z
  .boolean()
  .optional()
  .describe("Trusted working tree (staged/unstaged/untracked); excludes revision/head and local offline; impact needs base.");
export const offline = z
  .boolean()
  .optional()
  .describe("Skip workspace remote refresh. Local: ignored, forbidden with live.");

/** A violated cross-field constraint, typed by `constraint` and anchored at the field a caller must change. */
type FieldIssue = { constraint: string; path: (string | number)[]; message: string };

/** Report each violated constraint as its own path-bearing issue instead of one blanket refinement failure. */
function reportIssues<T>(issuesOf: (value: T) => FieldIssue[]) {
  return (value: T, ctx: z.RefinementCtx) => {
    for (const { constraint, path, message } of issuesOf(value)) ctx.addIssue({ code: "custom", path, message, params: { constraint } });
  };
}

/** The field schemas already report malformed controls; the refinement adds only the cross-field constraints. */
const controlIssues = (tool: "entrypoints" | "callers" | "impact", value: { select?: unknown; page?: unknown; workspace?: unknown }) =>
  recoveryControlIssues(tool, value).filter(({ constraint }) => constraint !== "selection-shape" && constraint !== "page-shape");

/** The shape of an input as one line, `{path, id?, live?: true}`: the text a tool publishes for it and a fault answers with. */
function shapeText(schema: z.core.$ZodType): string {
  if (schema instanceof z.ZodOptional) return shapeText(schema.unwrap());
  if (schema instanceof z.ZodArray) return `[${shapeText(schema.element)}]`;
  if (schema instanceof z.ZodLiteral) return [...schema.values].map((value) => JSON.stringify(value)).join("|");
  if (schema instanceof z.ZodObject) return objectText(schema.shape);
  return "";
}
function objectText(shape: z.ZodRawShape): string {
  return `{${Object.entries(shape).map(([name, field]) => `${name}${field instanceof z.ZodOptional ? "?" : ""}${shapeText(field) === "" ? "" : `: ${shapeText(field)}`}`).join(", ")}}`;
}

/** The refusal of an input that has another shape: the keys it does not take, if any, and the shape it takes. */
export const shapeError = (name: string, shape: string) => ({
  error: (issue: { code?: string; keys?: readonly string[] }) => `${issue.code === "unrecognized_keys" ? `unknown ${issue.keys!.join(", ")}: ` : ""}${name} is ${shape}`,
});
const namedObject = <S extends z.ZodRawShape>(name: string, shape: S) => z.strictObject(shape, shapeError(name, objectText(shape)));
const namedList = <T extends z.ZodType>(name: string, item: T) => z.array(item, shapeError(name, `[${shapeText(item)}]`)).min(1);

/** Runtime validation and tool discovery share the same working-tree exclusions. */
function liveSchema<S extends z.ZodRawShape>(shape: S, fields: readonly (keyof S & string)[], schema = z.strictObject(shape)) {
  for (const field of fields) {
    schema = schema.refine((value: Record<string, unknown>) => !(value["live"] === true && value[field] !== undefined), { message: `live reads the working tree; omit ${field} or live`, path: [field], params: { constraint: "live-excludes" } });
  }
  return schema.meta(crossField(...fields.map(liveExclusion)));
}
function liveExclusion(field: string): CrossField {
  return { dependentSchemas: { [field]: { properties: { live: { const: false } } } } };
}
const count = z.int().positive();

const bound = count.optional();
/** Exhaustive over the fields, so a bound added to `ImpactBudget` fails to compile until it is accepted here. */
const BUDGET_FIELDS: Readonly<Record<WalkBoundsField, typeof bound>> = { depth: bound, hubFanIn: bound, expansions: bound };
/** Exhaustive over the trace's own bounds; a caller-count bound has no outbound meaning, so the strict object refuses it. */
const TRACE_BUDGET_FIELDS: Readonly<Record<(typeof TRACE_BOUND_FIELDS)[number], typeof bound>> = { depth: bound, expansions: bound };
const budgetOf = <S extends z.ZodRawShape>(fields: S, meaning: string) => namedObject("budget", fields)
  .optional()
  .describe(`${objectText(fields)}: ${meaning}. Limits the work, not the reply; unset by default, and what a bound stops is a cut. Raise the one a cut names. Example: {"depth":2}`);
export const budget = budgetOf(BUDGET_FIELDS, "levels from the seeds, dependents a declaration may have and still be expanded, expansions per walk");
const traceBudget = budgetOf(TRACE_BUDGET_FIELDS, "call levels whose body is read, bodies read in all");

const WORKSPACE_REPO_FIELDS = {
  path: z.string().regex(/\S/).describe("Local Git root."),
  id: z.string().regex(/\S/).optional().describe("Default: the folder name."),
  revision: z.string().regex(/\S/).optional(),
  live: z.literal(true).optional(),
};
const workspaceRepo = liveSchema(WORKSPACE_REPO_FIELDS, ["revision"], namedObject("a repos entry", WORKSPACE_REPO_FIELDS));
const workspaceRepos = namedList("repos", workspaceRepo).optional();
const gateways = namedList("gateways", namedObject("a gateways entry", { prefix: z.string().min(1).describe("Such as the first path segment of the calls."), repo: z.string().min(1).describe("ID of the repository serving it.") })).optional();

const WORKSPACE_FIELDS = { repos: workspaceRepos, gateways };
const workspaceOf = (omitted: string) => namedObject("workspace", WORKSPACE_FIELDS)
  .optional()
  .describe(`${objectText(WORKSPACE_FIELDS)}; {} takes the persisted members. Omitted: ${omitted}. Example: {"repos":[{"path":"/work/web","id":"web"}],"gateways":[{"prefix":"api","repo":"web"}]}`);
export const workspace = workspaceOf("this repository alone");

const globs = z
  .array(z.string().refine(isValidGlob, "a glob is relative to the repository root, with / separators and no empty, . or .. segment"))
  .min(1)
  .optional();
export const scope = z
  .strictObject({
    include: globs,
    exclude: globs,
  })
  .optional();

const file = z.string().min(1);

/** The SDK reports a refused union by its message alone, so the message names the keys of every shape the union accepts. */
function shapesError(subject: string, options: readonly z.ZodObject[]): string {
  return `${subject} is an object of one of these shapes: ${options.map((option) => `{ ${Object.keys(option.shape).join(", ")} }`).join(" or ")}`;
}

const targetShapes = [
  z
    .strictObject({
      file,
      symbol: z
        .string()
        .min(1)
        .describe("Name or dotted path as ye_ast_outline nests it, e.g. Order.save; matches every declaration whose path ends with it."),
    }),
  z
    .strictObject({ file, start: count, end: count })
    .refine(({ start, end }) => end >= start, { message: "end must not precede start", path: ["end"] })
    .describe("Lines, 1-based and inclusive."),
] as const;
export const target = z.union(targetShapes, { error: shapesError("a target", targetShapes) });

const focusShapes = [
  z.strictObject({ file, symbol: z.string().min(1).describe("Name or dotted path, e.g. Order.save; matches every declaration whose path ends with it.") }),
  z.strictObject({ file, line: count.describe("Selects the innermost declaration holding it.") }),
] as const;
const focusSelector = z.union(focusShapes, { error: shapesError("a focus", focusShapes) });

// Scope permits line terminators inside a segment; inspect every character and require the absolute end of input.
const recipeGlob = z.string().refine(isValidGlob).meta({ pattern: "^(?![\\s\\S]*(?:^|/)\\.{0,2}(?:/|(?![\\s\\S])))[^\\\\]+(?![\\s\\S])" });
const recipeScope = z.strictObject({ include: z.array(recipeGlob).min(1).optional(), exclude: z.array(recipeGlob).min(1).optional() });
const pinnedRevision = z.string().refine(isFullObjectId, "a full commit object ID").meta({ pattern: FULL_OBJECT_ID_PATTERN });

const replaySchema = z.strictObject({
  version: z.literal(1),
  declaration: z.string().regex(/^ws-r1:[0-9a-f]{64}$/),
  snapshots: z.array(z.discriminatedUnion("kind", [z.strictObject({ repo: z.string().regex(/\S/), kind: z.literal("sha"), sha: pinnedRevision }), z.strictObject({ repo: z.string().regex(/\S/), kind: z.literal("live"), head: pinnedRevision, stateId: z.string().regex(/\S/) })])).meta({ uniqueItems: true }).describe("Echo actual snapshots in repo-ID order, one per ID."),
}).refine(isWorkspaceReplayContext, { message: "echo snapshots in repo-ID order, one per ID", path: ["snapshots"] });

/** The recovery recipes: the arguments a pinned replay reruns, validated beside the family's own schema. */
export const recipeArguments = z.union([
  z.strictObject({ repo: z.string().min(1), revision: pinnedRevision, scope: recipeScope.optional() }),
  z.strictObject({ repo: z.string().min(1), live: z.literal(true), scope: recipeScope.optional() }),
]);
const impactRecipeCommon = { repo: z.string().min(1), base: pinnedRevision, scope: recipeScope.optional(), changed: z.array(recipeGlob).min(1).optional(), budget };
export const impactRecipe = z.union([
  z.strictObject({ ...impactRecipeCommon, head: pinnedRevision }),
  z.strictObject({ ...impactRecipeCommon, live: z.literal(true) }),
  z.strictObject({ ...impactRecipeCommon, head: pinnedRevision, workspace: workspace.unwrap(), replay: replaySchema, offline }),
  z.strictObject({ ...impactRecipeCommon, live: z.literal(true), workspace: workspace.unwrap(), replay: replaySchema, offline }),
]);
const callerRecipeCommon = { repo: z.string().min(1), targets: z.array(target).min(1), scope: recipeScope.optional(), budget, };
export const callersRecipe = z.union([
  z.strictObject({ ...callerRecipeCommon, revision: pinnedRevision }),
  z.strictObject({ ...callerRecipeCommon, live: z.literal(true) }),
  z.strictObject({ ...callerRecipeCommon, revision: pinnedRevision, workspace: workspace.unwrap(), replay: replaySchema, offline }),
  z.strictObject({ ...callerRecipeCommon, live: z.literal(true), workspace: workspace.unwrap(), replay: replaySchema, offline }),
]);

/**
 * Callers and impact share their cross-field rule: replay requires workspace; a workspace read refuses `live: false` and
 * blank revisions; local live refuses `offline`.
 */
function traversalIssues(value: { replay?: unknown; workspace?: unknown; live?: unknown; offline?: unknown; revision?: unknown; head?: unknown }): FieldIssue[] {
  const issues: FieldIssue[] = [];
  if (value.replay !== undefined && value.workspace === undefined) issues.push({ constraint: "replay-requires-workspace", path: ["replay"], message: "replay requires workspace" });
  if (value.workspace !== undefined) {
    if (value.live === false) issues.push({ constraint: "workspace-live", path: ["live"], message: "with workspace, live is true or omitted" });
    for (const field of ["revision", "head"] as const) {
      const ref = value[field];
      if (typeof ref === "string" && !/\S/.test(ref)) issues.push({ constraint: "workspace-blank-ref", path: [field], message: `with workspace, ${field} must not be blank` });
    }
  }
  if (value.live === true && value.workspace === undefined && value.offline !== undefined) issues.push({ constraint: "offline-requires-workspace", path: ["offline"], message: "offline only applies with workspace; omit it for a local live read" });
  return issues;
}
/** `ref` is the family's own revision field; the other one is not a property of the strict root. */
const traversalConstraints = (ref: "revision" | "head"): CrossField => ({
  dependentRequired: { replay: ["workspace"] },
  dependentSchemas: {
    workspace: { properties: { live: { const: true }, [ref]: { pattern: "\\S" } } },
    offline: { anyOf: [{ required: ["workspace"] }, { properties: { live: { const: false } } }] },
  },
});

const mode = responseModeSchema;

// Field order is part of the published schema: `mode` keeps its original position in every shape.
const entrypointFields = { repo, revision, live, scope };
const callersFields = { repo, revision, live, offline, targets: z.array(target).min(1), scope, budget };
const impactFields = {
  repo,
  base: z.string().min(1).describe("Commit to compare with, e.g. main; the diff starts at its merge base with head."),
  head: z.string().min(1).optional(),
  live, offline, scope,
  changed: globs.describe("Globs of the changed paths to start from, default all. Unlike scope, it does not limit where consequences are found. A glob that matches nothing is a fault."),
  budget,
};
const crossingFields = { workspace, replay: replaySchema.optional().describe("The replay object of a workspace recovery, copied as it is; needs workspace.") };

const changeEntry = z.union([z.string(), z.record(z.string(), z.unknown())]);
const hypothesis = z.strictObject({
  method: z.string().describe("Such as GET."),
  path: z.string().describe("As the served route spells it, context prefix included: /api/owners/{id}."),
  target: z.string().describe("response (what the handler returns) or request (the body it reads)."),
  property: z.string().describe("Path from the body root; [] marks array elements: pets[].name."),
  change: z.union([changeEntry, z.array(changeEntry).min(1)]).describe(`One entry or a list for the same property. For response: ${SUPPORTED_ENTRIES.response.join(", ")}. For request: ${SUPPORTED_ENTRIES.request.join(", ")}. An object entry has that one key.`),
});
const consequencesFields = {
  repo,
  workspace: workspaceOf("the persisted workspace, or this repository when there is none"),
  scope,
  hypotheses: z.array(hypothesis).min(1).optional().describe("Changes to suppose; give these or base."),
  base: z.string().min(1).optional().describe("Commit to compare with: the changes are those of its contract against head."),
  head: z.string().min(1).optional(),
  revision: z.string().min(1).optional(),
  live: z.boolean().optional(),
};
/** Exactly one subject, and each of `head` and `revision` only beside the subject that reads it; `live` is excluded by `liveSchema`. */
function consequencesIssues(value: { hypotheses?: unknown; base?: unknown; head?: unknown; revision?: unknown }): FieldIssue[] {
  const issues: FieldIssue[] = [];
  if ((value.hypotheses === undefined) === (value.base === undefined)) issues.push({ constraint: "one-subject", path: ["hypotheses"], message: "give exactly one of hypotheses and base" });
  if (value.head !== undefined && value.base === undefined) issues.push({ constraint: "head-requires-base", path: ["head"], message: "head applies to a change: give base, or omit head" });
  if (value.revision !== undefined && value.base !== undefined) issues.push({ constraint: "revision-requires-hypotheses", path: ["revision"], message: "revision applies to hypotheses; a change reads head" });
  return issues;
}
const consequencesConstraints: CrossField = crossField(liveExclusion("revision"), liveExclusion("base"), {
  dependentRequired: { head: ["base"] },
  dependentSchemas: { base: { not: { anyOf: [{ required: ["hypotheses"] }, { required: ["revision"] }] } } },
  if: { not: { required: ["base"] } },
  then: { required: ["hypotheses"] },
});
const consequencesInput = <S extends z.ZodRawShape>(shape: S) =>
  liveSchema({ ...consequencesFields, ...shape }, ["revision", "base"]).superRefine(reportIssues(consequencesIssues)).meta(consequencesConstraints);
const fileFields = { repo, revision, live, files: z.array(z.string().min(1)).min(1), scope };
const outlineFields = {
  repo, revision, live,
  files: fileFields.files.optional().describe("Files to list whole; give these or focus."),
  focus: z.array(focusSelector).min(1).optional(),
  scope,
};
const exactlyOneSubject = (value: { files?: unknown; focus?: unknown }): boolean => (value.files === undefined) !== (value.focus === undefined);
const ONE_SUBJECT = { message: "give exactly one of files and focus", path: ["files"], params: { constraint: "one-subject" } };
const subjectConstraint: CrossField = { dependentSchemas: { files: { not: { required: ["focus"] } } }, if: { not: { required: ["files"] } }, then: { required: ["focus"] } };
const traceTarget = z.union([
  ...target.options,
  z.strictObject({ kind: z.enum(ENTRYPOINT_KINDS), name: z.string().min(1) }).describe("As ye_ast_entrypoints names it; starts at its handler or component."),
]);
const traceFields = { repo, revision, live, workspace, offline, targets: z.array(traceTarget).min(1).refine((targets) => !mixesTargetKinds(targets as TraceTarget[]), "declarations or entrypoints, not both").describe("Declarations and lines, or entrypoints, not both."), scope, budget: traceBudget };
const workspaceFields = { repo, revision: workspaceRevision, live: z.literal(true).optional(), offline, scope, repos: workspaceRepos, gateways };

/** The semantic inputs: what the analysis reads, without presentation or recovery controls. */
export const SEMANTIC_INPUTS = {
  entrypoints: liveSchema(entrypointFields, ["revision"]),
  callers: liveSchema({ ...callersFields, ...crossingFields }, ["revision"])
    .superRefine(reportIssues(traversalIssues))
    .meta(crossField(liveExclusion("revision"), traversalConstraints("revision"))),
  impact: liveSchema({ ...impactFields, ...crossingFields }, ["head"])
    .superRefine(reportIssues(traversalIssues))
    .meta(crossField(liveExclusion("head"), traversalConstraints("head"))),
  importers: liveSchema(fileFields, ["revision"]),
  outline: liveSchema(outlineFields, ["revision"]).refine(exactlyOneSubject, ONE_SUBJECT).meta(crossField(liveExclusion("revision"), subjectConstraint)),
  trace: liveSchema(traceFields, ["revision"]).superRefine(reportIssues(traversalIssues)).meta(crossField(liveExclusion("revision"), traversalConstraints("revision"))),
  workspace: liveSchema(workspaceFields, ["revision"]),
  decisions: liveSchema(workspaceFields, ["revision"]),
  contract_consequences: consequencesInput({}),
} satisfies Record<QueryFamily, z.ZodType>;

/** The inputs each original tool publishes and validates: the semantic fields plus presentation and recovery controls. */
const answerBytes = z.int().nonnegative().optional().describe("Upper bound on the reply in bytes; a larger value adds nothing.");

export const TOOL_INPUTS = {
  entrypoints: liveSchema({ ...entrypointFields, mode, answerBytes, ...recoveryControlShapeFor("entrypoints") }, ["revision"])
    .superRefine(reportIssues((value) => controlIssues("entrypoints", value)))
    .meta(crossField(liveExclusion("revision"), SELECT_NEEDS_PAGE)),
  callers: liveSchema({ ...callersFields, mode, answerBytes, ...crossingFields, ...recoveryControlShapeFor("callers") }, ["revision"])
    .superRefine(reportIssues((value) => controlIssues("callers", value)))
    .superRefine(reportIssues(traversalIssues))
    .meta(crossField(liveExclusion("revision"), traversalConstraints("revision"), SELECT_NEEDS_PAGE)),
  impact: liveSchema({ ...impactFields, mode, answerBytes, ...crossingFields, ...recoveryControlShapeFor("impact") }, ["head"])
    .superRefine(reportIssues((value) => controlIssues("impact", value)))
    .superRefine(reportIssues(traversalIssues))
    .meta(crossField(liveExclusion("head"), traversalConstraints("head"), SELECT_NEEDS_PAGE)),
  importers: liveSchema({ ...fileFields, mode, answerBytes, ...pageShape }, ["revision"]),
  outline: liveSchema({ ...outlineFields, mode, answerBytes, ...pageShape }, ["revision"]).refine(exactlyOneSubject, ONE_SUBJECT).meta(crossField(liveExclusion("revision"), subjectConstraint)),
  trace: liveSchema({ ...traceFields, mode, answerBytes, ...pageShape }, ["revision"]).superRefine(reportIssues(traversalIssues)).meta(crossField(liveExclusion("revision"), traversalConstraints("revision"))),
  workspace: liveSchema({ ...workspaceFields, mode, answerBytes, ...pageShape }, ["revision"]),
  decisions: liveSchema({ ...workspaceFields, mode, answerBytes, ...pageShape }, ["revision"]),
  contract_consequences: consequencesInput({ mode, answerBytes, ...pageShape }),
} satisfies Record<QueryFamily, z.ZodType>;

export type QueryName = `ye_ast_${QueryFamily}`;
export type SemanticArguments<F extends QueryFamily> = z.infer<(typeof SEMANTIC_INPUTS)[F]>;
export type ToolArguments<F extends QueryFamily> = z.infer<(typeof TOOL_INPUTS)[F]>;
export type SemanticQuery = { [F in QueryFamily]: { name: `ye_ast_${F}`; arguments: SemanticArguments<F> } }[QueryFamily];
export type SemanticQueryOf<F extends QueryFamily> = Extract<SemanticQuery, { name: `ye_ast_${F}` }>;

/** The family a query name addresses. */
export function familyOf(name: QueryName): QueryFamily {
  return name.slice("ye_ast_".length) as QueryFamily;
}

/** The three families whose answers carry an `mcp-r1` recovery identity. */
export type RecoverableFamily = "entrypoints" | "impact" | "callers";
/**
 * One query of a composition: a semantic query, with an `mcp-r1` assertion only where the family already has recovery.
 * The runtime schema of `ye_ast_compose` (composition-schema.ts) must accept exactly these shapes.
 */
export type ComposeQuery = {
  [F in QueryFamily]: { name: `ye_ast_${F}`; arguments: SemanticArguments<F> } & (F extends RecoverableFamily ? { expect?: `mcp-r1:${string}` } : { expect?: never });
}[QueryFamily];
