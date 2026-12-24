import { kindOfChangedFile } from "../../domain/change/changed-file.ts";
import { hasTyping } from "../../domain/languages/profiles.ts";
import { isTypeScriptSource } from "../../domain/languages/typescript.ts";
import type { DeclaredScope } from "../../domain/shared/fact.ts";
import { declarationAnchor, declarationUseKey, referenceKey, rootedName, uniqueReferenceKeys } from "../../domain/impact/impact-cuts.ts";
import { CALL_EDGE_KINDS, mayName, readsPastRoot } from "../../domain/impact/edge-policy.ts";
import { nameTail } from "../../domain/shared/call-place.ts";
import type { CodeGraphReader, GraphSymbol, GraphUnresolvedReference } from "../../ports/code-graph.port.ts";
import type { ImportOriginSite, ImportOrigins } from "../../ports/import-origins.port.ts";
import type { CommitExtraction } from "../snapshot/read-snapshot.ts";
import { unresolvedReferencesIn } from "./declaration-uses.ts";
import type { FollowedEdge } from "./edge-targets.ts";
import { provenKey, typedDeclaration } from "./proven-calls.ts";
import type { TypeTarget } from "../../ports/type-bindings.port.ts";

/** The head's sources the walk reads: written, in scope, and of a kind an extractor covers. */
function sourceFilesOf(headTree: Pick<CommitExtraction, "export">): string[] {
  return headTree.export.files.filter((file) => file.written && kindOfChangedFile(file.path) === "source").map((file) => file.path);
}

/** The references the index could not settle in the head's sources, retyped calls included (`unresolvedReferencesIn`). */
export function unresolvedOf(store: CodeGraphReader, headTree: Pick<CommitExtraction, "export">): readonly GraphUnresolvedReference[] {
  return unresolvedReferencesIn(store, sourceFilesOf(headTree));
}

/**
 * The two proofs a file's own imports make about the references the index could not settle: the places whose root the
 * proof places outside the repository, and the file a bare name imported from the repository resolves to. The first
 * retires a cut (`ADR-0019`); the second is what lets a bare reference be attributed to the declaration it actually
 * names instead of to a homonym (`RFC-0016` S12). A file the reader does not know proves nothing, and a root a call reads
 * past (`readsPastRoot`) proves where the chain starts, not what the call runs.
 */
export async function referenceProofsOf(reader: ImportOrigins | undefined, store: CodeGraphReader, headTree: Pick<CommitExtraction, "export" | "sources">, signal?: AbortSignal, unresolved: readonly GraphUnresolvedReference[] = unresolvedOf(store, headTree)): Promise<ReferenceProofs> {
  const external = new Set<string>();
  const bound = new Map<string, string>();
  const localParameters = new Set<string>();
  const validOccurrences = new Set<string>();
  const thisMemberCalls = new Set<string>();
  if (reader === undefined) return { external, bound, localParameters, validOccurrences, thisMemberCalls };
  const unique = uniqueReferenceKeys(unresolved);
  const asked = unresolved.flatMap((reference) => {
    const key = referenceKey(reference);
    const name = rootedName(reference.name);
    if (key === undefined || !unique.has(key) || reference.kind === "imports" || !name) return [];
    const site: ImportOriginSite = { file: reference.file, line: reference.line, column: reference.column + 1, name, fullName: reference.name, kind: reference.kind };
    return [{ key, reference, site }];
  });
  const findings = await reader.origins(asked.map(({ site }) => site), signal);
  for (const [index, { key, reference }] of asked.entries()) {
    const finding = findings[index];
    if (finding?.occurrence === true) validOccurrences.add(key);
    if (finding?.status !== "complete" || finding.occurrence !== true) continue;
    if ((finding.value.kind === "external" || finding.value.kind === "ambient") && !readsPastRoot(reference.kind, reference.name.split(".").length)) external.add(key);
    if (finding.value.kind === "repository") bound.set(key, finding.value.file);
    if (finding.value.kind === "local-parameter" && reference.name === finding.value.name && reference.kind === "calls") localParameters.add(key);
    if (finding.value.kind === "this-member" && reference.name === finding.value.name && reference.kind === "calls") thisMemberCalls.add(key);
  }
  return { external, bound, localParameters, validOccurrences, thisMemberCalls };
}

/** What a file's own imports prove about the references the index could not settle. */
export interface ReferenceProofs {
  /** Places whose root a proof puts outside the repository: an import binding, or an ambient library name. */
  external: ReadonlySet<string>;
  /** The file a bare name imported from the repository resolves to, keyed by the complete occurrence. */
  bound: ReadonlyMap<string, string>;
  localParameters: ReadonlySet<string>;
  validOccurrences: ReadonlySet<string>;
  /** Bare graph calls the syntax writes on `this` inside a class member, keyed by the complete occurrence. */
  thisMemberCalls: ReadonlySet<string>;
}

/**
 * The references of a nominal language the index left unresolved that carry the name of a declaration their place cannot
 * name (`mayName`), by `declarationUseKey`: a package segment spelled as a method is no use of it. A place that may name
 * one declaration of a file and name keeps every declaration a cut anchors alike.
 */
export async function misreadUses(origins: Pick<ImportOrigins, "rootOrigins"> | undefined, unresolved: readonly GraphUnresolvedReference[], declarations: readonly GraphSymbol[], signal?: AbortSignal): Promise<ReadonlySet<string>> {
  if (origins === undefined) return new Set();
  const byName = Map.groupBy(declarations, ({ name }) => name);
  const unique = uniqueReferenceKeys(unresolved);
  const open = unresolved.flatMap((reference) => {
    const key = referenceKey(reference);
    const named = byName.get(nameTail(reference.name));
    return key === undefined || !unique.has(key) || named === undefined || reference.kind !== "references" || !hasTyping(reference.file, "nominal") ? [] : [{ key, reference, named }];
  });
  if (open.length === 0) return new Set();
  const roots = await origins.rootOrigins(open.map(({ reference: { file, line, column, kind, name } }) => ({ file, line, column: column + 1, kind, name: nameTail(name) })), signal);
  return new Set(open.flatMap(({ key, named }, index) => [...Map.groupBy(named, ({ file, name }) => declarationAnchor(file, name))].flatMap(([anchor, alike]) => (alike.some(({ kind }) => mayName(roots[index]?.names, kind)) ? [] : [declarationUseKey(anchor, key)]))));
}

/**
 * What the type checker binds the calls the index left unresolved to (ADR-0037 decision 10): a call bound outside the
 * repository is settled, so its cut retires, and one bound to a repository declaration the graph holds is settled as an
 * edge into it. A call bound to a declaration the graph does not hold keeps its cut.
 */
export function typedReferencesOf(store: CodeGraphReader, unresolved: readonly GraphUnresolvedReference[], typed: ReadonlyMap<string, TypeTarget>): { settled: ReadonlySet<string>; edges: readonly FollowedEdge[] } {
  const settled = new Set<string>();
  const into: { reference: GraphUnresolvedReference; target: GraphSymbol }[] = [];
  for (const reference of unresolved) {
    const key = referenceKey(reference);
    const bound = CALL_EDGE_KINDS.includes(reference.kind) ? typed.get(provenKey(reference.file, reference.line, reference.column + 1, nameTail(reference.name))) : undefined;
    if (key === undefined || bound === undefined) continue;
    const target = bound.kind === "repository" ? typedDeclaration(store, bound) : undefined;
    if (bound.kind === "repository" && target === undefined) continue;
    settled.add(key);
    if (target !== undefined) into.push({ reference, target });
  }
  const sources = new Map(store.symbolsByIds([...new Set(into.map(({ reference }) => reference.from))]).map((symbol) => [symbol.id, symbol]));
  const edges = into.flatMap(({ reference, target }): FollowedEdge[] => {
    const source = sources.get(reference.from);
    if (source === undefined) return [];
    const edge = { source: source.id, target: target.id, kind: reference.kind, line: reference.line, column: reference.column, confidence: null, provenance: null, synthesizedBy: null, resolvedFrom: null };
    return [{ edge, source, target }];
  });
  return { settled, edges };
}
