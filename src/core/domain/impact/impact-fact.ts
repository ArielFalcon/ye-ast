import type { Entrypoint } from "../entrypoints/entrypoint.ts";
import type { Handler } from "../entrypoints/http-route.ts";
import type { SeedBasis } from "../change/seeds.ts";
import type { SettledReason } from "../change/hunk-settling.ts";
import type { Evidence, Finding, WalkBounds } from "../shared/fact.ts";
import type { Asserted } from "../shared/question.ts";
import type { ChangedContract } from "./changed-contracts.ts";
import type { ChangedPath } from "./changed-paths.ts";
import type { ChangedEntrypoint } from "./changed-entrypoints.ts";
import type { ModuleImpactValue } from "./module-dependency.ts";

/** Bounds apply independently to symbol and module walks, each with its own expansion cost. */
export type ImpactBudget = WalkBounds;

/**
 * What a dependence the walk followed is: a call or an instantiation, a use that only names the symbol, or one of the
 * structural dependences (containment, dispatch, a declared relation, an import).
 */
export type DependenceBasis = "call" | "reference" | "contains" | "dispatch" | "relation" | "import";

/**
 * Who established a dependence: ye-ast's own source proof (`proven`), the type checker over the declared build outputs
 * (`typed`, ADR-0037), the index, through a binding or a structure ye-ast
 * accepts (`resolved`), or the index by a name alone (`name-match`): a heuristic edge, or a call on a value receiver no
 * source proof binds to the callee's class (ADR-0029 decision 11). A name match may be no dependence at all.
 */
export type DependenceDerivation = "proven" | "typed" | "resolved" | "name-match";

export interface Seed {
  file: string;
  symbol: string;
  /** The declaration's first line. */
  line: number;
  /** The declaration's last line; absent when the declaration spans one line. */
  endLine?: number;
  /** The declaration's header on one line, as its language's reader states it (ADR-0164); absent when no reader produced one. */
  signature?: string;
  basis: SeedBasis;
}

export interface ImpactedSymbol {
  file: string;
  symbol: string;
  /** `file` for a file whose top-level statements use the symbol it was reached through: `symbol` is the index's name of the file's node, and no `callers` target names it (ADR-0082). */
  kind: string;
  line: number;
  /** The declaration's last line; absent when the declaration spans one line. */
  endLine?: number;
  /** The declaration's header on one line, as its language's reader states it (ADR-0164); absent when no reader produced one. */
  signature?: string;
  depth: number;
  confidence: number;
  /** The callers that call or instantiate the symbol, whether or not the walk followed them; the hub bound counts the same. */
  fanIn: number;
  /**
   * The dependence that first reached the symbol: `lines` are the places inside this symbol's own file, or inside
   * `resource` when present (the template of a component), where it depends on `via`, in line order, and `basis` says
   * what that dependence is and `derivation` who established it. `writes` are those of `lines` that give a field, a
   * property or an enum constant its value; the others read it. `substitutes` are the classes a provider may inject
   * instead of the receiver the call was proven on, each with the provider's site. `asked` is present when the
   * dependence is a use of what was asked, or of a method dispatch stands for it: a file may declare several symbols of
   * the name `via` states. A symbol with neither `asked` nor `also` depends on it only through others.
   */
  via?: Dependence & { asked?: true };
  /**
   * The other places where this symbol uses what was asked, each group with its own confidence: `via` is one dependence, on
   * the surest path and of one certainty, so without these a longer path, a surer call or another requested declaration
   * would hide the rest. Absent when `via` states them all.
   */
  also?: readonly (Dependence & { confidence: number })[];
}

export interface Dependence {
  file: string;
  symbol: string;
  resource?: string;
  lines?: readonly number[];
  writes?: readonly number[];
  basis: DependenceBasis;
  derivation?: DependenceDerivation;
  substitutes?: readonly ReceiverSubstitute[];
}

export interface ReceiverSubstitute {
  file: string;
  symbol: string;
  line: number;
  at: { file: string; line: number };
}

export type ReachedEntrypoint = {
  handler: Handler;
  depth: number;
  confidence: number;
  seeds: readonly number[];
  /** A UI route's declaration: the place its route entry was read at. Absent for every other entrypoint. */
  declaredAt?: Evidence;
} & (
  | { kind: Entrypoint["kind"]; name?: string }
  | { kind: "unknown"; name?: never; observations: readonly [Extract<Finding<Entrypoint>, { status: "unknown" }>, ...Extract<Finding<Entrypoint>, { status: "unknown" }>[]] }
);

export interface ImpactValue {
  /** Present only when the seeds come from a change; `impact.callers` has no merge base. */
  mergeBase?: string;
  seeds: readonly Seed[];
  /** Present only when the seeds come from a change. */
  changedEntrypoints?: readonly ChangedEntrypoint[];
  /**
   * Present only when the seeds come from a change: every changed path the answer read, with what the walk did with it,
   * and the names a removal declared (RFC-0010 "Seeds"). A path absent here was not part of the answer's change.
   */
  changedPaths?: readonly ChangedPath[];
  /** Present when the answer walked for dependents: test files are never dependents (`kindOfChangedFile`), so none is listed; `importers` lists them. */
  testDependents?: "excluded";
  /** Present only when the change added, removed or altered an operation a contract declares. */
  changedContracts?: readonly ChangedContract[];
  /**
   * The hunks that changed no token, each with why (ADR-0043 decisions 1 and 5): present when not empty, sorted by file
   * and by the hunk's first line. `basis: "hunk"` separates them from a settled requested range (`basis: "range"`).
   */
  settled?: readonly SettledChange[];
  symbols: readonly ImpactedSymbol[];
  entrypoints: readonly ReachedEntrypoint[];
  modules?: ModuleImpactValue;
  /** The symbols whose callers the walk followed; `0` when the answer needed no walk. */
  cost: { expansionsUsed: number };
}

/** A hunk a change set aside because no token of it changed (ADR-0043 decision 5). */
export interface SettledHunkChange {
  basis: "hunk";
  file: string;
  /** The hunk's base-side lines; absent where it only added lines. */
  base?: { start: number; end: number };
  /** The hunk's head-side lines; absent where it only removed lines. */
  head?: { start: number; end: number };
  reason: SettledReason;
}

/** A requested range every line of which holds no token (ADR-0043 decision 3). */
export interface SettledRangeChange {
  basis: "range";
  file: string;
  start: number;
  end: number;
  reason: "no-token";
  /** The file's candidate declarations, as the `unknown-symbol` fault lists them today. */
  candidates: readonly string[];
}

/** One shape the field takes; a settled changed hunk is the other (ADR-0043 decision 5, U3). */
export type SettledChange = SettledHunkChange | SettledRangeChange;

export { withCuts as impactFact } from "../shared/question.ts";

/** What an impact answer asserts: a walk over the asked files and every file its value reached (ADR-0042 decision 3). */
export function impactWalk(asked: readonly string[], value: ImpactValue): Asserted {
  const files = new Set(asked);
  for (const seed of value.seeds) files.add(seed.file);
  for (const { file, via, also = [] } of value.symbols) for (const reached of [file, ...[via, ...also].flatMap((dependence) => [dependence?.file, dependence?.resource])]) if (reached !== undefined) files.add(reached);
  for (const { handler } of value.entrypoints) files.add(handler.path);
  for (const { file } of value.modules?.origins ?? []) files.add(file);
  for (const { file, via } of value.modules?.modules ?? []) for (const reached of [file, via?.file]) if (reached !== undefined) files.add(reached);
  return { kind: "walk", files: [...files] };
}
