import { canonicalJson } from "../core/domain/shared/canonical-json.ts";
import { isFullObjectId } from "../core/domain/shared/revision.ts";
import type { Fact } from "../core/domain/shared/fact.ts";
import type { ScopeRequest } from "../core/domain/shared/scope.ts";
import type { Digest } from "../core/ports/digest.port.ts";
import { isWorkspaceReplayContext, type WorkspaceReplayContext } from "../core/domain/topology/workspace-replay.ts";
import { recoveryContext } from "../core/domain/composition/source-read.ts";
import type { ImpactValue } from "../core/domain/impact/impact-fact.ts";
import type { WorkspaceImpactValue } from "../core/ports/workspace-impact-queries.port.ts";
import type { CallersTarget } from "../core/ports/impact-queries.port.ts";
import type { Redaction } from "../core/ports/redaction.port.ts";

/** What asserts a public answer when its query runs again: the digest of its context and fact, or why there is none. */
export type ResultIdentity =
  | { version: 1; status: "available"; resultIdentity: string }
  | { version: 1; status: "unavailable"; reason: "deadline" | "unresolved-context" | "redacted-context" };
type Unavailable = Extract<ResultIdentity, { status: "unavailable" }>;
type Arguments = { repo: string; revision?: string; live?: true; scope?: ScopeRequest };
/** An identity with the pinned query that reproduces the answer, for the tools whose answers publish one. */
export type Recovery =
  | { version: 1; status: "available"; resultIdentity: string; query: { name: "ye_ast_entrypoints"; arguments: Arguments } }
  | { version: 1; status: "available"; resultIdentity: string; query: { name: "ye_ast_callers" | "ye_ast_impact"; arguments: Record<string, unknown> } }
  | Unavailable;

const identityOf = (digest: Digest, name: string, context: object, fact: Fact<unknown>): string => `mcp-r1:${digest.of(canonicalJson(["mcp-recovery-v1", name, context, fact]))}`;

function holds(value: unknown, test: (record: Record<string, unknown>) => boolean): boolean {
  if (Array.isArray(value)) return value.some((member) => holds(member, test));
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return test(record) || Object.values(record).some((member) => holds(member, test));
}

/** A deadline recorded anywhere in the value: an unknown with that reason, or a cut of that kind. */
export function hasDeadline(value: unknown): boolean {
  return holds(value, (record) => (record.status === "unknown" && record.reason === "deadline") || record.kind === "deadline");
}

/** An unknown that could not read its index recorded anywhere in the value. */
export function hasUnavailableIndex(value: unknown): boolean {
  return holds(value, (record) => record.status === "unknown" && record.reason === "index-unavailable");
}

export function entrypointRecovery(fact: Fact<unknown>, original: Fact<unknown>, selected: string, requestedScope: ScopeRequest | undefined, live: boolean, digest: Digest, redaction: Redaction, validate: (args: unknown) => boolean): Recovery {
  const unavailable = (reason: "deadline" | "unresolved-context" | "redacted-context"): Recovery => ({ version: 1, status: "unavailable", reason });
  if (hasDeadline(original) || hasDeadline(fact)) return unavailable("deadline");
  const snap = fact.snapshot;
  if (live ? snap.kind !== "live" || !isFullObjectId(snap.head) || !snap.stateId : snap.kind !== "sha" || !isFullObjectId(snap.sha)) return unavailable("unresolved-context");
  const declared = fact.inputs?.declaredScope;
  if (!declared || !Array.isArray(declared.include) || !Array.isArray(declared.exclude) || !fact.inputs.declaredConfig) return unavailable("unresolved-context");
  const originalScope = original.inputs?.declaredScope;
  if (!originalScope || canonicalJson({ include: originalScope.include, exclude: originalScope.exclude }) !== canonicalJson({ include: declared.include, exclude: declared.exclude })) return unavailable("redacted-context");
  const effectiveScope = { ...(declared.include.length ? { include: declared.include } : {}), ...(declared.exclude.length ? { exclude: declared.exclude } : {}) };
  const args: Arguments = { repo: selected, ...(snap.kind === "live" ? { live: true as const } : { revision: snap.sha }), ...(Object.keys(effectiveScope).length ? { scope: effectiveScope } : {}) };
  if (canonicalJson(redaction.redactValue({ selected, requestedScope, args })) !== canonicalJson({ selected, requestedScope, args })) return unavailable("redacted-context");
  if (!validate(args)) return unavailable("unresolved-context");
  const context = recoveryContext(fact, selected);
  return { version: 1, status: "available", resultIdentity: identityOf(digest, "ye_ast_entrypoints", context, fact), query: { name: "ye_ast_entrypoints", arguments: args } };
}

type RecoveryOptions = {
  fact: Fact<unknown>; original: Fact<unknown>; selected: string;
  requestedScope: ScopeRequest | undefined; requestedBudget: unknown; live: boolean;
  workspace: unknown; offline: boolean | undefined; replay: WorkspaceReplayContext | undefined;
  digest: Digest; redaction: Redaction; validate: (args: unknown) => boolean;
};
const unavailable = (reason: Unavailable["reason"]): Unavailable => ({ version: 1, status: "unavailable", reason });

type IdentifiedRead = Pick<RecoveryOptions, "fact" | "original" | "selected" | "live" | "workspace" | "replay" | "offline">;

function prepare(options: IdentifiedRead) {
  const { fact, original, selected, live, workspace, replay } = options;
  if (hasDeadline(original) || hasDeadline(fact)) return { failure: unavailable("deadline") } as const;
  const snap = fact.snapshot;
  if (canonicalJson(snap) !== canonicalJson(original.snapshot)) return { failure: unavailable("redacted-context") } as const;
  if (live ? snap.kind !== "live" || !isFullObjectId(snap.head) || !snap.stateId : snap.kind !== "sha" || !isFullObjectId(snap.sha)) return { failure: unavailable("unresolved-context") } as const;
  if (workspace !== undefined && (!isWorkspaceReplayContext(replay) || !replay.snapshots.some((s) => s.repo === selected && canonicalJson(s) === canonicalJson(snap)))) return { failure: unavailable("unresolved-context") } as const;
  const declared = fact.inputs?.declaredScope;
  const config = fact.inputs?.declaredConfig;
  if (!declared || !Array.isArray(declared.include) || !Array.isArray(declared.exclude) || !config) return { failure: unavailable("unresolved-context") } as const;
  if (canonicalJson({ scope: original.inputs.declaredScope, config: original.inputs.declaredConfig }) !== canonicalJson({ scope: declared, config })) return { failure: unavailable("redacted-context") } as const;
  const scope = { ...(declared.include.length ? { include: declared.include } : {}), ...(declared.exclude.length ? { exclude: declared.exclude } : {}) };
  const common = { repo: selected, ...(Object.keys(scope).length ? { scope } : {}), ...(config.walk === undefined ? {} : { budget: config.walk }), ...(workspace === undefined ? {} : { workspace, replay, ...(options.offline === undefined ? {} : { offline: options.offline }) }) };
  const context = recoveryContext(fact, selected, workspace === undefined ? undefined : { replay, offline: options.offline });
  return { snap, config, common, context } as const;
}

/**
 * The identity of an answer that publishes no recipe, under the same conditions and over the same digest as the ones
 * that do, so a cursor over any answer fails when the answer changes.
 */
export function resultIdentity(options: Omit<IdentifiedRead, "workspace"> & { name: string; arguments: object; digest: Digest; redaction: Redaction }): ResultIdentity {
  const { fact, selected, name, digest, redaction, replay } = options;
  const prepared = prepare({ ...options, workspace: replay });
  if ("failure" in prepared) return prepared.failure;
  const inputs = { selected, arguments: options.arguments, replay };
  if (canonicalJson(redaction.redactValue(inputs)) !== canonicalJson(inputs)) return unavailable("redacted-context");
  return { version: 1, status: "available", resultIdentity: identityOf(digest, name, prepared.context, fact) };
}

function complete(options: RecoveryOptions, name: "ye_ast_callers" | "ye_ast_impact", args: Record<string, unknown>, context: object, sensitive: object): Recovery {
  const { selected, requestedScope, requestedBudget, workspace, replay, redaction, validate, digest, fact } = options;
  const inputs = { selected, requestedScope, requestedBudget, workspace, replay, ...sensitive, args };
  if (canonicalJson(redaction.redactValue(inputs)) !== canonicalJson(inputs)) return unavailable("redacted-context");
  if (!validate(args)) return unavailable("unresolved-context");
  return { version: 1, status: "available", resultIdentity: identityOf(digest, name, context, fact), query: { name, arguments: args } };
}

export function callersRecovery(options: RecoveryOptions & { targets: readonly CallersTarget[] }): Recovery {
  const prepared = prepare(options);
  if ("failure" in prepared) return prepared.failure;
  const { snap, config, common, context } = prepared;
  if (!Array.isArray(config.targets)) return unavailable("unresolved-context");
  const args = { ...common, ...(snap.kind === "live" ? { live: true as const } : { revision: snap.sha }), targets: options.targets };
  return complete(options, "ye_ast_callers", args, context, { targets: options.targets });
}

export function impactRecovery(options: RecoveryOptions & { requestedChanged: readonly string[] | undefined }): Recovery {
  const prepared = prepare(options);
  if ("failure" in prepared) return prepared.failure;
  const { snap, config, common, context } = prepared;
  const mergeBase = (fact: Fact<unknown>): unknown => fact.status === "unknown" ? undefined : options.workspace === undefined ? (fact.value as ImpactValue).mergeBase : (fact.value as WorkspaceImpactValue).trigger?.mergeBase;
  const base = mergeBase(options.fact);
  if (base !== mergeBase(options.original)) return unavailable("redacted-context");
  if (typeof base !== "string" || !isFullObjectId(base)) return unavailable("unresolved-context");
  const args = { ...common, base, ...(snap.kind === "live" ? { live: true as const } : { head: snap.sha }), ...(config.changed === undefined ? {} : { changed: config.changed }) };
  return complete(options, "ye_ast_impact", args, recoveryContext(options.fact, options.selected, options.workspace === undefined ? undefined : { replay: options.replay, offline: options.offline }, base), { requestedChanged: options.requestedChanged });
}
