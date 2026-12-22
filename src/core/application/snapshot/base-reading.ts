import type { ModuleDependency } from "../../domain/impact/module-dependency.ts";
import { isReadSource, profileOf } from "../../domain/languages/profiles.ts";
import type { BuildOutputEvidence, DeclaredBuildOutput, UnreadOutputReason } from "../../domain/shared/build-outputs.ts";
import type { BuildOutputInput, Cut, FactBase, SnapshotRef } from "../../domain/shared/fact.ts";
import type { ScopeRequest } from "../../domain/shared/scope.ts";
import type { CodeGraphReader, GraphNodeId, GraphSymbol, GraphUnresolvedReference } from "../../ports/code-graph.port.ts";
import type { DeclaredMemberNames, DeclaredMemberNamesReader } from "../../ports/declared-member-names.port.ts";
import type { AbsentCapability } from "../../ports/language-pack.port.ts";
import type { ImplementedDeclarations, ImportOrigins, ImportOriginsReader } from "../../ports/import-origins.port.ts";
import type { ModuleDependenciesReader } from "../../ports/module-dependencies.port.ts";
import type { RevisionSources } from "../../ports/revision-sources.port.ts";
import type { SourceReading } from "../../domain/change/source-tokens.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { SourceTokens } from "../../ports/source-tokens.port.ts";
import type { TemplatePropertyUse } from "../../ports/template-usage.port.ts";
import type { MemberPlaces, TemplateCalls, TemplateRead, TypeBindings, TypeTarget } from "../../ports/type-bindings.port.ts";
import { overloadImplementationsOf } from "../navigation/call-binder.ts";
import { createDeclarationUses, unresolvedOncePerFile, type DeclarationUses, type UnresolvedIn } from "../navigation/declaration-uses.ts";
import { createEdgeTargets, edgeKey, type EdgeTargets } from "../navigation/edge-targets.ts";
import { implementedContractsOf } from "../navigation/implemented-contracts.ts";
import { createGraphNavigation } from "../navigation/graph-navigation.ts";
import { boundToDeclared, declaredBeyondIndex } from "../navigation/declaration-completion.ts";
import { overlaid } from "../navigation/graph-overlay.ts";
import { completedHierarchy, unplacedReached, type CompletedHierarchy, type UnplacedSupertype } from "../navigation/supertype-completion.ts";
import { createDeclarationModel, type DeclarationModel } from "../navigation/declaration-model.ts";
import { callsThroughOrigins, createOriginCalls, type OriginCalls } from "../navigation/origin-calls.ts";
import { typedCallsOf } from "../navigation/proven-calls.ts";
import { syntaxOncePerFile } from "../navigation/signatures.ts";
import { createReconciledCalls, linesOncePerFile, type ContradictedRecord, type ReconciledCalls } from "../navigation/reconciled-calls.ts";
import { referenceProofsOf, unresolvedOf, type ReferenceProofs } from "../navigation/reference-origins.ts";
import { createReverseCalls, type ReverseCalls } from "../navigation/reverse-calls.ts";
import type { ComponentTemplate, RelationExtraction, RelationExtractor } from "../relations/relation-extractor.ts";
import { memberProofContextOf, retainedRelations } from "../relations/retained-relations.ts";
import { declaredScope } from "../../domain/map/entrypoint-map.ts";
import { canonicalJson } from "../../domain/shared/canonical-json.ts";
import type { ParseHold } from "../../ports/parse-holds.port.ts";
import type { LibrarySignatureSource } from "../../ports/library-signatures.port.ts";
import { readLibraries, type LibrariesRead, type LibraryReading } from "./library-reading.ts";
import type { FrameworkPlugin } from "../../ports/framework-plugin.port.ts";
import type { CommitExtraction, PreparedCommit } from "./read-snapshot.ts";

/** What the type checker contributes to one answer: its bindings by call place, the declarations it read, and its cuts. */
/** B7's answer: evidence only, which `buildOutputCuts` turns into cuts (ADR-0042 decision 10). */
export interface TypedReading {
  typed?: ReadonlyMap<string, TypeTarget>;
  /** The members and the places that name them, as the same run binds them. */
  members?: MemberPlaces;
  outputs?: readonly BuildOutputInput[];
  /** What the run states about the declared outputs; absent when none was declared. */
  buildOutputs?: BuildOutputEvidence | readonly BuildOutputEvidence[];
  /** The library signatures the declared JDKs gave, by the directory a path is in; absent when none was declared. */
  libraries?: LibraryReading;
  /** What reading the checker's inputs left out, as the revision sources answer it. */
  inputsLeftOut: readonly Cut[];
}

const NOT_TYPED: TypedReading = { inputsLeftOut: [] };
const NO_MEMBERS: MemberPlaces = { members: [], places: [] };
const CONTRADICTED_CALLS = "contradicted-calls";

/** B6 as plain data, for the snapshot cache (ADR-0143 decision 1). */
interface PlainReferenceProofs {
  external: readonly string[];
  bound: readonly (readonly [string, string])[];
  localParameters: readonly string[];
  validOccurrences: readonly string[];
  thisMemberCalls: readonly string[];
}

function plainProofs({ external, bound, localParameters, validOccurrences, thisMemberCalls }: ReferenceProofs): PlainReferenceProofs {
  return { external: [...external], bound: [...bound], localParameters: [...localParameters], validOccurrences: [...validOccurrences], thisMemberCalls: [...thisMemberCalls] };
}

function revivedProofs({ external, bound, localParameters, validOccurrences, thisMemberCalls }: PlainReferenceProofs): ReferenceProofs {
  return { external: new Set(external), bound: new Map(bound), localParameters: new Set(localParameters), validOccurrences: new Set(validOccurrences), thisMemberCalls: new Set(thisMemberCalls) };
}

/** What the type checker can answer of a component's template: its calls of the component's own methods and of what its members give, and the members it names. */
function templateCallsOf({ component, lines, renderHandlers = [], handlers, renderCalls = [], eventCalls, supplies = [], properties = [], bindings = [] }: ComponentTemplate): TemplateCalls {
  const own = [...renderHandlers, ...handlers].map(({ file, line, column, member }) => ({ file, line, column, callee: `this.${member}` }));
  const others = [...renderCalls, ...eventCalls].flatMap(({ file, line, column, callee }) => (typeof callee === "string" ? [] : [{ file, line, column, callee: callee.written }]));
  return { component, calls: [...own, ...others], reads: lines === undefined ? [] : [...properties.map((use) => templateReadOf(lines.path, use)), ...bindings.map((use) => ({ file: lines.path, ...use }))], supplies };
}

function templateReadOf(file: string, { own: _own, ...read }: TemplatePropertyUse): TemplateRead {
  return { file, ...read };
}

/** What the type checker reads beside the classes: their templates and the bindings of their host elements. */
function templatesTyped({ templates = [], hosts = [] }: RelationExtraction): TemplateCalls[] {
  return [...templates.map(templateCallsOf), ...hosts.map(({ component, properties }) => ({ component, calls: [], reads: properties.map((use) => templateReadOf(component.path, use)), supplies: [] }))];
}

/** What a declared JDK gave the origins, as its validated identity: each used one's signature digest and release, each unused one's reason (ADR-0143 decision 3). */
function jdkIdentity(jdks: LibrariesRead | undefined): object | null {
  return jdks === undefined ? null : { outputs: jdks.outputs, evidence: jdks.evidence };
}

/** A fact base that records the declared build outputs its answer read, if any. */
export function withOutputs(base: FactBase, outputs: readonly BuildOutputInput[] | undefined): FactBase {
  return outputs === undefined ? base : { ...base, inputs: { ...base.inputs, buildOutputs: outputs } };
}

export interface BaseReadingDeps {
  frameworks?: readonly FrameworkPlugin[];
  relations: RelationExtractor;
  importOrigins?: ImportOriginsReader | undefined;
  memberNames?: DeclaredMemberNamesReader | undefined;
  /** Every language's module statements, which bind a root to a declaration; without them no edge is redirected. */
  modules?: ModuleDependenciesReader | undefined;
  /** The B11 tokens stage: one reading per file, from the pack that owns its path (ADR-0043 decision 6). */
  tokens?: SourceTokens | undefined;
  typeBindings?: TypeBindings | undefined;
  /** The lockfiles and declaration files a commit's typed pass reads beside its sources; without them nothing is typed. */
  checkerInputs?: RevisionSources | undefined;
  /** The build outputs a host declared for the repository at a root, for a request that declares none itself. */
  declaredOutputs?: ((repo: string) => readonly DeclaredBuildOutput[] | undefined) | undefined;
  /** Opens the library signatures of a JDK a host declared (ADR-0063); without it a declared JDK is not read. */
  libraries?: LibrarySignatureSource | undefined;
  /** The stages each language pack declares it cannot implement, by path (ADR-0045 decision 12); none declared without it. */
  absentCapabilities?: ((path: string) => ReadonlySet<AbsentCapability>) | undefined;
}

const NO_ABSENT: ReadonlySet<AbsentCapability> = new Set();

/** The request one reading answers. */
export interface ReadingRequest {
  repo: string;
  scope?: ScopeRequest;
  signal?: AbortSignal;
  buildOutputs?: readonly DeclaredBuildOutput[];
}

/** One snapshot read with its opened index. */
export interface ReadingSource {
  tree: Pick<CommitExtraction, "export" | "sources">;
  prepared: PreparedCommit | undefined;
  /** The read's open parse hold, which owns the trees of the sources it kept; absent where nothing is held. */
  hold?: ParseHold | undefined;
  store: CodeGraphReader;
  /** The digest of the index, when the index cache keeps it by content. */
  digest?: string | undefined;
  /** The committed store generation of a live store pinned under the mirror lock (ADR-0144). */
  generation?: string | undefined;
  snapshot: SnapshotRef;
  request: ReadingRequest;
}

/** How a family narrows what the reading binds; every family binds with the same proofs (ADR-0045 decision 4). */
export interface ReadingNarrowing {
  /** The snapshot's paths the import origins read as its universe; every source's by default. */
  originPaths?: readonly string[] | undefined;
  /** Whether a declaration's file is in the read's scope, for the candidates of an unbound call; every file by default. */
  inScope?: ((path: string) => boolean) | undefined;
  /** The only files whose declarations the family reads; every source's by default. */
  declaredIn?: readonly string[] | undefined;
}

/** A call record the source of its place proves writes no call, with the target the index held. */
export interface ContradictedCall {
  record: GraphUnresolvedReference;
  target: GraphSymbol;
}

/** The call edges of `sources` the reconciliation contradicts, by the key of the edge the index holds (ADR-0041 U6). */
export type ContradictedCalls = (sources: readonly GraphSymbol[]) => Promise<ReadonlyMap<string, ContradictedCall>>;

/**
 * The assembled reading of one snapshot read (ADR-0045 decision 1): every stage a family consumes, built the first time it
 * is asked and shared by every consumer of the read.
 */
export interface BaseReading {
  /** The index of the read, its hierarchy completed where `BaseReadings.open` built the reading; every stage reads it. */
  store: CodeGraphReader;
  /** The supertypes neither the index nor the language pack placed, of the types holding `reached` or above them. */
  unplacedSupertypes(reached: readonly GraphSymbol[]): readonly UnplacedSupertype[];
  declarations: DeclarationModel;
  /** B1: what a source's syntax states, read once per file; absent without a syntax reader. */
  syntaxOf: ((path: string) => Promise<DeclaredMemberNames>) | undefined;
  /** B11: the tokens of a source, read once per read and retained per file; `unread` where no pack tokenizes it. */
  tokensOf(file: SourceFile): Promise<SourceReading>;
  /** A line of a source, split once per file. */
  lineOf(file: string, line: number): string | undefined;
  /** The unresolved references of a file, read once per file. */
  unresolvedIn: UnresolvedIn;
  /** The unresolved references of the exported sources, read once. */
  unresolved(): readonly GraphUnresolvedReference[];
  /** B2: where the names of the sources are rooted; absent without an origins reader. */
  origins(): ImportOrigins | undefined;
  /** B4: the relations of the sources, under the key every family reads them by (ADR-0026). */
  relations(): Promise<RelationExtraction>;
  /** B6: the two proofs the sources' own imports make. */
  referenceProofs(): Promise<ReferenceProofs>;
  /** B7: what the type checker binds over the declared build outputs. */
  typed(): Promise<TypedReading | "aborted">;
  /** The members of the snapshot and the places that name them, as the type checker binds them: with the declared build outputs `typed` used, by the sources alone otherwise. */
  memberPlaces(): Promise<MemberPlaces>;
  /** B8: the edge targets, the binder and the base bindings, with the type checker's bindings when given; absent without origins. */
  edgeTargets(typed?: ReadonlyMap<string, TypeTarget>): EdgeTargets | undefined;
  /** B9: each declaration's calls, the index's and the syntax's aligned; absent without syntax. */
  reconciledCalls(targets: EdgeTargets, uses: DeclarationUses): ReconciledCalls | undefined;
  /** B9's contradiction policy: the call records whose source writes no call at their place; absent without syntax or origins. */
  contradictedCalls(targets: EdgeTargets): ContradictedCalls | undefined;
  /** The uses of declarations over `unresolvedIn`. */
  declarationUses(): DeclarationUses;
  /** B10: the written calls the index does not record into reached declarations; absent without bindings or syntax. */
  reverseCalls(targets: EdgeTargets): ReverseCalls | undefined;
  /** The member calls through the relations' field and `inject()` local origins into reached declarations; absent without bindings. */
  originCalls(targets: EdgeTargets): OriginCalls | undefined;
  /** The supertype declarations of each Java method of a class with a repository supertype, asked of the origins once (RFC-0024 U4); empty without origins. */
  implementedContracts(): Promise<ReadonlyMap<GraphNodeId, ImplementedDeclarations>>;
  /** By method, the one implementation of its structural overload set (ADR-0046 decision 2), read once; empty without syntax. */
  overloadImplementations(): Promise<ReadonlyMap<GraphNodeId, GraphNodeId>>;
  /** The stages the language pack of `path` declares absent (ADR-0045 decision 12); none where no pack reads it. */
  absentCapabilitiesOf(path: string): ReadonlySet<AbsentCapability>;
}

export interface BaseReadings {
  /** The reading over the index with every declaration the sources write (ADR-0175), for a family that reads no hierarchy. */
  of(source: ReadingSource, narrowing?: ReadingNarrowing): Promise<BaseReading>;
  /** That reading with the hierarchy the language packs place for it, read once before any stage. */
  open(source: ReadingSource, narrowing?: ReadingNarrowing): Promise<BaseReading>;
  /**
   * B11 for one source, without an index: retained per file under `prepared`, so `impact` can settle hunks before it
   * decides whether the graph is needed (ADR-0043 decisions 4 and 8). Never prebuilt; asked only for a changed file.
   */
  tokensOf(file: SourceFile, prepared: PreparedCommit | undefined): Promise<SourceReading>;
}

function once<T>(produce: () => T): () => T {
  let held: { value: T } | undefined;
  return () => (held ??= { value: produce() }).value;
}

/** What names the index a stage read: its digest, or on the live tree the pinned store generation; none for an index nothing identifies. */
const indexIdentity = ({ digest, generation }: ReadingSource) => (digest !== undefined ? { index: digest } : generation !== undefined ? { generation } : undefined);

async function tokensOfSource(deps: BaseReadingDeps, file: SourceFile, prepared: PreparedCommit | undefined): Promise<SourceReading> {
  const holder = deps.tokens;
  if (holder === undefined) return { status: "unread", reason: "capability-absent" };
  const read = (): Promise<SourceReading> => holder.tokensOf(file);
  const facts = prepared?.facts;
  return facts === undefined ? read() : facts.ofInputs("tokens", { path: file.path, content: file.content, reading: "v2" }, read);
}

function contradictionKey({ record, target }: ContradictedCall): string {
  return edgeKey({ source: record.from, target: target.id, kind: record.kind, line: record.line, column: record.column, confidence: null, provenance: null, synthesizedBy: null, resolvedFrom: null });
}

export function createBaseReadings(deps: BaseReadingDeps): BaseReadings {
  /**
   * What the type checker binds at a commit over the declared build outputs: the sources with the lockfiles and
   * declaration files a second read of the same commit takes, which the index's export never holds. A live tree is not
   * typed (ADR-0037, Gate): its answer keeps the derivation it had. Neither is any declaration when one the lockfile
   * contradicts, one that would not be read, or a failing checker withholds them all; then every declaration is named
   * in a `build-output` cut, at what withheld it where that is known.
   */
  async function typedReading(source: ReadingSource, jdks: LibrariesRead | undefined, relations: () => Promise<RelationExtraction>): Promise<TypedReading | "aborted"> {
    const declared = source.request.buildOutputs ?? deps.declaredOutputs?.(source.request.repo) ?? [];
    const typed = await nodeModulesReading(source, declared.filter(({ kind }) => kind === "node-modules"), relations);
    if (typed === "aborted" || jdks === undefined) return typed;
    const { libraries, outputs, evidence } = jdks;
    const reasons = [...(typed.buildOutputs === undefined ? [] : [typed.buildOutputs].flat()), ...evidence];
    return {
      ...typed,
      ...(outputs.length === 0 && typed.outputs === undefined ? {} : { outputs: [...(typed.outputs ?? []), ...outputs] }),
      ...(reasons.length === 0 ? {} : { buildOutputs: reasons.length === 1 ? reasons[0]! : reasons }),
      libraries,
    };
  }

  /** The declared JDKs opened against the snapshot's build files; `undefined` when none was declared or no source can open one. */
  function jdksOf({ request, tree }: ReadingSource): LibrariesRead | undefined {
    const declared = request.buildOutputs ?? deps.declaredOutputs?.(request.repo) ?? [];
    return deps.libraries === undefined || !declared.some(({ kind }) => kind === "jdk") ? undefined : readLibraries(declared, tree.sources, deps.libraries);
  }

  async function nodeModulesReading({ request, snapshot, tree, prepared }: ReadingSource, outputs: readonly DeclaredBuildOutput[], relations: () => Promise<RelationExtraction>): Promise<TypedReading | "aborted"> {
    const bindings = deps.typeBindings;
    const inputs = deps.checkerInputs;
    if (bindings === undefined || inputs === undefined || outputs.length === 0) return NOT_TYPED;
    const { signal } = request;
    const unread = (reason: UnreadOutputReason, named?: ReadonlyMap<string, readonly string[]>): BuildOutputEvidence => ({ used: false, outputs, reason, ...(named === undefined ? {} : { named }) });
    if (snapshot.kind === "live") return { buildOutputs: unread("live-tree"), inputsLeftOut: [] };
    const read = await inputs.filesAt({ repo: { path: request.repo }, scope: { exclude: request.scope?.exclude ?? [] }, ...(signal === undefined ? {} : { signal }) }, snapshot.sha);
    if (!read.ok) return read.fault.kind === "aborted" ? "aborted" : { buildOutputs: unread("inputs-unreadable"), inputsLeftOut: [] };
    let answer;
    try {
      answer = await bindings.of([...tree.sources, ...read.value.files], outputs, signal, prepared?.facts, templatesTyped(await relations()));
    } catch (error) {
      if (signal?.aborted) return "aborted";
      throw error;
    }
    const inputsLeftOut = read.value.cuts;
    if (answer.status === "unused") return { buildOutputs: unread("version-mismatch", new Map(answer.outputs.map(({ at, stale }) => [at, stale.map(({ path }) => path)]))), inputsLeftOut };
    if (answer.status === "fault") return { buildOutputs: answer.fault.kind === "unreadable" ? unread("outputs-unreadable", new Map(answer.fault.outputs.map(({ at, paths }) => [at, paths]))) : unread("checker-failed"), inputsLeftOut };
    return { typed: typedCallsOf(answer.bindings), members: answer.members, outputs: answer.outputs, buildOutputs: { used: true, refused: answer.refused }, inputsLeftOut };
  }

  const syntaxOfSources = ({ tree, prepared }: ReadingSource) => (deps.memberNames === undefined ? undefined : syntaxOncePerFile(deps.memberNames, new Map(tree.sources.map((file) => [file.path, file])), prepared?.facts));
  /**
   * The index with what the sources declare beyond it, and the types among that (ADR-0175); kept under the index, and the
   * names bound to those types under every input of the origins too, as the stages that read them are (ADR-0143).
   */
  const declaredReading = async (source: ReadingSource, narrowing: ReadingNarrowing, syntaxOf: ReturnType<typeof syntaxOfSources>, origins: () => ImportOrigins | undefined, jdks: () => LibrariesRead | undefined): Promise<{ reader: CodeGraphReader; types: readonly GraphSymbol[] }> => {
    const { declaredIn } = narrowing;
    const files = source.tree.sources.map(({ path }) => path).filter(isReadSource);
    const asked = declaredIn === undefined ? files : files.filter((path) => declaredIn.includes(path));
    if (syntaxOf === undefined || asked.length === 0) return { reader: source.store, types: [] };
    const index = declaredIn === undefined ? indexIdentity(source) : undefined;
    const kept = <T>(slot: object, read: () => Promise<T>): Promise<T> => (source.prepared?.retained === undefined || index === undefined ? read() : source.prepared.retained(canonicalJson({ ...slot, ...index }), read, source.request.signal));
    const { overlay, types } = await kept({ output: "declared-beyond-index" }, () => declaredBeyondIndex(source.store, asked, async (file) => (await syntaxOf(file)).declarations));
    const declared = overlaid(source.store, overlay);
    if (types.length === 0) return { reader: declared, types };
    const bound = await kept({ output: "bound-beyond-index", originPaths: narrowing.originPaths ?? null, jdks: jdkIdentity(jdks()) }, () => boundToDeclared(declared, files, types, origins(), source.request.signal));
    return { reader: overlaid(declared, bound), types };
  };
  const originsOf = (source: ReadingSource, narrowing: ReadingNarrowing, jdks: () => LibrariesRead | undefined) => once(() => deps.importOrigins?.(source.tree.sources, narrowing.originPaths, source.prepared?.facts, source.hold, undefined, jdks()?.libraries));

  return {
    tokensOf: (file, prepared) => tokensOfSource(deps, file, prepared),
    async of(source, narrowing = {}) {
      const jdks = once(() => jdksOf(source));
      const syntaxOf = syntaxOfSources(source);
      const origins = originsOf(source, narrowing, jdks);
      const { reader } = await declaredReading(source, narrowing, syntaxOf, origins, jdks);
      return readingOf(source, narrowing, { reader, unplaced: [] }, jdks, origins, syntaxOf, false);
    },
    async open(source, narrowing = {}) {
      const jdks = once(() => jdksOf(source));
      const origins = originsOf(source, narrowing, jdks);
      const files = source.tree.sources.map(({ path }) => path).filter((path) => isReadSource(path) && !(deps.absentCapabilities?.(path) ?? NO_ABSENT).has("declaredSupertypes"));
      const syntaxOf = syntaxOfSources(source);
      const { reader, types } = await declaredReading(source, narrowing, syntaxOf, origins, jdks);
      const placeable = new Set(files);
      const hierarchy = await completedHierarchy(reader, files, origins(), source.request.signal, types.filter(({ file }) => placeable.has(file)));
      return readingOf(source, narrowing, hierarchy, jdks, origins, syntaxOf, true);
    },
  };

  function readingOf(source: ReadingSource, narrowing: ReadingNarrowing, hierarchy: CompletedHierarchy, jdks: () => LibrariesRead | undefined, origins: () => ImportOrigins | undefined, syntaxOf: ReturnType<typeof syntaxOfSources>, completed: boolean): BaseReading {
    const { tree, prepared, request } = source;
    const kept = prepared?.retained;
    /**
     * A stage that reads the index, kept under the index's digest, or on the live tree the pinned store generation
     * (ADR-0150), and every other input of the origins it asks: whether the hierarchy was completed first, the
     * narrowing's origin paths and the validated JDK identities (ADR-0143 decision 3).
     */
    const index = indexIdentity(source);
    const keptOverIndex = <T, P>(output: string, produce: () => Promise<T>, plain: (value: T) => P, revive: (value: P) => T): Promise<T> => {
      if (kept === undefined || index === undefined) return produce();
      const slot = canonicalJson({ output, ...index, completed, originPaths: narrowing.originPaths ?? null, jdks: jdkIdentity(jdks()) });
      return kept(slot, async () => plain(await produce()), request.signal).then(revive);
    };
    const store = hierarchy.reader;
    const facts = prepared?.facts;
    const sources = new Map(tree.sources.map((file) => [file.path, file]));
    const lineOf = linesOncePerFile(sources);
    const memberStages = (deps.frameworks ?? []).flatMap((plugin) => plugin.members === undefined ? [] : [{ languages: plugin.languages, stage: plugin.members(tree.sources) }]);
    const declarations = createDeclarationModel({ store, declarationsIn: async (file) => (await syntaxOf?.(file))?.declarations ?? [], bindingsIn: async (path) => {
      const file = sources.get(path);
      const language = profileOf(path)?.language;
      return file === undefined || language === undefined ? [] : (await Promise.all(memberStages.filter(({ languages }) => languages.includes(language)).map(({ stage }) => stage.bindings(file)))).flat();
    }, sources: tree.sources, facts });
    const tokens = new Map<string, Promise<SourceReading>>();
    const tokensOf = (file: SourceFile): Promise<SourceReading> => {
      let read = tokens.get(file.path);
      if (read === undefined) {
        read = tokensOfSource(deps, file, prepared);
        tokens.set(file.path, read);
      }
      return read;
    };
    const unresolvedIn = unresolvedOncePerFile(store);
    const navigation = once(() => createGraphNavigation(store, () => false));
    const implementedContracts = once(() => keptOverIndex("implemented-contracts", () => implementedContractsOf(store, tree.sources.map(({ path }) => path), navigation(), origins()), (contracts) => [...contracts], (entries) => new Map(entries)));
    const overloadImplementations = once(async (): Promise<ReadonlyMap<GraphNodeId, GraphNodeId>> => (syntaxOf === undefined ? new Map() : overloadImplementationsOf(store, tree.sources.map(({ path }) => path), navigation(), async (file) => (await syntaxOf(file)).callables)));
    const unresolved = once(() => unresolvedOf(store, tree));
    const relations = once(() => retainedRelations(deps.relations, prepared, tree, request, source.hold, facts));
    const typed = once(() => typedReading(source, jdks(), relations));
    const declarationUses = once(() => createDeclarationUses(store, navigation(), unresolvedIn));
    const retained = facts === undefined || source.digest === undefined ? undefined : { facts, index: source.digest };
    /** Kept between requests under the index it read and the relations its origins come from. */
    const throughOrigins = once(async () => {
      const origins = await relations();
      const produce = async () => callsThroughOrigins(store, origins);
      if (prepared?.retained === undefined || source.digest === undefined) return produce();
      const memberProofs = memberProofContextOf(deps.relations, tree, declaredScope(request.scope));
      return prepared.retained(canonicalJson({ output: "origin-calls", index: source.digest, memberProofs }), produce, request.signal);
    });
    const modules = deps.modules;
    /**
     * B8's module statements of one file, read over every source of the snapshot and kept per file under the snapshot's
     * entry, whose listing is everything they read (ADR-0147).
     */
    const moduleStatements = modules === undefined ? undefined : {
      statementsIn(file: string): Promise<readonly ModuleDependency[]> {
        const produce = async () => (await modules.extract(tree.sources, { files: [file] })).dependencies.filter((dependency) => dependency.file === file);
        return kept === undefined ? produce() : kept(canonicalJson({ output: "module-statements", file }), produce, request.signal);
      },
    };
    let reconciled: { targets: EdgeTargets; calls: ReconciledCalls } | undefined;
    const reconciledCalls = (targets: EdgeTargets, uses: DeclarationUses): ReconciledCalls | undefined => {
      if (syntaxOf === undefined) return undefined;
      if (reconciled?.targets !== targets) reconciled = { targets, calls: createReconciledCalls({ store, uses, declarations, syntaxOf, lineOf, importedDeclarations: targets.importedDeclarations }) };
      return reconciled.calls;
    };

    return {
      store,
      unplacedSupertypes: (reached) => unplacedReached(hierarchy, reached),
      declarations,
      syntaxOf,
      tokensOf,
      lineOf,
      unresolvedIn,
      unresolved,
      origins,
      relations,
      referenceProofs: once(() => keptOverIndex("reference-proofs", () => referenceProofsOf(origins(), store, tree, request.signal, unresolved()), plainProofs, revivedProofs)),
      typed,
      memberPlaces: once(async () => {
        const read = await typed();
        if (read !== "aborted" && read.members !== undefined) return read.members;
        return deps.typeBindings?.membersOf(tree.sources, templatesTyped(await relations()), request.signal, prepared?.facts) ?? NO_MEMBERS;
      }),
      edgeTargets(typed) {
        const read = origins();
        if (read === undefined) return undefined;
        return createEdgeTargets({ origins: read, store, declarations, modules: moduleStatements, syntaxOf, proofs: relations, typed, inScope: narrowing.inScope });
      },
      reconciledCalls,
      contradictedCalls(targets) {
        const calls = reconciledCalls(targets, declarationUses());
        if (calls === undefined) return undefined;
        const contents = new Map<string, string>();
        const recordsIn = (file: string): Promise<readonly ContradictedRecord[]> => {
          const written = sources.get(file);
          if (retained === undefined || written === undefined) return calls.contradictedIn(file);
          let content = contents.get(file);
          if (content === undefined) {
            content = retained.facts.fingerprint({ content: written.content });
            contents.set(file, content);
          }
          return retained.facts.ofInputs(CONTRADICTED_CALLS, { index: retained.index, path: file, content }, () => calls.contradictedIn(file));
        };
        return async (bodies) => {
          const found = new Map<string, ContradictedCall>();
          for (const file of new Set(bodies.map((body) => body.file))) {
            for (const { record, target } of await recordsIn(file)) {
              if (target !== undefined) found.set(contradictionKey({ record, target }), { record, target });
            }
          }
          return found;
        };
      },
      declarationUses,
      originCalls: (targets) => (targets.bindings === undefined ? undefined : createOriginCalls(targets.bindings, throughOrigins)),
      implementedContracts,
      overloadImplementations,
      absentCapabilitiesOf: (path) => deps.absentCapabilities?.(path) ?? NO_ABSENT,
      reverseCalls(targets) {
        const reconciled = reconciledCalls(targets, declarationUses());
        const read = origins();
        if (targets.bindings === undefined || reconciled === undefined || syntaxOf === undefined || read === undefined) return undefined;
        const readable = tree.sources.filter((file) => isReadSource(file.path));
        return createReverseCalls({ store, navigation: navigation(), reconciled, bindings: targets.bindings, origins: read, importedDeclarations: targets.importedDeclarations, sources: readable, ...(retained === undefined ? {} : { retained }) });
      },
    };
  }
}
