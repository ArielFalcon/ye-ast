import { isJsonModuleResource } from "../../domain/languages/typescript.ts";
import { profileOf } from "../../domain/languages/profiles.ts";
import { NOT_DECLARED_KINDS, sortedUnique, stemOf, unresolvedNamersOf, unresolvedPlacesOf, type ImportedFile, type ImportPlace } from "../../domain/impact/importers-fact.ts";
import { compareText } from "../../domain/shared/code-node.ts";
import { EDGE_POLICY, followedEdge, isClassKind, isOwnerKind } from "../../domain/impact/edge-policy.ts";
import type { UnreadRelation, UnresolvedUse } from "../../domain/impact/impact-cuts.ts";
import type { CodeGraphReader, GraphEdge, GraphNodeId, GraphSymbol } from "../../ports/code-graph.port.ts";
import type { ModuleDependencies } from "../../domain/impact/module-dependency.ts";
import type { Relation } from "../../domain/relations/relation.ts";
import type { Finding } from "../../domain/shared/fact.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { RelationExtraction } from "../relations/relation-extractor.ts";
import type { EdgeTargets, FollowedEdge } from "../navigation/edge-targets.ts";
import type { AttributedCall } from "../navigation/reverse-calls.ts";
import { edgesInto, guessedEdgesInto } from "../navigation/graph-edges.ts";

export interface ImportersRead {
  /** One entry per requested file the index holds, in path order. */
  files: ImportedFile[];
  /** The requested files the index holds no node of. */
  unheld: string[];
}

const CONTAINMENT = "contains";
const IMPORT = "imports";
/** The edges that are no use (RFC-0010 "Edge policy"): containment is structure, and a router link is navigation. Every other kind makes its source file a user. */
const NO_USE: readonly string[] = [CONTAINMENT, "navigates"];
/** The relations a source states by naming the target; advice selects a method that names nothing of it. */
const WRITTEN_RELATIONS: readonly string[] = ["references", ...EDGE_POLICY.relations.kinds];

/**
 * What the base binds into declarations beyond the index's edges into them (ADR-0041 U5): the edges it moves there and
 * the written calls the index does not record, bound or attributed to them.
 */
export type BoundInto = (nodes: readonly GraphSymbol[], signal?: AbortSignal) => Promise<{ edges: readonly FollowedEdge[]; attributed: readonly AttributedCall[] }>;

/** What the snapshot's sources state beyond the index; a reading left out adds nothing. */
export interface SourceReadings {
  modules?: ModuleDependencies | undefined;
  relations?: Pick<RelationExtraction, "relations" | "unresolved"> | undefined;
  targets?: EdgeTargets | undefined;
  into?: BoundInto | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * The edges into a file are read by the policy every family follows (`edgesInto`, `followedEdge`): what the index
 * synthesizes for dispatch or a template makes no user, since the relations state the template uses, and a file whose
 * only edges into the file are name matches is one of its `unresolvedNamers`, as is one that writes a name the relations
 * leave open between declarations. With `targets`, an edge they judge to reach another declaration than the file's, or
 * none, makes no user either.
 */
export async function readImporters(store: CodeGraphReader, requested: readonly string[], references: readonly UnresolvedUse[], { modules, relations, targets, into, signal }: SourceReadings = {}): Promise<ImportersRead> {
  const files: ImportedFile[] = [];
  const unheld: string[] = [];
  const parsed = new Set(modules?.files.map(({ file }) => file));
  const resources = new Set(modules?.files.filter((entry) => entry.resource === true).map(({ file }) => file));
  const consumers = consumersByFile(modules);
  const related = relatedInto(relations?.relations ?? []);
  const unreadRelations = new Set((relations?.relations ?? []).flatMap((finding) => (finding.status === "unknown" ? finding.evidence.map(({ path }) => path) : [])));
  for (const file of sortedUnique(requested)) {
    const nodes = store.symbolsInFiles([file]);
    if ((isJsonModuleResource(file) && !resources.has(file)) || (nodes.length === 0 && !parsed.has(file))) {
      unheld.push(file);
      continue;
    }
    const [incoming, guesses] = [edgesInto, guessedEdgesInto].map((edgesOf) => edgesOf(store, nodes.map((node) => node.id)).filter((edge) => !NO_USE.includes(edge.kind))) as [GraphEdge[], GraphEdge[]];
    const sources = new Map(store.symbolsByIds([...new Set([...incoming, ...guesses].map((edge) => edge.source))]).map((symbol) => [symbol.id, symbol]));
    /** A template guess stands, as a match, only for a component whose own template uses were left unread. */
    const read = [...incoming, ...guesses.filter((edge) => { const source = sources.get(edge.source); return source !== undefined && isClassKind(source.kind) && unreadRelations.has(source.file); })];
    const { edges, matched } = await reaching(targets, file, read, sources, new Map(nodes.map((node) => [node.id, node])), signal);
    const sourceFiles = new Map([...sources.values()].map((symbol) => [symbol.id, symbol.file]));
    const from = (accept: (edge: GraphEdge) => boolean): string[] =>
      sortedUnique(edges.filter(accept).flatMap((edge) => sourceFiles.get(edge.source) ?? []).filter((other) => other !== file));
    const declared = new Set(nodes.filter((node) => !NOT_DECLARED_KINDS.includes(node.kind)).map((node) => node.name));
    const qualified = new Set(nodes.map((node) => node.qualifiedName));
    const { imports, reexports, dynamic, types, handed, places: stating } = consumers.get(file) ?? noConsumers();
    const bound = into === undefined ? { edges: [], attributed: [] } : await into(nodes, signal);
    const boundUsers = bound.edges.flatMap(({ source, target }) => (target.file === file ? [source.file] : []));
    const stated = related.get(file) ?? [];
    const users = sortedUnique([...from((edge) => !matched.has(edge)), ...boundUsers, ...stated.map(({ user }) => user), ...imports, ...reexports, ...dynamic, ...types].filter((source) => source !== file));
    const open = openNamesOf(relations?.unresolved ?? [], qualified);
    const matchers = [...from((edge) => matched.has(edge)), ...open.map((use) => use.file), ...handed.map((place) => place.file), ...bound.attributed.map(({ call }) => call.reference.file)].filter((source) => source !== file && !users.includes(source));
    const candidates: { file: string; line: number | null }[] = [
      ...edges.flatMap((edge) => { const source = sourceFiles.get(edge.source); return source === undefined ? [] : [{ file: source, line: edge.line }]; }),
      ...bound.edges.filter(({ target }) => target.file === file).map(({ source, edge }) => ({ file: source.file, line: edge.line })),
      ...bound.attributed.map(({ call }) => ({ file: call.reference.file, line: call.reference.line })),
      ...stated.map(({ place }) => place),
      ...open.map(({ file, line }) => ({ file, line })),
      ...stating,
      ...handed,
      ...unresolvedPlacesOf(file, declared, qualified, references),
    ];
    const unique = new Map<string, ImportPlace>();
    for (const place of candidates) if (place.file !== file && place.line !== null && Number.isInteger(place.line) && place.line > 0) unique.set(`${place.file}\0${place.line}`, { file: place.file, line: place.line });
    const places = [...unique.values()].sort((a, b) => compareText(a.file, b.file) || a.line - b.line);
    files.push({
      file,
      ...(places.length === 0 ? {} : { places }),
      importers: sortedUnique([...from((edge) => edge.kind === IMPORT).filter((source) => !(reexports.has(source) || dynamic.has(source) || types.has(source)) || imports.has(source)), ...imports].filter((source) => source !== file)),
      ...(modules === undefined ? {} : { reexporters: sortedUnique([...reexports].filter((source) => source !== file)) }),
      ...(modules === undefined ? {} : { dynamicImporters: sortedUnique([...dynamic].filter((source) => source !== file)), typeImporters: sortedUnique([...types].filter((source) => source !== file)) }),
      users,
      unresolvedNamers: sortedUnique([...unresolvedNamersOf(file, declared, qualified, references), ...matchers]),
    });
  }
  return { files, unheld };
}

/** Who states a module dependence on one file, by the form of the statement, and where. */
interface Consumers {
  imports: Set<string>;
  reexports: Set<string>;
  dynamic: Set<string>;
  types: Set<string>;
  places: ImportPlace[];
  /** The references that may reach the file unproven: one that hands on whole a module that re-exports it, and a literal one no proof says loads a module. */
  handed: ImportPlace[];
}

const noConsumers = (): Consumers => ({ imports: new Set(), reexports: new Set(), dynamic: new Set(), types: new Set(), places: [], handed: [] });

/**
 * By file, the statements that lead to it. A static import names its file and the index follows what it binds through
 * re-exports; a runtime or type reference reaches the files it takes a declaration from (`ModuleDependency.takes`) by the
 * same rule, besides the module it names.
 */
function consumersByFile(modules: ModuleDependencies | undefined): ReadonlyMap<string, Consumers> {
  const dependencies = modules?.dependencies ?? [];
  const byFile = new Map<string, Consumers>();
  const of = (file: string): Consumers => byFile.get(file) ?? byFile.set(file, noConsumers()).get(file)!;
  const reexported = Map.groupBy(dependencies.filter(({ kind }) => kind === "reexport"), ({ file }) => file);
  const behind = (module: string): ReadonlySet<string> => {
    const files = new Set([module]);
    for (const file of files) for (const { target } of reexported.get(file) ?? []) if (target.kind === "repository") files.add(target.file);
    files.delete(module);
    return files;
  };
  for (const { file, line, kind, form, target, takes } of dependencies) {
    if (target.kind !== "repository") continue;
    const place = { file, line };
    for (const reached of new Set([target.file, ...(takes ?? [])])) {
      const held = of(reached);
      held.places.push(place);
      (kind === "reexport" ? held.reexports : form === "dynamic-import" ? held.dynamic : form === "type-query" ? held.types : held.imports).add(file);
    }
    if ((form === "dynamic-import" || form === "type-query") && takes === undefined) for (const reached of behind(target.file)) of(reached).handed.push(place);
  }
  for (const { file, line, target } of modules?.untraversed ?? []) if (target?.kind === "repository") of(target.file).handed.push({ file, line });
  return byFile;
}

/**
 * The names a Java answer may miss while the relations are unread, because a source they are read over is: a use of a
 * file hides only in a source that writes the name of a type the file declares, so each such source that is no user of it
 * is one place, at the first line that writes the name.
 */
export function unreadNamesOf(files: readonly ImportedFile[], sources: readonly SourceFile[], store: Pick<CodeGraphReader, "symbolsInFiles">): UnreadRelation[] {
  return files.flatMap(({ file, users }) => {
    const language = profileOf(file);
    if (language?.typeScope !== "package") return [];
    const names = new Set([stemOf(file), ...store.symbolsInFiles([file]).filter(({ kind }) => isOwnerKind(kind)).map(({ name }) => name)]);
    const known = new Set([file, ...users]);
    return sources.filter(({ path }) => language.reads(path) && !known.has(path)).flatMap(({ path, content }) => {
      for (const { 0: word, index } of content.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)) if (names.has(word)) return [{ path, line: content.slice(0, index).split("\n").length, reason: word }];
      return [];
    });
  });
}

/** The written names the relations place nowhere that may be one of the file's declarations; one without candidates is no declaration of the repository. */
function openNamesOf(uses: readonly UnresolvedUse[], qualified: ReadonlySet<string>): readonly UnresolvedUse[] {
  const paths = new Set([...qualified].map((name) => name.replaceAll("::", ".")));
  return uses.filter(({ candidates }) => (candidates ?? []).some((candidate) => paths.has(candidate)));
}

/** By the file a written relation reaches: the file that states it, and where. */
function relatedInto(relations: readonly Finding<Relation>[]): ReadonlyMap<string, readonly { target: string; user: string; place: ImportPlace }[]> {
  return Map.groupBy(relations.flatMap((finding) => {
    if (finding.status !== "complete" || !WRITTEN_RELATIONS.includes(finding.value.kind)) return [];
    const { from, to, at } = finding.value;
    const place = at ?? finding.evidence[0] ?? from;
    return [{ target: to.path, user: from.path, place: { file: place.path, line: place.line } }];
  }), ({ target }) => target);
}

/**
 * The edges into the file's nodes that still reach the file once `targets` judged them, and those of them only a name
 * matches (ADR-0036), by the index or by a guess it records. Imports and the file's own edges are not judged: none of them
 * makes a user.
 */
async function reaching(targets: EdgeTargets | undefined, file: string, edges: readonly GraphEdge[], sources: ReadonlyMap<GraphNodeId, GraphSymbol>, nodes: ReadonlyMap<GraphNodeId, GraphSymbol>, signal?: AbortSignal): Promise<{ edges: readonly GraphEdge[]; matched: ReadonlySet<GraphEdge> }> {
  const judged = edges.flatMap((edge) => {
    const source = sources.get(edge.source);
    const target = nodes.get(edge.target);
    return edge.kind === IMPORT || source === undefined || source.file === file || target === undefined ? [] : [{ edge, source, target }];
  });
  const verdicts = targets === undefined ? [] : await targets.verdictsOf(judged, signal);
  const away = new Set<GraphEdge>();
  const matched = new Set<GraphEdge>();
  for (const [index, { edge }] of judged.entries()) {
    const verdict = verdicts[index];
    if (verdict?.kind === "drop" || (verdict?.kind === "redirect" && verdict.to.file !== file)) away.add(edge);
    else if (verdict?.kind !== "redirect" && followedEdge(edge, verdict?.derivation).derivation === "name-match") matched.add(edge);
  }
  return { edges: edges.filter((edge) => !away.has(edge)), matched };
}
