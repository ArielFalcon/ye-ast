import { FUNCTION_VALUE_AWAITS_JDK, type Cut, type CutSubReason, type Fact, type WalkBounds, type WalkBoundsField } from "../../core/domain/shared/fact.ts";
import { isTypeScriptFile } from "../../core/domain/languages/typescript.ts";
import type { WorkspaceSource } from "../../core/ports/workspace-repos.port.ts";
import type { Presentation } from "./model.ts";

type NextStep = NonNullable<Presentation["next"]>[number];
/** What an answer lacks beyond its cuts: outward names nothing given serves, and where its workspace was declared. */
export interface Gaps { unserved?: boolean; workspace?: { source: WorkspaceSource; argument: "repos" | "workspace.repos" } }

const BOUND_OF: Partial<Record<Cut["kind"], WalkBoundsField>> = { depth: "depth", hub: "hubFanIn" };

function stepOf(cut: Cut, walk: WalkBounds | undefined): NextStep | undefined {
  if (cut.kind === "deadline") return DEADLINE;
  const field = BOUND_OF[cut.kind];
  if (field !== undefined && cut.limit !== undefined && walk?.[field] === cut.limit) return { cause: `${cut.kind} cut at budget.${field} ${cut.limit}`, step: `a larger budget.${field} walks further` };
  if (awaitsInstall(cut)) return INSTALL;
  return cut.at.length === 2 && (cut.cause ?? []).some((place) => place.endsWith(` ${FUNCTION_VALUE_AWAITS_JDK}`)) ? JDK : undefined;
}

/** Why a call is open where the types of the libraries a TypeScript source uses may bind it. */
const UNTYPED: readonly (CutSubReason | undefined)[] = ["receiver-untyped", "receiver-outside", "callee-unbound", "unproven"];

/** Whether a named call of a TypeScript source or a template is open for want of a type; one a write or a name only the template holds leaves open is not. */
function awaitsInstall({ reach, reason, subReason, cause }: Cut): boolean {
  const isUntyped = reason === "page-unplanned" || reason === "function-value" ? subReason === undefined : UNTYPED.includes(subReason);
  if (!isUntyped || cause !== undefined || reach.kind !== "call-at") return false;
  const file = reach.place.slice(0, Math.max(0, reach.place.search(/:\d+ /)));
  return isTypeScriptFile(file) || file.endsWith(".html");
}

/** An install the answer used, or one it names as left unused. */
const isInstallDeclared = ({ inputs, ...fact }: Fact<unknown>): boolean => (inputs.buildOutputs ?? []).some(({ kind }) => kind === "node-modules") || (fact.status === "partial" && fact.cuts.some(({ kind }) => kind === "build-output"));

const INSTALL: NextStep = {
  cause: "library types undeclared",
  step: "declare the node_modules your install produced (--node-modules on ye-ast trace, callers, impact or mcp) so calls on the values of its packages are typed",
};
const DEADLINE: NextStep = { cause: "deadline", step: "a narrower scope or fewer targets may let the query finish" };
const JDK: NextStep = {
  cause: FUNCTION_VALUE_AWAITS_JDK,
  step: "declare a JDK (--jdk on ye-ast trace or ye-ast mcp) so the function values of undeclared library calls are read; a one-implementation port is followed once none of them may implement it",
};

/** The argument or tool that lifts each cut or gap of an answer and of the reads it holds, once per distinct cause. */
export function nextSteps(facts: readonly Fact<unknown>[], { unserved = false, workspace }: Gaps = {}): readonly NextStep[] {
  const steps = [
    ...facts.flatMap((fact) => fact.status === "partial" ? fact.cuts.map((cut) => stepOf(cut, fact.inputs.declaredConfig.walk)).filter((step) => step !== INSTALL || !isInstallDeclared(fact)) : fact.status === "unknown" && fact.reason === "deadline" ? [DEADLINE] : []),
    unserved ? { cause: "names or gateways nothing given serves", step: "ye_ast_decisions lists the declarations that resolve them" } : undefined,
    workspace?.source === "none" ? { cause: "no workspace declared", step: `pass ${workspace.argument}, or persist a declaration with ye-ast init --workspace` } : undefined,
  ];
  return [...new Map(steps.flatMap((step) => step === undefined ? [] : [[step.cause, step] as const])).values()];
}
