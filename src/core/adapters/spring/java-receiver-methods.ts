import type { Node } from "web-tree-sitter";
import { isUncoveredJvmSource } from "../../domain/languages/path-class.ts";
import { normalizedSpelling } from "../../domain/shared/call-place.ts";
import { compareText } from "../../domain/shared/code-node.ts";
import type { ReceiverBinding } from "../../ports/declared-member-names.port.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { ParseHold } from "../../ports/parse-holds.port.ts";
import type { DerivedFacts } from "../../ports/derived-facts.port.ts";
import type { LibraryReading, LibraryType } from "../../ports/library-signatures.port.ts";
import type { AcceptedCounts, ArgumentCount, ConstructedClassSite, DeclaredSupertype, DeclaredSupertypes, ImplementedDeclarations, ImplementingSite, ImplicitChain, ImportOrigins, MethodPlace, ReceiverCallSite, ReceiverHolder, ReceiverHolderSite, ReceiverMethod, UnprovenCause } from "../../ports/import-origins.port.ts";
import { enclosingBody, fieldsOf, localBinding, thisField } from "../tree-sitter/java-function-value-calls.ts";
import type { JavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { declarationsProject, enclosingType, heldJavaProject, thisHolder, thisType, unreadSources, withJavaSources, type UnparsedSource } from "./java-project.ts";
import { javaReceiverBindings } from "../tree-sitter/java-receiver-bindings.ts";
import { CALL_REWRITING_ANNOTATIONS, isAnonymous, namesDynamicImplementation, resolve, supertypesOf, TYPE_NAMES } from "./java-declared-types.ts";
import { createExpressionTyping, libraryClosure, type JavaExpressionType, type TypeArgument } from "./java-expression-types.ts";
import { inheritedMembers } from "./java-inherited-members.ts";
import { functionalMember } from "./java-library-members.ts";
import { selectOverload, type OverloadReceiver } from "./java-overloads.ts";
import { builderMember, generatedMember, mayGenerateConstructors, mayGenerateObjectMethod, type GeneratedMember } from "./java-generated-members.ts";
import { REPOSITORY_FRAGMENTS, REPOSITORY_MEMBER_NAMES, REPOSITORY_OPERATIONS, REPOSITORY_TYPES } from "./data-vocabulary.ts";
import { createJavaProject, isTypeDeclaration, packageOf, isObjectMethod, MEMBERLESS_PLATFORM_INTERFACES, OBJECT_METHODS, namedChildren, scopeOf, supertypeClauses, typeNodeName, writtenSimpleName, type JavaFile, type JavaProject, type MethodDecl, type ProjectBuild, type Scope, type TypeDecl } from "./java-symbols.ts";
import { everyReleaseDeclares, everyReleaseFinal, PLATFORM_TYPE_NAMES } from "./java-platform-type-names.ts";
import { indexWrites, projectWrites, type FilesWriting } from "./java-written-names.ts";
import type { DeclarationState } from "./java-declarations.ts";
import { questions } from "./java-declaration-questions.ts";
import { heldProjectOnce, keptByFile, keptReads, type KeptReads, type ReadOver } from "./java-kept-reads.ts";

const SLOT = "java-receiver-methods";
/**
 * The readings of `javaReceiverBindings` the Java readers ask, each kept in its own slot: `declared-fields` admits every
 * declared field for nominal repository-member selection; `unproven` keeps the annotation candidates a data effect marks
 * unproven.
 */
const BINDING_READINGS = {
  "declared-fields": { slot: "java-receiver-bindings", options: { declaredFields: true } },
  unproven: { slot: "java-unproven-receiver-bindings", options: { includeUnproven: true } },
} as const;
const UNKNOWN: ReceiverMethod = { kind: "unknown" };
const UNPROVEN: ReceiverMethod = { kind: "unproven" };
const GENERATED: ReceiverMethod = { kind: "generated" };
/** A class literal is of the platform's class type (JLS 15.8.2). */
const CLASS_LITERAL: ReceiverMethod = { kind: "outside", type: "java.lang.Class", module: "java.lang" };
/** Receivers that are names, whose binding the name bindings own: a simple or qualified name, or `this`. */
const NAMES: ReadonlySet<string> = new Set(["identifier", "field_access", "this"]);
const UNKNOWN_CHAIN: ImplicitChain = { kind: "unknown" };
const UNKNOWN_HOLDER: ReceiverHolder = { kind: "unknown" };
const NO_CHAIN: ImplicitChain = { kind: "none" };
const PROXIED: GeneratedMember = { kind: "proxied" };
const LOMBOK_CONFIG = /(^|\/)lombok\.config$/;
/** Whether the members a record or a Lombok annotation adds keep the names the annotation gives them: no `lombok.config` may rename them. */
export const generatesSettledMembers = (paths: readonly string[]): boolean => !paths.some((path) => LOMBOK_CONFIG.test(path));
const UNKNOWN_DECLARATIONS: ImplementedDeclarations = { kind: "unknown" };
const UNKNOWN_SUPERTYPES: DeclaredSupertypes = { kind: "unknown" };
const UNKNOWN_COUNT = { kind: "unknown" } as const satisfies ArgumentCount & AcceptedCounts;
export { OBJECT_METHODS } from "./java-symbols.ts";
/** The members of a class body that hold only code its construction runs, and comments. */
const INITIALIZER_MEMBERS: ReadonlySet<string> = new Set(["field_declaration", "block", "line_comment", "block_comment"]);
/** Nodes the grammar places among a call's arguments that are no argument. */
const NOT_ARGUMENTS: ReadonlySet<string> = new Set(["line_comment", "block_comment"]);
const ROOT_CLASS = "java.lang.Object";
/** The methods an enum has without a source declaring them (JLS 8.9.3, `java.lang.Enum`), beside those of `Object`. */
const ENUM_METHODS: ReadonlySet<string> = new Set(["compareTo", "describeConstable", "getDeclaringClass", "name", "ordinal", "valueOf", "values"]);
const PUBLIC_OBJECT_SIGNATURES: ReadonlySet<string> = new Set(["equals(java.lang.Object):boolean", "hashCode():int", "toString():java.lang.String"]);

/** One Java source with the calls sites ask about. */
interface ReadFile {
  file: JavaFile;
  /** Method invocations by the place they start and the member they call: one place may start several (`a.f().f()`). */
  invocations: ReadonlyMap<string, readonly Node[]>;
}

/** Java receiver selection asks the expression-typing owner; declaration selection and runtime dispatch remain separate obligations. */
export function createJavaReceiverMethods(parser: () => Promise<JavaParser>, sources: readonly SourceFile[], paths: readonly string[], facts?: DerivedFacts, hold?: ParseHold, build: ProjectBuild = {}, reads?: KeptReads, libraries?: LibraryReading): ImportOrigins["receiverMethods"] {
  const unreadJvmPaths = paths.filter(isUncoveredJvmSource).toSorted();
  const unreadJvm = unreadJvmPaths.length > 0;
  const keeping = reads ?? (facts === undefined || hold === undefined ? undefined : keptReads(facts, hold, parser, sources, { generatesInterfaces: build.generatesInterfaces === true, unreadJvm }));
  const generated = generatesSettledMembers(paths);
  const signatures = signaturesUsed(sources, libraries);
  const signatureKey = facts?.fingerprint(signatures);
  let layout: string | undefined;
  const resolved = async (sites: readonly ReceiverCallSite[], signal?: AbortSignal): Promise<readonly ReceiverMethod[]> => {
    const results: ReceiverMethod[] = sites.map(() => UNKNOWN);
    const analyze = (files: readonly JavaFile[], unparsed: readonly UnparsedSource[], project: JavaProject): readonly ReceiverMethod[] => {
      const causes = bindingReach(files, project, unparsed, paths);
      const byPath = new Map(files.map((file) => [file.path, file]));
      const readFiles = new Map<string, ReadFile>();
      const readFile = (path: string): ReadFile | undefined => {
        const file = byPath.get(path);
        if (file === undefined) return undefined;
        let known = readFiles.get(path);
        if (known === undefined) {
          known = readFileOf(file);
          readFiles.set(path, known);
        }
        return known;
      };
      const resolver = createResolver(project, generated, undefined, libraries);
      for (const [index, site] of sites.entries()) {
        if (signal?.aborted) break;
        const source = readFile(site.file);
        if (source === undefined) continue;
        results[index] = receiverMethodAt(invocationsAt(source.invocations, placeOfSite(site)), source.file, resolver, causes) ?? UNKNOWN;
      }
      return results;
    };
    const read = await parser();
    const held = hold === undefined ? undefined : await heldJavaProject(hold, () => Promise.resolve(read), sources, [], build);
    if (held !== undefined) return analyze(held.files.map(({ file }) => file), held.unparsed, held.project);
    return withJavaSources(read, (parse) => {
      const { files, unparsed } = parse(sources);
      return analyze(files, unparsed, createJavaProject(files, build));
    });
  };
  /** The receiver methods of each file of sites, kept by the questions its derivation asked of the declaration index (ADR-0119). */
  const keptByReads = async (sites: readonly ReceiverCallSite[], signal: AbortSignal | undefined, reading: KeptReads): Promise<readonly ReceiverMethod[]> => {
    const { facts: kept, hold: held } = reading;
    const index = await reading.index();
    const results: ReceiverMethod[] = sites.map(() => UNKNOWN);
    const projectOf = heldProjectOnce(held, parser, sources, build);
    const byFile = Map.groupBy(sites.entries(), ([, site]) => site.file);
    for (const [path, entries] of byFile) {
      if (signal?.aborted) throw new DeadlineCut(results);
      const content = index.answer(questions.file(path));
      if (content === "") continue;
      const places = sortedPlaces(entries.map(([, site]) => placeOfSite(site)));
      const subject = { path, content, sites: places, generatesInterfaces: build.generatesInterfaces === true, generated, unreadJvmPaths, signatures: signatureKey };
      const placeIndex = new Map(places.map((place, at) => [place.join(":"), at]));
      const readings = await kept.ofReads(SITES_SLOT, subject, index, async (record) => {
        const { project, files } = await projectOf();
        const asked = (question: string): string => {
          const answer = index.answer(question);
          record(question, answer);
          return answer;
        };
        return project.reading((question) => void asked(question), () => {
          const unread = index.unread();
          asked(questions.unread());
          for (const { path: unreadPath } of unread) asked(questions.file(unreadPath));
          const marked = [...JSON.parse(asked(questions.marked("call-rewriting"))) as string[], ...JSON.parse(asked(questions.marked("dynamic-implementation"))) as string[]];
          const markedFiles = [...new Set(marked)].flatMap((at) => { asked(questions.file(at)); return files.get(at) ?? []; });
          const unparsed = unread.flatMap(({ path: unreadPath, state }) => state.state === "unparsed" || state.state === "declarations-only" ? [{ path: unreadPath, line: state.line }] : []);
          const causes = bindingReach(markedFiles, project, unparsed, paths);
          const file = files.get(path);
          if (file === undefined) return places.map(() => UNKNOWN);
          const source = readFileOf(file);
          const resolver = createResolver(project, generated, indexWrites(project, asked, (at) => files.get(at)), libraries);
          return places.map((place) => {
            if (signal?.aborted) throw new DeadlineCut(results);
            return receiverMethodAt(invocationsAt(source.invocations, place), file, resolver, causes) ?? UNKNOWN;
          });
        });
      }, "request");
      for (const [index, site] of entries) results[index] = readings[placeIndex.get(placeOfSite(site).join(":"))!]!;
    }
    return results;
  };
  return async (sites, signal) => {
    if (sites.length === 0) return [];
    if (facts === undefined) return resolved(sites, signal);
    layout ??= facts.fingerprint({ java: sources.map(({ path, content }) => [path, content]), paths, generatesInterfaces: build.generatesInterfaces === true, libraries: signatures });
    try {
      return await facts.ofInputs(SLOT, { layout, sites }, async () => {
        const results = keeping === undefined ? await resolved(sites, signal) : await keptByReads(sites, signal, keeping);
        if (signal?.aborted) throw new DeadlineCut(results);
        return results;
      }, "request");
    } catch (error) {
      if (error instanceof DeadlineCut) return error.results;
      throw error;
    }
  };
}

const SITES_SLOT = "java-receiver-sites";
const DECLARED_SUPERTYPES_SLOT = "java-declared-supertypes";
const IMPLEMENTED_DECLARATIONS_SLOT = "java-implemented-declarations";
const IMPLICIT_CHAINS_SLOT = "java-implicit-chains";
const ARGUMENT_COUNTS_SLOT = "java-argument-counts";
const ACCEPTED_COUNTS_SLOT = "java-accepted-counts";
const RECEIVER_HOLDERS_SLOT = "java-receiver-holders";

function readFileOf(file: JavaFile): ReadFile {
  return { file, invocations: invocationsOf(file.root) };
}

/** A call of a file by the place it starts, its member and its normalized callee, empty where the site states none. */
type SitePlace = readonly [line: number, column: number, member: string, callee: string];

function placeOfSite({ line, column, member, callee }: ReceiverCallSite): SitePlace {
  return [line, column, member, callee === undefined ? "" : normalizedSpelling(callee)];
}

/** The distinct places of the sites of one file, in order. */
function sortedPlaces(places: readonly SitePlace[]): SitePlace[] {
  const distinct = new Map(places.map((place) => [place.join(":"), place]));
  return [...distinct.values()].sort(([lineA, columnA, memberA, calleeA], [lineB, columnB, memberB, calleeB]) => lineA - lineB || columnA - columnB || compareText(memberA, memberB) || compareText(calleeA, calleeB));
}

/** The calls of the member that start at a place: the one the place spells where several do, and all of them where it spells none of them. */
function invocationsAt(invocations: ReadonlyMap<string, readonly Node[]>, [line, column, member, callee]: SitePlace): readonly Node[] {
  const starting = invocations.get(callKey(line, column, member)) ?? [];
  const spelled = starting.length < 2 || callee === "" ? [] : starting.filter((invocation) => normalizedSpelling(calleeText(invocation)) === callee);
  return spelled.length === 1 ? spelled : starting;
}

function calleeText(invocation: Node): string {
  const passed = invocation.childForFieldName("arguments");
  return passed === null ? invocation.text : invocation.text.slice(0, passed.startIndex - invocation.startIndex);
}

type Resolver = ReturnType<typeof createResolver>;

/** What the invocations that start at a place read: their one reading, or unproven where they differ; none where no invocation starts there. */
function receiverMethodAt(invocations: readonly Node[], file: JavaFile, resolver: Resolver, causes: readonly UnprovenCause[]): ReceiverMethod | undefined {
  const proves = causes.length === 0;
  const readings = invocations.map((invocation) => receiverMethodOf(invocation, file, resolver, proves));
  const [first] = readings;
  if (first === undefined) return undefined;
  const reading = readings.every((each) => sameReading(each, first)) ? first : UNPROVEN;
  return !proves && reading.kind === "unproven" ? { kind: "unproven", repositoryWide: true, causes } : reading;
}

/** Everything that leaves the strict binding unproven over a read, each cause once, by place. */
function bindingReach(files: readonly JavaFile[], project: JavaProject, unparsed: readonly UnparsedSource[], paths: readonly string[]): readonly UnprovenCause[] {
  const causes = [...unreadSources(project, unparsed, paths), ...files.flatMap((file) => [...unprovenIn(file, project)])];
  return [...new Map(causes.map((cause) => [JSON.stringify([cause.path, cause.line, cause.kind]), cause])).values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
}

/** What a source writes that leaves every binding unproven: a JDK API that implements an interface at run time, whose value may stand for any declared type, and an annotation that rewrites calls. */
function* unprovenIn(file: JavaFile, project: JavaProject): Generator<UnprovenCause> {
  const causeAt = (kind: "dynamic-implementation" | "call-rewriting", node: Node): UnprovenCause => ({ kind, path: file.path, line: node.startPosition.row + 1 });
  const pending = [file.root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (namesDynamicImplementation(node, file, project)) yield causeAt("dynamic-implementation", node);
    if ((node.type === "marker_annotation" || node.type === "annotation") && CALL_REWRITING_ANNOTATIONS.has(node.childForFieldName("name")?.text.split(".").at(-1) ?? "")) yield causeAt("call-rewriting", node);
    for (const child of node.namedChildren) if (child !== null) pending.push(child);
  }
}

/** Whether a source writes nothing that leaves every binding unproven. */
function provesAlone(file: JavaFile, project: JavaProject): boolean {
  return unprovenIn(file, project).next().done === true;
}

function receiverMethodOf(invocation: Node, file: JavaFile, resolver: Resolver, proves: boolean): ReceiverMethod {
  if (invocation.type === "object_creation_expression") return (proves ? resolver.creationOf(invocation, file) : undefined) ?? UNKNOWN;
  const supplied = proves && invocation.type === "method_reference" ? resolver.suppliedReference(invocation, file) : undefined;
  if (supplied !== undefined) return supplied;
  if (invocation.type === "method_reference") {
    const outside = proves ? resolver.outsideReferenceOf(invocation, file) : undefined;
    if (outside !== undefined) return outside;
    const named = proves ? resolver.referenceOf(invocation, file) : undefined;
    return named === undefined ? UNPROVEN : "method" in named ? placedAt(named.method) : "generated" in named ? GENERATED : { kind: "unproven", candidates: named.candidates.map(placeOf).sort(byPlace) };
  }
  if (invocation.type === "explicit_constructor_invocation") {
    const chained = resolver.constructorOf(invocation, file);
    if (chained === undefined) return (proves ? resolver.outsideConstructorOf(invocation, file) : undefined) ?? UNKNOWN;
    return chained === "unproven" || !proves ? UNPROVEN : placedAt(chained);
  }
  if (invocation.childForFieldName("object")?.type === "super") return proves ? resolver.superMethodOf(invocation, file) : UNPROVEN;
  const named = proves ? resolver.methodOf(invocation, file) : undefined;
  if (named !== undefined && "method" in named) return { ...placedAt(named.method), ...(named.bound ? { bound: true as const } : {}), ...(named.exact === true ? { exact: true as const } : {}) };
  if (named !== undefined && "generated" in named) return GENERATED;
  if (named !== undefined) return { kind: "unproven", candidates: named.candidates, ...(named.open === true ? { open: true as const } : {}) };
  const outside = proves ? resolver.outsideReceiverOf(invocation, file) : undefined;
  if (outside !== undefined) return { kind: "outside", ...outside };
  if (resolver.hasDeclaredReceiver(invocation, file) || resolver.holdsValue(invocation, file)) return UNPROVEN;
  const object = invocation.childForFieldName("object");
  if (object === null || NAMES.has(object.type)) return UNKNOWN;
  return object.type === "class_literal" && proves ? CLASS_LITERAL : UNPROVEN;
}

/**
 * `ImportOrigins.implementedDeclarations` for Java sources: a method implements or overrides the methods of the supertypes
 * in the repository that declare the same parameter types as members of its class (JLS 8.4.8.1, `inheritedMembers`), read
 * from the declared hierarchy. A constructor, a private and a static method override none, whatever stands above their
 * class (JLS 8.8, 8.4.8.2). A signature the sources do not settle against a method of the name above answers `unknown`,
 * so the by-name bridge keeps its reach: a type variable no clause states an argument for, an unread parameter type, a
 * source the reader does not place, and any supertype the sources do not declare exactly once (a
 * platform type aside), since such a supertype may declare the contract. `declarations`, possibly empty, is therefore
 * established only from a hierarchy the reader read in full.
 */
export function createJavaImplementedDeclarations(parser: () => Promise<JavaParser>, sources: readonly SourceFile[], paths: readonly string[], hold?: ParseHold, build: ProjectBuild = {}, reads?: KeptReads): ImportOrigins["implementedDeclarations"] {
  const unreadJvm = paths.some(isUncoveredJvmSource);
  const analyze = (sites: readonly ImplementingSite[], files: readonly JavaFile[], unparsed: readonly UnparsedSource[], project: JavaProject): readonly ImplementedDeclarations[] => {
    if (!provesBinding(files, project, unparsed, unreadJvm)) return sites.map(() => UNKNOWN_DECLARATIONS);
    const [methods, constructors] = [methodsByPlace(project), methodsByPlace(project, "constructors")];
    const at = ({ file, start, name }: ImplementingSite): string => `${file}:${start}:${name}`;
    return implementedAt(sites, (site) => [...(methods.get(at(site)) ?? []), ...(constructors.get(at(site)) ?? [])], project);
  };
  return async (sites) => {
    if (sites.length === 0) return [];
    if (reads !== undefined)
      return keptByFile(reads, { slot: IMPLEMENTED_DECLARATIONS_SLOT, parser, sources, build, over: "sources" }, sites, ({ start, name }) => `${start}:${name}`, UNKNOWN_DECLARATIONS, ({ project, files, asked }, places) => {
        const file = files.get(places[0]!.file);
        if (file === undefined || !provesFromIndex(project, asked, (at) => files.get(at))) return places.map(() => UNKNOWN_DECLARATIONS);
        const methods = project.typesOf(file).flatMap((type) => [...type.methods, ...type.constructors]);
        return implementedAt(places, (site) => methods.filter((method) => placeOf(method).start === site.start && method.name === site.name), project);
      });
    const read = await parser();
    const held = hold === undefined ? undefined : await heldJavaProject(hold, () => Promise.resolve(read), sources, [], build);
    if (held !== undefined) return analyze(sites, held.files.map(({ file }) => file), held.unparsed, held.project);
    return withJavaSources(read, (parse) => {
      const { files, unparsed } = parse(sources);
      return analyze(sites, files, unparsed, createJavaProject(files, build));
    });
  };
}

/** What each site's method implements or overrides in the supertypes of its owner, the method being the one `named` offers at the site. */
function implementedAt(sites: readonly ImplementingSite[], named: (site: ImplementingSite) => readonly MethodDecl[], project: JavaProject): readonly ImplementedDeclarations[] {
  const hierarchies = new Map<TypeDecl, ReturnType<JavaProject["hierarchy"]>>();
  const members = inheritedMembers(project);
  const hierarchyOf = (type: TypeDecl) => {
    if (!hierarchies.has(type)) hierarchies.set(type, project.hierarchy(type));
    return hierarchies.get(type)!;
  };
  return sites.map((site) => {
    const offered = named(site);
    const method = offered.length === 1 ? offered[0] : undefined;
    if (method === undefined) return UNKNOWN_DECLARATIONS;
    if (method.owner.constructors.includes(method) || method.modifiers.some((modifier) => modifier === "private" || modifier === "static")) return { kind: "declarations", declarations: [] };
    const { types, gaps } = hierarchyOf(method.owner);
    if (gaps.length > 0) return UNKNOWN_DECLARATIONS;
    const found: MethodPlace[] = [];
    for (const type of types) {
      if (type === method.owner) continue;
      for (const candidate of type.methods) {
        if (candidate.name !== method.name) continue;
        const overrides = members.overrides(method.owner, method, candidate);
        if (overrides === "undecided") return UNKNOWN_DECLARATIONS;
        if (overrides === "yes") found.push(placeOf(candidate));
      }
    }
    return { kind: "declarations", declarations: found.toSorted(byPlace) };
  });
}

/**
 * `ImportOrigins.implicitChains` for Java sources: the implicit `super()` of a class's construction (JLS 8.8.7) passes no
 * arguments, so it names the superclass's constructor of no arguments, or the default constructor the language supplies a
 * superclass that writes none (JLS 8.8.9). A record or an enum chains to the platform, and so does a class whose
 * superclass the sources do not declare. `unknown` when the strict reading proves no binding, the class is not placed, the
 * strict lexical and import rules do not settle its superclass, or that superclass holds an annotation by which a processor may add constructors, declares a
 * varargs constructor, or writes constructors and none of no arguments.
 */
export function createJavaImplicitChains(parser: () => Promise<JavaParser>, sources: readonly SourceFile[], paths: readonly string[], hold?: ParseHold, build: ProjectBuild = {}, reads?: KeptReads): NonNullable<ImportOrigins["implicitChains"]> {
  return perPlacedType(parser, sources, paths, hold, build, UNKNOWN_CHAIN, implicitChainOf, "sources", undefined, reads === undefined ? undefined : { reads, slot: IMPLICIT_CHAINS_SLOT });
}

/**
 * `ImportOrigins.declaredSupertypes` for Java sources: each entry of a type's clauses bound by the project's one resolver
 * in its strict reading, from the scope around the type, since a clause is outside the type's body (JLS 6.3, 8.1.4). A
 * name the strict reading leaves unsettled, ambiguous or bound to a local type is `unknown`; a platform type, or a name an
 * import or a package qualifier proves outside the repository, is `outside`. A written name binds at compile time, so
 * only a declaration the reader does not read leaves it unproven: a dynamic implementation or a call-rewriting
 * annotation changes what runs, never which type a name denotes, and a body that does not parse declares only types
 * local to it, which no clause outside it can name. The class body of an enum constant extends its enum (JLS 8.9.1),
 * which its own file settles.
 */
export function createJavaDeclaredSupertypes(parser: () => Promise<JavaParser>, sources: readonly SourceFile[], paths: readonly string[], hold?: ParseHold, build: ProjectBuild = {}, reads?: KeptReads): NonNullable<ImportOrigins["declaredSupertypes"]> {
  return perPlacedType(parser, sources, paths, hold, build, UNKNOWN_SUPERTYPES, declaredSupertypesOf, "declarations", enumConstantSupertypes, reads === undefined ? undefined : { reads, slot: DECLARED_SUPERTYPES_SLOT });
}

/**
 * `ImportOrigins.argumentCounts` and `acceptedCounts` for Java sources (ADR-0084): the arguments the one method invocation
 * of the member at a call site writes, and the counts the one method of the name at a declaration site accepts (JLS
 * 15.12.2.1: its parameter count, or that count less one and upward when its last parameter has variable arity). Both are
 * `unknown` where the strict binding proves nothing (`provesBinding`: a call-rewriting annotation may make a call write a
 * different argument list than it runs, an unread source may hold the call or the declaration). A declared source
 * generator adds declarations, never changes a parameter list the sources state nor an argument list a call writes.
 */
export function createJavaArgumentCounts(parser: () => Promise<JavaParser>, sources: readonly SourceFile[], paths: readonly string[], hold?: ParseHold, build: ProjectBuild = {}, reads?: KeptReads): Required<Pick<ImportOrigins, "argumentCounts" | "acceptedCounts">> {
  const unreadJvm = paths.some(isUncoveredJvmSource);
  /** Per project, its invocations by file and its methods by place, read once for every site asked of it; `unknown` where the reading proves nothing. */
  const readings = new WeakMap<JavaProject, { files: ReadonlyMap<string, JavaFile>; invocations: Map<string, ReadonlyMap<string, readonly Node[]>>; methods: ReadonlyMap<string, readonly MethodDecl[]>; constructors: ReadonlyMap<string, readonly MethodDecl[]> } | "unknown">();
  const readingOf = (files: readonly JavaFile[], unparsed: readonly UnparsedSource[], project: JavaProject) => {
    let reading = readings.get(project);
    if (reading === undefined) {
      reading = provesBinding(files, project, unparsed, unreadJvm) ? { files: new Map(files.map((file) => [file.path, file])), invocations: new Map(), methods: methodsByPlace(project), constructors: methodsByPlace(project, "constructors") } : "unknown";
      readings.set(project, reading);
    }
    return reading;
  };
  const read = async <S, A>(sites: readonly S[], answer: (site: S, reading: Exclude<ReturnType<typeof readingOf>, "unknown">) => A): Promise<readonly A[]> => {
    if (sites.length === 0) return [];
    const analyze = (files: readonly JavaFile[], unparsed: readonly UnparsedSource[], project: JavaProject): readonly A[] => {
      const reading = readingOf(files, unparsed, project);
      return sites.map((site) => (reading === "unknown" ? (UNKNOWN_COUNT as A) : answer(site, reading)));
    };
    const parsed = await parser();
    const held = hold === undefined ? undefined : await heldJavaProject(hold, () => Promise.resolve(parsed), sources, [], build);
    if (held !== undefined) return analyze(held.files.map(({ file }) => file), held.unparsed, held.project);
    return withJavaSources(parsed, (parse) => {
      const { files, unparsed } = parse(sources);
      return analyze(files, unparsed, createJavaProject(files, build));
    });
  };
  /** One answer per site, derived per file of sites and kept by the questions it asked of the declaration index (ADR-0120); `unknown` where the reading proves no binding. */
  const keptRead = <S extends { file: string }, A>(slot: string, sites: readonly S[], placeOf: (site: S) => string, answer: (site: S, file: JavaFile, project: JavaProject) => A): Promise<readonly A[]> =>
    keptByFile(reads!, { slot, parser, sources, build, over: "sources" }, sites, placeOf, UNKNOWN_COUNT as A, ({ project, files, asked }, places) => {
      const file = files.get(places[0]!.file);
      return file === undefined || !provesFromIndex(project, asked, (at) => files.get(at)) ? places.map(() => UNKNOWN_COUNT as A) : places.map((site) => answer(site, file, project));
    });
  const argumentAt = (site: ReceiverCallSite, file: JavaFile, invocations: ReadonlyMap<string, readonly Node[]>): ArgumentCount => {
    const found = invocationsAt(invocations, placeOfSite(site));
    const constant = found.length === 0 ? enumConstantAt(file.root, site) : undefined;
    if (constant !== undefined) return { kind: "count", count: argumentCount(constant) };
    return found.length === 1 && (found[0]!.type === "method_invocation" || found[0]!.type === "object_creation_expression") ? { kind: "count", count: argumentCount(found[0]!) } : UNKNOWN_COUNT;
  };
  return {
    argumentCounts: (sites) => {
      if (reads === undefined)
        return read(sites, (site, reading): ArgumentCount => {
          const file = reading.files.get(site.file);
          if (file === undefined) return UNKNOWN_COUNT;
          let invocations = reading.invocations.get(site.file);
          if (invocations === undefined) {
            invocations = invocationsOf(file.root);
            reading.invocations.set(site.file, invocations);
          }
          return argumentAt(site, file, invocations);
        });
      const invocations = new WeakMap<JavaFile, ReadonlyMap<string, readonly Node[]>>();
      return keptRead(ARGUMENT_COUNTS_SLOT, sites, (site) => placeOfSite(site).join(":"), (site, file): ArgumentCount => {
        if (!invocations.has(file)) invocations.set(file, invocationsOf(file.root));
        return argumentAt(site, file, invocations.get(file)!);
      });
    },
    acceptedCounts: (sites) => {
      if (reads === undefined)
        return read(sites, (site, reading): AcceptedCounts => {
          const key = `${site.file}:${site.start}:${site.name}`;
          const named = [...(reading.methods.get(key) ?? []), ...(reading.constructors.get(key) ?? [])];
          return named.length === 1 ? acceptedCountsOf(named[0]!) : UNKNOWN_COUNT;
        });
      return keptRead(ACCEPTED_COUNTS_SLOT, sites, ({ start, name }) => `${start}:${name}`, (site, file, project): AcceptedCounts => {
        const named = project.typesOf(file).flatMap((type) => [...type.methods, ...type.constructors]).filter((method) => placeOf(method).start === site.start && method.name === site.name);
        return named.length === 1 ? acceptedCountsOf(named[0]!) : UNKNOWN_COUNT;
      });
    },
  };
}

/**
 * `ImportOrigins.receiverHolders` for Java sources (ADR-0170 decisions 1 and 2): one call of the member at the site stated
 * to stand on the holder is enough, and every one of them must exclude it. `unknown` where the strict binding proves
 * nothing (`provesBinding`).
 */
export function createJavaReceiverHolders(parser: () => Promise<JavaParser>, sources: readonly SourceFile[], paths: readonly string[], facts?: DerivedFacts, hold?: ParseHold, build: ProjectBuild = {}, reads?: KeptReads, libraries?: LibraryReading): NonNullable<ImportOrigins["receiverHolders"]> {
  const unreadJvm = paths.some(isUncoveredJvmSource);
  const generated = generatesSettledMembers(paths);
  const answersAt = (sites: readonly ReceiverHolderSite[], fileAt: (path: string) => JavaFile | undefined, resolver: Resolver): readonly ReceiverHolder[] => {
    const invocations = new Map<string, ReadonlyMap<string, readonly Node[]>>();
    return sites.map((site) => {
      const file = fileAt(site.file);
      if (file === undefined) return UNKNOWN_HOLDER;
      if (!invocations.has(site.file)) invocations.set(site.file, invocationsOf(file.root));
      const kinds = invocationsAt(invocations.get(site.file)!, placeOfSite(site)).map((invocation) => resolver.holderOf(invocation, file, site.holder));
      return kinds.includes("stated") ? { kind: "stated" } : kinds.length > 0 && kinds.every((kind) => kind === "excluded") ? { kind: "excluded" } : UNKNOWN_HOLDER;
    });
  };
  const analyze = (sites: readonly ReceiverHolderSite[], files: readonly JavaFile[], unparsed: readonly UnparsedSource[], project: JavaProject): readonly ReceiverHolder[] => {
    if (!provesBinding(files, project, unparsed, unreadJvm)) return sites.map(() => UNKNOWN_HOLDER);
    const byPath = new Map(files.map((file) => [file.path, file]));
    return answersAt(sites, (path) => byPath.get(path), createResolver(project, generated, undefined, libraries));
  };
  return async (sites) => {
    if (sites.length === 0) return [];
    if (reads !== undefined) {
      const signatures = facts?.fingerprint(signaturesUsed(sources, libraries)) ?? "";
      const reading = { slot: RECEIVER_HOLDERS_SLOT, parser, sources, build, over: "sources" as const, subject: () => ({ generated: String(generated), signatures }) };
      return keptByFile<ReceiverHolderSite, ReceiverHolder>(reads, reading, sites, (site) => `${placeOfSite(site).join(":")}|${site.holder.file}:${site.holder.line}`, UNKNOWN_HOLDER, ({ project, files, asked }, places) => {
        if (!provesFromIndex(project, asked, (at) => files.get(at))) return places.map(() => UNKNOWN_HOLDER);
        return answersAt(places, (path) => files.get(path), createResolver(project, generated, indexWrites(project, asked, (at) => files.get(at)), libraries));
      });
    }
    const read = await parser();
    const held = hold === undefined ? undefined : await heldJavaProject(hold, () => Promise.resolve(read), sources, [], build);
    if (held !== undefined) return analyze(sites, held.files.map(({ file }) => file), held.unparsed, held.project);
    return withJavaSources(read, (parse) => {
      const { files, unparsed } = parse(sources);
      return analyze(sites, files, unparsed, createJavaProject(files, build));
    });
  };
}

/** The identity of the declared library signatures each source is read with. */
function signaturesUsed(sources: readonly SourceFile[], libraries: LibraryReading | undefined): readonly (readonly [string, number, string])[] {
  return libraries === undefined ? [] : sources.flatMap(({ path }) => {
    const basis = libraries.of(path)?.basis;
    return basis === undefined ? [] : [[path, basis.feature, basis.digest] as const];
  });
}

/** The counts a method accepts, from the parameters its declaration states, the record's components for a compact constructor; `unknown` when one is neither a formal nor a variable-arity parameter. */
function acceptedCountsOf(method: MethodDecl): AcceptedCounts {
  const list = (method.node.type === "compact_constructor_declaration" ? method.owner.node : method.node).childForFieldName("parameters");
  const parameters = list === null ? [] : namedChildren(list);
  if (list === null || parameters.some((parameter) => parameter.type !== "formal_parameter" && parameter.type !== "spread_parameter")) return UNKNOWN_COUNT;
  return hasVarargs(method) ? { kind: "counts", count: parameters.length - 1, upward: true } : { kind: "counts", count: parameters.length };
}

/**
 * One answer per site from the one type the site places, `unknown` where none or several are placed or the reading proves
 * no binding: `bindings` holds where `provesBinding` does, over the read sources; `declarations` where every declaration
 * is read (`readsEveryDeclaration`), over the project that holds the declarations of the sources whose syntax errors lie
 * in member bodies, since a type such a body declares is local to it and no site places one. `settled` answers first a
 * site its own file settles. With `kept`, the sites of each file are answered by one derivation kept by the questions it
 * asked of the declaration index, which answers the same where the sources do not change.
 */
function perPlacedType<A>(parser: () => Promise<JavaParser>, sources: readonly SourceFile[], paths: readonly string[], hold: ParseHold | undefined, build: ProjectBuild, unknown: A, answer: (type: TypeDecl, project: JavaProject) => A, reading: ReadOver = "sources", settled?: (site: ConstructedClassSite, types: readonly TypeDecl[]) => A | undefined, kept?: { reads: KeptReads; slot: string }): (sites: readonly ConstructedClassSite[]) => Promise<readonly A[]> {
  const unreadJvm = paths.some(isUncoveredJvmSource);
  const answerAt = (site: ConstructedClassSite, types: readonly TypeDecl[], project: JavaProject, proves: boolean): A => {
    const own = settled?.(site, types);
    if (own !== undefined) return own;
    if (!proves) return unknown;
    const placed = types.filter((type) => type.name === site.name && typePlace(type).start <= site.line && site.line <= typePlace(type).nameLine);
    return placed.length === 1 ? answer(placed[0]!, project) : unknown;
  };
  const analyze = (sites: readonly ConstructedClassSite[], files: readonly JavaFile[], unparsed: readonly UnparsedSource[], declared: readonly JavaFile[], project: JavaProject, declarations: JavaProject): readonly A[] => {
    const proves = reading === "declarations" ? readsEveryDeclaration(declarations, unparsed, declared, unreadJvm) : provesBinding(files, project, unparsed, unreadJvm);
    const read = reading === "declarations" ? declarations : project;
    return sites.map((site) => answerAt(site, read.types.filter((type) => type.file.path === site.file), read, proves));
  };
  return async (sites) => {
    if (sites.length === 0) return [];
    if (kept !== undefined)
      return keptByFile(kept.reads, { slot: kept.slot, parser, sources, build, over: reading }, sites, ({ line, name }) => `${line}:${name}`, unknown, ({ project, files, asked }, places) => {
        const proves = reading === "declarations" ? readsEveryDeclarationIn(asked) : provesFromIndex(project, asked, (at) => files.get(at));
        const file = files.get(places[0]!.file);
        const types = file === undefined ? [] : project.typesOf(file);
        return places.map((site) => answerAt(site, types, project, proves));
      });
    const read = await parser();
    const held = hold === undefined ? undefined : await heldJavaProject(hold, () => Promise.resolve(read), sources, [], build);
    if (held !== undefined) return analyze(sites, held.files.map(({ file }) => file), held.unparsed, held.declared, held.project, held.declarations);
    return withJavaSources(read, (parse) => {
      const parsed = parse(sources);
      const project = createJavaProject(parsed.files, build);
      return analyze(sites, parsed.files, parsed.unparsed, parsed.declared, project, declarationsProject(parsed, project, build));
    });
  };
}

/** The enum an enum constant with a class body at the site extends, by the enum's name; none for any other site. */
function enumConstantSupertypes(site: ConstructedClassSite, types: readonly TypeDecl[]): DeclaredSupertypes | undefined {
  const isBodiedAtSite = (constant: Node): boolean => {
    const name = constant.childForFieldName("name");
    return constant.type === "enum_constant" && constant.childForFieldName("body") !== null && name?.text === site.name && constant.startPosition.row + 1 <= site.line && site.line <= name.startPosition.row + 1;
  };
  const enums = types.filter((type) => type.node.type === "enum_declaration" && namedChildren(type.node.childForFieldName("body") ?? type.node).some(isBodiedAtSite));
  if (enums.length !== 1) return undefined;
  const { name } = enums[0]!;
  return { kind: "supertypes", supertypes: [{ relation: "extends", written: name, kind: "placed", name, ...typePlace(enums[0]!) }] };
}

function declaredSupertypesOf(type: TypeDecl, project: JavaProject): DeclaredSupertypes {
  const scope = enclosingType(type.node.parent ?? type.node, type.file, project);
  const supertypes = supertypeClauses(type).map(({ node, isInterface }): DeclaredSupertype => {
    const clause = { relation: isInterface && type.kind !== "interface" ? "implements" : "extends", written: typeNodeName(node).replace(/\s+/g, "") } as const;
    const found = resolve(node, type.file, project, scope, node, true);
    if (found?.kind === "repository") return found.type === undefined ? { ...clause, kind: "unknown" } : { ...clause, kind: "placed", name: found.type.name, ...typePlace(found.type) };
    if (found !== undefined) return { ...clause, kind: "outside", qualifiedName: found.fqn };
    const outside = onDemandOutside(clause.written, { file: type.file, type: scope, at: node }, project);
    return outside === undefined ? { ...clause, kind: "unknown" } : { ...clause, kind: "outside", ...outside };
  });
  return { kind: "supertypes", supertypes };
}

/**
 * Where a simple name that no declaration of the repository binds is proven to bind a type outside it, through
 * `java.lang`, the on-demand imports and the member types of the types around the scope (JLS 6.4.1, 7.5.2, 8.5); by its
 * qualified name where the sources settle it. A package whose names are listed offers the name by its listing, and a
 * package the sources do not declare may offer any name; under the repository-compiles assumption the name is the one
 * listed package's that offers it in every release, else the one package's that may offer it, and several such packages
 * leave it outside without a name; so does a name none of them offers, which a package of the repository gains from sources the snapshot does
 * not hold. A type around the scope with a supertype the sources do not declare may declare a member type of the name
 * outside the repository, which leaves it outside without a name; one the repository declares more than once may declare
 * it inside, and an on-demand import of a type offers its members, so either proves nothing.
 */
function onDemandOutside(name: string, scope: Scope, project: JavaProject): { qualifiedName?: string } | undefined {
  if (name.includes(".")) return undefined;
  let outsideAround = false;
  for (let around = scope.type; around !== undefined; around = around.outer) {
    const { gaps } = project.hierarchy(around, (node, owner) => project.lookupType(typeNodeName(node), scopeOf(owner)));
    if (gaps.some((gap) => gap.kind !== "missing")) return undefined;
    outsideAround ||= gaps.length > 0;
  }
  const sources = project.importedTypeSources(name, scope);
  if (sources === undefined || !("containers" in sources)) return undefined;
  const listed: string[] = [];
  const unlisted: string[] = [];
  for (const container of new Set(sources.containers)) {
    const offered = `${container}.${name}`;
    const names = PLATFORM_TYPE_NAMES.get(container);
    if (names !== undefined && project.isPlatformName(offered)) {
      if (names.has(name)) listed.push(offered);
    } else if (project.lookupType(container, { file: scope.file, type: undefined }) !== undefined) return undefined;
    else if (!project.declaresTypesIn(container)) unlisted.push(offered);
  }
  const settled = listed.filter(everyReleaseDeclares);
  const offered = settled.length > 0 ? settled : [...listed, ...unlisted];
  return offered.length === 1 && !outsideAround ? { qualifiedName: offered[0]! } : {};
}

function implicitChainOf(type: TypeDecl, project: JavaProject): ImplicitChain {
  const written = type.node.type === "class_declaration" ? type.node.childForFieldName("superclass")?.namedChildren[0] : undefined;
  const raw = written?.type === "generic_type" ? written.namedChildren[0] : written;
  if (raw === undefined || raw === null) return NO_CHAIN;
  const above = project.resolveTypeName(raw.text, { file: type.file, type: type.outer });
  if (above === undefined) return NO_CHAIN;
  if (above === "ambiguous" || above === "unsettled" || "local" in above || above.node.type !== "class_declaration" || mayGenerateConstructors(above.node)) return UNKNOWN_CHAIN;
  if (above.constructors.length === 0) return { kind: "supplied", ...typePlace(above) };
  if (above.constructors.some(hasVarargs)) return UNKNOWN_CHAIN;
  const runs = above.constructors.filter((constructor) => constructorArity(constructor) === 0);
  return runs.length === 1 ? { kind: "constructor", ...placeOf(runs[0]!) } : UNKNOWN_CHAIN;
}

/** The methods, or the constructors, of a project by file, first line and name, each place with every declaration it names. */
export function methodsByPlace(project: JavaProject, of: "methods" | "constructors" = "methods"): ReadonlyMap<string, readonly MethodDecl[]> {
  const methods = new Map<string, MethodDecl[]>();
  for (const type of project.types) {
    for (const method of type[of]) {
      const key = `${type.file.path}:${placeOf(method).start}:${method.name}`;
      const named = methods.get(key) ?? [];
      named.push(method);
      methods.set(key, named);
    }
  }
  return methods;
}

/** An answer a deadline cut, which no derived fact retains. */
class DeadlineCut extends Error {
  constructor(readonly results: readonly ReceiverMethod[]) {
    super("deadline");
  }
}

/** Whether the strict binding may prove anything over these files, the port's own condition: `bindingReach` names no cause. */
export function provesBinding(files: readonly JavaFile[], project: JavaProject, unparsed: readonly UnparsedSource[], unreadJvm: boolean): boolean {
  const known = provenBindings.get(project);
  if (known !== undefined && known.unreadJvm === unreadJvm && sameItems(known.files, files) && sameItems(known.unparsed, unparsed)) return known.proves;
  const proves = !unreadJvm && unreadSources(project, unparsed, []).length === 0 && files.every((file) => provesAlone(file, project));
  provenBindings.set(project, { files, unparsed, unreadJvm, proves });
  return proves;
}

/**
 * What `provesBinding` answers over the declaration index: no source left unread, no call-rewriting annotation anywhere,
 * and no file the index marks as naming a JDK API that implements an interface at run time that the project's own
 * resolution confirms does.
 */
export function provesFromIndex(project: JavaProject, ask: (question: string) => string, fileAt: (path: string) => JavaFile | undefined): boolean {
  const unread = JSON.parse(ask(questions.unread())) as { files: readonly unknown[]; unreadJvm: boolean };
  if (unread.files.length > 0 || unread.unreadJvm || (JSON.parse(ask(questions.marked("call-rewriting"))) as string[]).length > 0) return false;
  return (JSON.parse(ask(questions.marked("dynamic-implementation"))) as string[]).every((path) => {
    const file = fileAt(path);
    return file === undefined || provesAlone(file, project);
  });
}

/** The `name/arity` of each instance method among these that is declared without a body and that none declares with one. */
export function unimplementedMembers(methods: readonly MethodDecl[]): readonly string[] {
  const inherited = methods.filter((method) => !method.modifiers.includes("static") && !method.modifiers.includes("private"));
  const key = (method: MethodDecl) => `${method.name}/${method.parameterTypes.length}`;
  const implemented = new Set(inherited.filter((method) => method.hasBody).map(key));
  return [...new Set(inherited.filter((method) => !method.hasBody).map(key))].filter((member) => !implemented.has(member));
}

/** What `provesBinding` last answered over a project: every reader of a read asks it over the same inputs. */
const provenBindings = new WeakMap<JavaProject, { files: readonly JavaFile[]; unparsed: readonly UnparsedSource[]; unreadJvm: boolean; proves: boolean }>();

function sameItems<T>(left: readonly T[], right: readonly T[]): boolean {
  return left === right || (left.length === right.length && left.every((item, index) => item === right[index]));
}

/**
 * Whether the reader read every declaration: each source it left unparsed has its declarations read (`declared`, its
 * syntax errors confined to member bodies), no JVM source no extractor reads, no declaration the project could not read.
 */
function readsEveryDeclaration(declarations: JavaProject, unparsed: readonly UnparsedSource[], declared: readonly JavaFile[], unreadJvm: boolean): boolean {
  const read = new Set(declared.map(({ path }) => path));
  return unparsed.every(({ path }) => read.has(path)) && !unreadJvm && declarations.unreadable.length === 0;
}

/**
 * What `readsEveryDeclaration` answers over the declaration index: every source the index does not read in full has its
 * declarations read, and no JVM source is left unread. The index holds no header and no type of such a source, which the
 * project over the declarations does, so its content is asked: an edit of it derives again.
 */
function readsEveryDeclarationIn(ask: (question: string) => string): boolean {
  const unread = JSON.parse(ask(questions.unread())) as { files: readonly (readonly [path: string, state: DeclarationState["state"]])[]; unreadJvm: boolean };
  for (const [path, state] of unread.files) if (state === "declarations-only") ask(questions.file(path));
  return !unread.unreadJvm && unread.files.every(([, state]) => state === "declarations-only");
}

/**
 * `generated`: whether the members that a record or a Lombok annotation adds are settled (no `lombok.config` may rename
 * them). `writes`: the files whose declarations write a name, which a read of one derivation answers by recorded questions.
 */
export function createResolver(project: JavaProject, generated = false, writes: FilesWriting = projectWrites(project), libraries?: LibraryReading) {
  const hierarchies = new Map<TypeDecl, ReturnType<JavaProject["hierarchy"]>>();
  /** The supertype clauses, by file and offset, that name a platform interface declaring no members. */
  const memberless = new Set<string>();
  const clauseKey = (file: JavaFile, node: Node): string => `${file.path}:${node.startIndex}`;
  /**
   * Whether a type's hierarchy leaves its members unsettled: a supertype the sources do not declare, but for a platform
   * interface that declares none and a generated interface of operations, which is open to nothing a class of the
   * hierarchy declares (ADR-0062).
   */
  const unsettledGaps = (above: ReturnType<JavaProject["hierarchy"]>) => above.gaps.filter((gap) => !memberless.has(clauseKey(gap.file, gap.node)));
  const hierarchyOpen = (above: ReturnType<JavaProject["hierarchy"]>, declared: readonly MethodDecl[]): boolean => {
    const unsettled = unsettledGaps(above);
    return unsettled.some((gap) => !(gap.kind === "missing" && gap.isInterface && project.isGeneratedInterface(gap.name, gap.file))) || (unsettled.length > 0 && declared.some((method) => method.owner.kind !== "class"));
  };
  const resolvedGap = (gap: ReturnType<JavaProject["hierarchy"]>["gaps"][number]) => {
    const owner = enclosingType(gap.node, gap.file, project);
    const scope = owner === undefined ? undefined : enclosingType(owner.node.parent ?? owner.node, gap.file, project);
    return { scope, found: resolve(gap.node, gap.file, project, scope, gap.node, true) };
  };
  /** Whether a supertype gap is a superclass the sources do not declare whose name resolves to one known outside type, by import or qualified name. */
  const isOutsideSuperclass = (gap: ReturnType<JavaProject["hierarchy"]>["gaps"][number]): boolean => {
    if (gap.isInterface || gap.kind !== "missing") return false;
    const { found } = resolvedGap(gap);
    return found?.kind === "library" || found?.kind === "platform";
  };
  /**
   * Whether a supertype gap is a type the sources do not declare that its clause proves outside the repository, as
   * `declaredSupertypes` reads the clause: by import or qualified name, or through `java.lang` and the on-demand imports.
   */
  const isOutsideSupertype = (gap: ReturnType<JavaProject["hierarchy"]>["gaps"][number]): boolean => {
    const { scope, found } = resolvedGap(gap);
    if (found !== undefined) return found.kind === "library" || found.kind === "platform";
    return onDemandOutside(gap.name, { file: gap.file, type: scope, at: gap.node }, project) !== undefined;
  };
  /**
   * Whether every supertype the sources leave unsettled is a type outside the repository, which adds no repository
   * declaration to the hierarchy: no type outside the repository is a subtype of a repository type (ADR-0089 decision 2).
   */
  const openOnlyOutside = (above: ReturnType<JavaProject["hierarchy"]>): boolean => unsettledGaps(above).every(isOutsideSupertype);
  /**
   * Whether the hierarchy is open only through superclasses outside the sources that resolve to a known type. A member a
   * class of the sources generates for its own field is declared in that class, so such a supertype can add only an
   * overload whose body is outside the repository.
   */
  const hierarchyOpenOnlyOutsideSuperclasses = (above: ReturnType<JavaProject["hierarchy"]>): boolean =>
    unsettledGaps(above).every((gap) => (gap.kind === "missing" && gap.isInterface && project.isGeneratedInterface(gap.name, gap.file)) || isOutsideSuperclass(gap));
  const declaredHierarchy = (type: TypeDecl) => {
    let known = hierarchies.get(type);
    if (known === undefined) {
      known = project.hierarchy(type, (node, owner) => {
        const found = resolve(node, owner.file, project, enclosingType(owner.node.parent ?? owner.node, owner.file, project), node);
        if (found?.kind === "platform" && MEMBERLESS_PLATFORM_INTERFACES.has(found.fqn)) memberless.add(clauseKey(owner.file, node));
        return found?.kind === "repository" ? found.type : undefined;
      });
      hierarchies.set(type, known);
    }
    return known;
  };

  /** The supertype names of a file's anonymous and local classes, with the scope each is read in. */
  const unplacedSupertypes = (file: JavaFile): readonly { supertype: Node; scope: TypeDecl | undefined }[] => {
    const placed = new Set(project.typesOf(file).map((type) => type.node.id));
    const found: { supertype: Node; scope: TypeDecl | undefined }[] = [];
    const pending: Node[] = [file.root];
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      if ((isTypeDeclaration(node) || isAnonymous(node)) && !placed.has(node.id)) for (const supertype of supertypesOf(node)) found.push({ supertype, scope: enclosingType(node.parent ?? node, file, project) });
      for (const child of node.namedChildren) if (child !== null) pending.push(child);
    }
    return found;
  };

  const unplacedBelowOf = new Map<TypeDecl, boolean>();
  /**
   * What may stand below a repository type without a type the project places: a repository type an anonymous or a local
   * class extends, or a supertype name the strict reading leaves unsettled anywhere, an anonymous or local class's or a
   * placed type's that is no type outside the repository, under the name of the type.
   */
  const hasUnplacedBelow = (type: TypeDecl): boolean => {
    let known = unplacedBelowOf.get(type);
    if (known === undefined) {
      known =
        writes("supertype", type.name).some((file) => project.typesOf(file).some((placed) => unsettledGaps(declaredHierarchy(placed)).some((gap) => writtenSimpleName(gap.name) === type.name && !isOutsideSupertype(gap)))) ||
        writes("unplaced-supertype", type.name).some((file) =>
          unplacedSupertypes(file).some(({ supertype, scope }) => {
            if (writtenSimpleName(typeNodeName(supertype)) !== type.name) return false;
            const found = resolve(supertype, file, project, scope, supertype, true);
            return found?.kind === "repository" && found.type !== undefined ? found.type === type : found?.kind !== "platform" && found?.kind !== "library";
          }),
        );
      unplacedBelowOf.set(type, known);
    }
    return known;
  };

  /** Whether a method reference of the sources names a method `name`, which a value of a functional interface it is converted to runs under another declaration's name. */
  const isReferenced = (name: string): boolean => writes("method-reference", name).length > 0;

  const typesBelowOf = new Map<TypeDecl, readonly TypeDecl[]>();
  /** The types other than `type` whose declared hierarchy holds it: found by the name each clause writes, from the name of `type` down. */
  const typesBelow = (type: TypeDecl): readonly TypeDecl[] => {
    let known = typesBelowOf.get(type);
    if (known === undefined) {
      const below = new Set<TypeDecl>();
      const names = [type.name];
      for (const name of names) {
        for (const file of writes("supertype", name)) {
          for (const other of project.typesOf(file)) {
            if (other === type || below.has(other) || !declaredHierarchy(other).types.includes(type)) continue;
            below.add(other);
            if (!names.includes(other.name)) names.push(other.name);
          }
        }
      }
      known = [...below];
      typesBelowOf.set(type, known);
    }
    return known;
  };

  /**
   * Whether a function value may have the interface as its type: of the instance methods without a body its declared
   * hierarchy holds, at most one name and arity is left that no declaration with a body of the hierarchy implements. A
   * supertype outside the repository adds abstract methods, never a body for one a repository type declares, since no
   * type outside the repository is below a repository type.
   */
  const mayBeFunctional = (type: TypeDecl): boolean => {
    if (type.kind !== "interface") return false;
    return unimplementedMembers(declaredHierarchy(type).types.flatMap((owner) => owner.methods.filter((method) => !OBJECT_METHODS.has(method.name)))).length <= 1;
  };

  /**
   * The declarations a call on a value of the repository class or interface `type` may run, from those the selection
   * offers at the call's arity: those, and the instance methods of the name and arity that the types below it declare or
   * inherit from outside `type`'s hierarchy, through their declared hierarchies. A value of `type` is an instance of a
   * class the project places below it, of a class outside the repository, whose bodies are not the repository's, or of a
   * function value whose type is `type` or below it: a lambda's body is no declaration of the name, while a method
   * reference runs the declaration it names. None when what runs may be a repository declaration that list misses: a
   * class the project does not place stands below `type` or below a type below it (an anonymous or a local class, or a
   * supertype the strict reading leaves unsettled under the name of one of them), an enum below it, whose constants may
   * declare their own bodies, a type below whose hierarchy a supertype that is no type outside the repository leaves
   * open, a method of the name with varargs among those the types below hold, a member of the name and arity that a
   * record or a Lombok annotation adds to one of them, or a method reference naming the name where a function value may
   * have `type` or an interface below it as its type (`mayBeFunctional`).
   */
  const runnableAmong = (type: TypeDecl, offered: readonly MethodDecl[], name: string, arity: number): { candidates: readonly MethodDecl[] } | undefined => {
    const below = typesBelow(type);
    if ([type, ...below].some(hasUnplacedBelow)) return undefined;
    if (below.some((subtype) => (subtype.kind === "other" && !isPlainEnum(subtype)) || !openOnlyOutside(declaredHierarchy(subtype)) || generatedMember(subtype, project, name, arity) !== undefined)) return undefined;
    if ([type, ...below].some(mayBeFunctional) && isReferenced(name)) return undefined;
    const above = new Set(declaredHierarchy(type).types);
    const runnable = new Set(offered);
    for (const subtype of below) {
      for (const owner of declaredHierarchy(subtype).types) {
        if (above.has(owner)) continue;
        for (const method of owner.methods) {
          if (method.name !== name || method.modifiers.includes("private") || method.modifiers.includes("static")) continue;
          if (hasVarargs(method)) return undefined;
          if (method.parameterTypes.length === arity) runnable.add(method);
        }
      }
    }
    return { candidates: [...runnable] };
  };

  const heldLibraryTypes = (fqn: string, file: JavaFile): LibraryType[] | undefined => {
    const signatures = libraries?.of(file.path);
    const closure = libraryClosure(fqn, signatures);
    return signatures === undefined || closure === undefined ? undefined : [...closure].map((name) => signatures.typeOf(name)!);
  };

  const outsideValue = (fqn: string, file: JavaFile, name: string | undefined, arity: number | undefined): { type: string; module: string; exact?: true; noFunctionValue?: true } => {
    if (everyReleaseFinal(fqn) || libraries?.of(file.path)?.typeOf(fqn)?.final === true) return { type: fqn, module: packageOf(fqn), exact: true };
    const closure = heldLibraryTypes(fqn, file);
    const first = closure?.[0];
    let safe = first !== undefined && fqn !== ROOT_CLASS && (first.kind === "class" || first.kind === "enum" || first.kind === "record");
    if (first !== undefined && (first.kind === "interface" || first.kind === "annotation") && name !== undefined) {
      const abstract = closure!.flatMap((type) => type.members.filter((member) => member.abstract && !PUBLIC_OBJECT_SIGNATURES.has(`${member.name}(${member.parameters.join(",")}):${member.returns}`)));
      const namedAbstract = abstract.some((member) => member.name === name && (arity === undefined || member.parameters.length === arity || (member.varargs && arity >= member.parameters.length - 1)));
      safe = !namedAbstract || functionalMember(fqn, libraries!.of(file.path)!) === "not-functional";
    }
    return { type: fqn, module: packageOf(fqn), ...(safe ? { noFunctionValue: true as const } : {}) };
  };

  /** The type a call searches, or the library type an anonymous class inherits its named member from. */
  const searchedType = (invocation: Node, file: JavaFile, outward: boolean): { type: TypeDecl; typeName: boolean } | { outside: string } | "unproven" | undefined => {
    const name = invocation.childForFieldName("name")?.text;
    for (let body = enclosingBody(invocation); body !== undefined; body = enclosingBody(body)) {
      const holder = body.parent;
      if (holder === null) return undefined;
      const held = project.typesOf(file).find((type) => type.node.id === holder.id);
      if (held !== undefined && (!outward || name === undefined || hierarchyOpen(declaredHierarchy(held), []) || hasMember(held, name, invocation))) return { type: held, typeName: false };
      if (held !== undefined) continue;
      if (holder.type === "enum_constant") {
        const constant = thisType(holder, file, project);
        return constant === undefined || (name !== undefined && declaredMethods(body, name) > 0) ? "unproven" : { type: constant, typeName: false };
      }
      if (outward && name !== undefined && holder.type === "object_creation_expression" && declaredMethods(body, name) === 0) {
        const written = holder.childForFieldName("type");
        const typed = written === null ? undefined : typing.writtenType(written, file);
        if (typed?.kind === "library") {
          if (typed.fqn === ROOT_CLASS && !OBJECT_METHODS.has(name)) continue;
          const closure = heldLibraryTypes(typed.fqn, file);
          if (closure === undefined) return "unproven";
          if (OBJECT_METHODS.has(name) || closure.some((type) => type.members.some((member) => member.name === name && (!member.static || (type.kind !== "interface" && type.kind !== "annotation"))))) return { outside: typed.fqn };
          continue;
        }
      }
      const supertypes = name === undefined ? undefined : unheldSupertypes(holder, file);
      if (name === undefined || supertypes === undefined) return "unproven";
      const offering = supertypes.filter((type) => hasMember(type, name, invocation));
      const own = declaredMethods(body, name);
      if (own > 0) return own === 1 && offering.length === 0 ? undefined : "unproven";
      if (offering.length === 1 && supertypes.length === 1) return { type: offering[0]!, typeName: false };
      if (offering.length > 0 || !outward || OBJECT_METHODS.has(name)) return "unproven";
    }
    return name === undefined ? undefined : staticallyImported(name, file);
  };

  /**
   * Whether a method of the name is a member of the type (JLS 8.4.8): one it declares or inherits, a method of `Object`, or
   * one a processor or the language adds. A superinterface's static method and a supertype's private method are not inherited.
   */
  const hasMember = (type: TypeDecl, name: string, invocation: Node): boolean =>
    OBJECT_METHODS.has(name) ||
    (type.node.type === "enum_declaration" && ENUM_METHODS.has(name)) ||
    declaredHierarchy(type).types.some((ancestor) => ancestor.methods.some((method) => method.name === name && (ancestor === type || !(method.modifiers.includes("private") || (ancestor.kind === "interface" && method.modifiers.includes("static")))))) ||
    generatedMember(type, project, name, argumentCount(invocation)) !== undefined;

  /** The one repository type the single-static-imports of `name` in the file import it from, searched by its name; `unproven` otherwise. */
  const staticallyImported = (name: string, file: JavaFile): { type: TypeDecl; typeName: boolean } | "unproven" => {
    const classes = new Set(file.staticImports.filter(({ member }) => member === name).map(({ className }) => className));
    const [imported] = classes.size === 1 ? [...classes] : [];
    const type = imported === undefined ? undefined : project.typesDeclaring(imported)[0];
    return type !== undefined && (type.kind === "class" || type.kind === "interface") ? { type, typeName: true } : "unproven";
  };

  /**
   * The repository types an anonymous or a local class names as its supertypes, a platform interface that declares no
   * members and the root class, whose methods no selection settles (`OBJECT_METHODS`), left out; none when one is not
   * such a type or its hierarchy leaves its members unsettled.
   */
  const unheldSupertypes = (holder: Node, file: JavaFile): readonly TypeDecl[] | undefined => {
    const written = holder.type === "object_creation_expression" ? [holder.childForFieldName("type")] : holder.type === "class_declaration" ? [holder.childForFieldName("superclass")?.namedChildren[0], ...(holder.childForFieldName("interfaces")?.namedChildren[0]?.namedChildren ?? [])] : undefined;
    if (written === undefined) return undefined;
    const types: TypeDecl[] = [];
    for (const clause of written) {
      if (clause === null || clause === undefined) continue;
      const head = clause.type === "generic_type" ? clause.namedChildren[0] : clause;
      if (head === null || head === undefined) return undefined;
      const found = resolve(head, file, project, enclosingType(head, file, project), head);
      if (found?.kind === "platform" && (MEMBERLESS_PLATFORM_INTERFACES.has(found.fqn) || found.fqn === ROOT_CLASS)) continue;
      const type = found?.kind === "repository" && (found.type?.kind === "class" || found.type?.kind === "interface") ? found.type : undefined;
      if (type === undefined || hierarchyOpen(declaredHierarchy(type), [])) return undefined;
      types.push(type);
    }
    return types;
  };

  /**
   * The repository type the receiver of an invocation is declared to hold; none when nothing proves one. `bound` when a
   * type variable types the receiver, or a receiver up its chain: the type is the variable's one bound (JLS 4.4).
   * `typeName` when the receiver is a name that denotes the type itself, so the call must name a static method. `builder`
   * when the receiver is the generated builder of the type.
   */
  const typing = createExpressionTyping({
    project,
    ...(libraries === undefined ? {} : { libraries }),
    above: (type) => declaredHierarchy(type).types,
    ancestors: (type) => { const hierarchy = declaredHierarchy(type); return unsettledGaps(hierarchy).length === 0 ? hierarchy.types : undefined; },
    selected: (invocation, file) => settledMember(invocation, file),
  });
  const receiverOf = (invocation: Node, file: JavaFile): { type: TypeDecl; args?: readonly TypeArgument[]; bound: boolean; typeName: boolean; builder?: true; exact?: true } | "unproven" | undefined => {
    const object = invocation.childForFieldName("object");
    if (object === null || object.type === "this") {
      const searched = searchedType(invocation, file, object === null);
      return searched === "unproven" || searched === undefined ? searched : "outside" in searched ? undefined : { type: searched.type, bound: false, typeName: searched.typeName };
    }
    const answer = typing.receiverTypeOf(object, file);
    if (object.type === "method_invocation") {
      const called = settledMember(object, file);
      if (called !== undefined && "generated" in called && called.generated.kind === "builder") return generatedResult(called.generated);
    }
    const type = answer.kind === "type-name" ? answer.names : answer;
    if (type.kind !== "repository" || (type.type.kind !== "class" && type.type.kind !== "interface" && !isPlainEnum(type.type))) return undefined;
    return { type: type.type, ...(type.args === undefined ? {} : { args: type.args }), bound: type.bound === true, typeName: answer.kind === "type-name", ...(type.exact === true ? { exact: true } : {}) };
  };

  /** The outside identity of a value receiver or an exact call through a library type name. */
  const outsideReceiverOf = (invocation: Node, file: JavaFile): { type: string; module: string; exact?: true; noFunctionValue?: true } | undefined => {
    const object = invocation.childForFieldName("object");
    if (object === null) {
      const searched = searchedType(invocation, file, true);
      return typeof searched === "object" && searched !== undefined && "outside" in searched ? { type: searched.outside, module: packageOf(searched.outside), exact: true } : undefined;
    }
    if (object.type === "this" || object.type === "super") return undefined;
    const held = receiverOf(invocation, file);
    if (held !== undefined) {
      const type = held === "unproven" || held.bound || held.typeName || held.builder === true ? undefined : outsideMemberOf(held.type, invocation);
      return type === undefined ? undefined : { type, module: packageOf(type) };
    }
    const answer = typing.receiverTypeOf(object, file);
    if (answer.kind === "type-name" && answer.names.kind === "library") return { type: answer.names.fqn, module: packageOf(answer.names.fqn), exact: true };
    return answer.kind === "library" && !MEMBERLESS_PLATFORM_INTERFACES.has(answer.fqn) ? outsideValue(answer.fqn, file, invocation.childForFieldName("name")?.text, argumentCount(invocation)) : undefined;
  };

  /**
   * The one type outside the repository whose member a call on a value of the repository class or interface `type`
   * runs where no repository declaration can: its hierarchy is open only through supertypes outside the repository, all
   * of them that one type, so under the repository-compiles assumption the call binds a member that type holds (ADR-0062);
   * no repository type at or above `type` declares a method of the name at the call's arity or with varargs, none below it
   * may run one (`runnableAmong` names none), and no record or Lombok annotation adds the member to `type`. None for one
   * of `Object`'s methods, where a lombok configuration may rename the members a processor adds, or where the gap's
   * qualified name is not settled.
   */
  const outsideMemberOf = (type: TypeDecl, invocation: Node): string | undefined => {
    const name = invocation.childForFieldName("name")?.text;
    if (name === undefined || OBJECT_METHODS.has(name) || !generated) return undefined;
    const above = declaredHierarchy(type);
    const gaps = unsettledGaps(above);
    if (gaps.length === 0) return undefined;
    const outside = new Set(gaps.map((gap) => {
      const { scope, found } = resolvedGap(gap);
      return found?.kind === "library" || found?.kind === "platform" ? found.fqn : onDemandOutside(gap.name, { file: gap.file, type: scope, at: gap.node }, project)?.qualifiedName;
    }));
    const [qualified] = outside;
    if (qualified === undefined || outside.size !== 1) return undefined;
    const arity = argumentCount(invocation);
    if (above.types.some((owner) => owner.methods.some((method) => method.name === name && (method.parameterTypes.length === arity || hasVarargs(method))))) return undefined;
    if (generatedMember(type, project, name, arity) !== undefined || runnableAmong(type, [], name, arity)?.candidates.length !== 0) return undefined;
    return qualified;
  };

  /**
   * The one method of the name that the receiver's declared type offers for the call's arguments, or the declarations of
   * the call's arity it cannot single one out of.
   */
  const methodNamed = (invocation: Node, file: JavaFile, runsBelow = true): { method: MethodDecl; bound: boolean; exact?: true } | { candidates: readonly MethodPlace[]; open?: true } | { generated: GeneratedMember } | undefined => {
    const held = receiverOf(invocation, file);
    const name = invocation.childForFieldName("name")?.text;
    if (held === undefined || held === "unproven" || name === undefined) return undefined;
    if (held.builder === true) {
      const made = generated ? builderMember(held.type, project, name, argumentCount(invocation)) : undefined;
      return made === undefined ? undefined : { generated: made };
    }
    const caller = enclosingType(invocation, file, project);
    const supplied = held.bound || held.typeName ? undefined : repositoryMemberOf(held, name, invocation, file);
    if (supplied !== undefined) return "method" in supplied ? { method: supplied.method, bound: false } : { generated: PROXIED };
    const offered = memberOf(held, name, invocation, file, caller, held.typeName, runsBelow && held.exact !== true);
    if (offered === undefined) {
      const made = generated && !held.bound ? generatedOf(held, name, argumentCount(invocation)) : undefined;
      return made === undefined ? undefined : { generated: made };
    }
    if ("candidates" in offered) return { candidates: offered.candidates.map(placeOf).sort(byPlace), ...(offered.open === true ? { open: true as const } : {}) };
    return held.typeName && !offered.method.modifiers.includes("static") ? undefined : { method: offered.method, bound: held.exact === true ? false : held.bound, ...(held.exact === true && offered.method.hasBody ? { exact: true } : {}) };
  };

  const settledMembers = new Map<number, { method: MethodDecl; bound: boolean; exact?: true } | { generated: GeneratedMember } | undefined>();
  /** The one member a call names, or none, read once per call: a reader of it alone does not ask what the types below the receiver may run. */
  const settledMember = (invocation: Node, file: JavaFile) => {
    if (!settledMembers.has(invocation.id)) {
      const named = methodNamed(invocation, file, false);
      settledMembers.set(invocation.id, named !== undefined && !("candidates" in named) ? named : undefined);
    }
    return settledMembers.get(invocation.id);
  };

  /**
   * The hierarchy of an interface whose every supertype outside the sources is a Spring Data repository interface of the
   * closed vocabulary (ADR-0070): its members are the ones the sources state and the vocabulary's operations.
   */
  const dataRepositoryHierarchy = (type: TypeDecl): ReturnType<JavaProject["hierarchy"]> | undefined => {
    if (type.kind !== "interface") return undefined;
    const above = declaredHierarchy(type);
    const outside = unsettledGaps(above);
    const vocabulary = outside.length > 0 && outside.every((gap) => {
      const owner = enclosingType(gap.node, gap.file, project);
      const found = resolve(gap.node, gap.file, project, owner?.outer, gap.node);
      return found?.kind === "platform" && (REPOSITORY_TYPES.has(found.fqn) || REPOSITORY_FRAGMENTS.has(found.fqn));
    });
    return vocabulary ? above : undefined;
  };

  /**
   * What a call on a repository interface of the vocabulary names: a body-less method the repository hierarchy declares,
   * or an operation of the vocabulary nothing in it declares, is supplied by the Spring proxy; a method with a body is its
   * own. An operation name the repository redeclares, overloads no signature settles and members the hierarchy does not
   * state name nothing.
   */
  const repositoryMemberOf = (receiver: OverloadReceiver, name: string, invocation: Node, file: JavaFile): { method: MethodDecl } | GeneratedMember | undefined => {
    const above = dataRepositoryHierarchy(receiver.type);
    if (above === undefined || OBJECT_METHODS.has(name)) return undefined;
    const named = above.types.flatMap((ancestor) => ancestor.methods.filter((method) => method.name === name));
    if (named.length === 0) return REPOSITORY_OPERATIONS.has(name) ? PROXIED : undefined;
    if (REPOSITORY_MEMBER_NAMES.has(name)) return undefined;
    const candidates = named.filter((method) => method.parameterTypes.length === argumentCount(invocation) || hasVarargs(method));
    const selection = selectOverload(candidates, invocation, file, typing, receiver);
    const chosen = selection.kind === "selected" && selection.methods.length === 1 ? selection.methods[0] : undefined;
    if (chosen === undefined) return undefined;
    return chosen.hasBody ? { method: chosen } : PROXIED;
  };

  /** A member that a record or a Lombok annotation adds, when no type of the closed hierarchy declares the name and a static call names a static member. */
  const generatedOf = (held: { type: TypeDecl; typeName: boolean }, name: string, arity: number): GeneratedMember | undefined => {
    const above = declaredHierarchy(held.type);
    if (OBJECT_METHODS.has(name) || (hierarchyOpen(above, []) && !hierarchyOpenOnlyOutsideSuperclasses(above)) || above.types.some((owner) => owner.methods.some((method) => method.name.toLowerCase() === name.toLowerCase()))) return undefined;
    const made = generatedMember(held.type, project, name, arity);
    return made === undefined || (held.typeName && made.kind !== "builder") ? undefined : made;
  };

  /** The receiver a generated member yields: the field's type for an accessor, the builder or the built type for a builder. */
  const generatedResult = (made: GeneratedMember): { type: TypeDecl; bound: boolean; typeName: boolean; builder?: true } | undefined => {
    if (made.kind === "builder") return { type: made.of, bound: false, typeName: false, builder: true };
    if (made.kind === "built") return { type: made.of, bound: false, typeName: false };
    const type = made.kind === "accessor" && made.type !== undefined ? repositoryType(made.type, made.file, made.type) : undefined;
    return type === undefined ? undefined : { type, bound: false, typeName: false };
  };

  const outsideReferenceOf = (reference: Node, file: JavaFile): ReceiverMethod | undefined => {
    const object = reference.namedChildren[0];
    const name = reference.namedChildren.at(-1)?.text;
    if (object === undefined || object === null || name === undefined) return undefined;
    const written = object.type === "generic_type" || object.type === "type_identifier" || object.type === "scoped_type_identifier" ? typing.writtenType(object, file) : undefined;
    const answer = written?.kind === "library" ? { kind: "type-name" as const, names: written } : typing.receiverTypeOf(object, file);
    const type = answer.kind === "type-name" ? answer.names : answer;
    if (type.kind !== "library" || MEMBERLESS_PLATFORM_INTERFACES.has(type.fqn)) return undefined;
    const closure = heldLibraryTypes(type.fqn, file);
    const named = closure?.flatMap((entry) => entry.members.filter((member) => member.name === name)) ?? [];
    if (answer.kind === "type-name" && closure !== undefined && named.length > 0 && named.every((member) => member.static)) {
      return { kind: "outside", type: type.fqn, module: packageOf(type.fqn), exact: true };
    }
    return { kind: "outside", ...outsideValue(type.fqn, file, name, undefined) };
  };

  const referenceOf = (reference: Node, file: JavaFile): { method: MethodDecl } | { generated: GeneratedMember } | { candidates: readonly MethodDecl[] } | undefined => {
    const object = reference.namedChildren[0];
    if (object === undefined || object === null) return undefined;
    const constructor = reference.children.some((child) => child?.type === "new");
    const name = constructor ? undefined : reference.namedChildren.at(-1)?.text;
    const answer = typing.receiverTypeOf(object, file);
    const typed = answer.kind === "type-name" ? answer.names : answer;
    const type = typed.kind === "repository" ? typed.type : undefined;
    if (type === undefined) return undefined;
    if (!constructor && (name === undefined || OBJECT_METHODS.has(name))) return undefined;
    const above = declaredHierarchy(type);
    const candidates = constructor ? type.constructors : above.types.flatMap((ancestor) => ancestor.methods.filter((method) => method.name === name));
    if (!constructor && hierarchyOpen(above, candidates)) return undefined;
    if (!constructor && candidates.length === 0 && generated && name !== undefined) {
      const made = generatedOf({ type, typeName: false }, name, 0) ?? generatedOf({ type, typeName: false }, name, 1);
      if (made !== undefined) return { generated: made };
    }
    if (candidates.some((method) => reachability(method, file) === "unknown" || (method.modifiers.includes("private") && method.owner !== enclosingType(reference, file, project)))) return undefined;
    const reachable = candidates.filter((method) => reachability(method, file) === "reachable");
    return reachable.length === 1 ? { method: reachable[0]! } : { candidates: reachable };
  };

  const repositoryType = (name: Node, file: JavaFile, at: Node): TypeDecl | undefined => {
    const resolved = resolve(name, file, project, enclosingType(at, file, project), at);
    return resolved?.kind === "repository" && resolved.type !== undefined && (resolved.type.kind === "class" || resolved.type.kind === "interface" || isPlainEnum(resolved.type)) ? resolved.type : undefined;
  };

  /**
   * What a call of `name` with `invocation`'s arguments on a value of `type` is resolved to, among the members the call's
   * file reaches: the member whose stated parameter types equal the arguments' settled signature (JLS 15.12.2.5), else
   * the reachable members of the name, declared and inherited, must be one signature at the call's arity, so overload
   * resolution has one candidate; the type's own, else the nearest up its class chain, else the only one; else, on a
   * value of a concrete class of a closed hierarchy, the one member of the arity with a body (`concreteOverrider`). The
   * declarations of that arity it cannot single one out of are its answer when the selection settles none: every
   * repository declaration the call can run, so those of the types below join them when the call dispatches (`virtual`,
   * and no call through a type name), and there is no answer where a type below is not placed (`runnableAmong`). Under a
   * hierarchy only types outside the repository leave open, a class or an interface answers those declarations, none of
   * its own included where only the types below declare the name, and an interface called through its name answers none.
   * A member whose reach is unknown withholds the selection.
   */
  const memberOf = (receiver: OverloadReceiver, name: string, invocation: Node, file: JavaFile, caller: TypeDecl | undefined, typeName = false, virtual = true): { method: MethodDecl } | { candidates: readonly MethodDecl[]; open?: true } | undefined => {
    const { type } = receiver;
    if (isObjectMethod(name, argumentCount(invocation))) return typeName ? undefined : redeclaredObjectMethod(type, name, argumentCount(invocation));
    const above = declaredHierarchy(type);
    const named = above.types.flatMap((ancestor) => ancestor.methods.filter((method) => method.name === name));
    const runnable = (offered: readonly MethodDecl[]) => (virtual && !typeName ? runnableAmong(type, offered, name, argumentCount(invocation)) : { candidates: offered });
    if (hierarchyOpen(above, named)) {
      const selected = openMemberOf(receiver, above, named, invocation, file, caller, typeName);
      if (selected !== undefined && ("method" in selected || typeName)) return "method" in selected ? selected : { ...selected, open: true };
      if ((typeName && type.kind !== "class") || !openOnlyOutside(above) || named.some(hasVarargs)) return undefined;
      const offered = offeredAmong(type, named, invocation, file, caller);
      const runs = offered === undefined ? undefined : runnable(offered);
      return runs === undefined || runs.candidates.length === 0 ? undefined : { ...runs, open: true };
    }
    const selected = selectAmong(receiver, named, invocation, file, caller);
    if (selected === undefined || "method" in selected) return selected;
    const overrider = typeName ? undefined : concreteOverrider(type, above, named, invocation, file, caller);
    return overrider === undefined ? runnable(selected.candidates) : { method: overrider };
  };

  /**
   * The declaration of `toString()`, `hashCode()` or `equals(Object)` a call on a value of `type` binds to: the nearest up
   * its class chain, which overrides `Object`'s and every one an interface above states (JLS 8.4.8). None when its
   * hierarchy is open or states another method of the name and arity, an overload `Object`'s own stands beside; when only
   * an interface declares it, so the class inherits `Object`'s; and when a processor may add an override to a class
   * nearer to `type` or below it, which no declaration names.
   */
  const redeclaredObjectMethod = (type: TypeDecl, name: string, arity: number): { method: MethodDecl } | undefined => {
    const above = declaredHierarchy(type);
    if (type.kind === "interface" || hierarchyOpen(above, [])) return undefined;
    const isNamed = (method: MethodDecl): boolean => method.name === name && method.parameterTypes.length === arity;
    const named = above.types.flatMap((owner) => owner.methods.filter(isNamed));
    if (!named.every(statesObjectSignature)) return undefined;
    const chain = project.classChain(type);
    const nearest = chain.findIndex((owner) => named.some((method) => method.owner === owner));
    if (nearest < 0 || [...chain.slice(0, nearest), ...typesBelow(type)].some((owner) => mayGenerateObjectMethod(owner.node, name) && !owner.methods.some(isNamed))) return undefined;
    return { method: named.find((method) => method.owner === chain[nearest])! };
  };

  /** Whether a method has the signature of a public method of `Object` that a class may override. */
  const statesObjectSignature = (method: MethodDecl): boolean => {
    if (method.name !== "equals") return method.parameterTypes.length === 0;
    const parameter = method.node.childForFieldName("parameters")?.namedChildren.find((child) => child?.type === "formal_parameter")?.childForFieldName("type");
    const stated = method.parameterTypes.length !== 1 || parameter == null ? undefined : typing.writtenType(parameter, method.owner.file);
    return stated?.kind === "library" && stated.fqn === ROOT_CLASS;
  };

  /**
   * The one member of the name and arity a call on a value of the concrete class `type` binds to in a closed hierarchy:
   * the only method of the name and arity there with a body, declared by a class of `type`'s class chain, where every
   * other one is abstract. A class that is not abstract has no abstract member (JLS 8.1.1.1), so each abstract method of
   * the name and arity is overridden from `type` by a method of its name and arity that `type` declares or inherits from
   * its class chain (JLS 8.4.8, 8.4.8.1, 9.4.1), and in a closed hierarchy that is the concrete one; the class type then
   * has one member of the name and arity, and the call binds to it (JLS 15.12.2). None for an abstract class, a supertype
   * the sources leave unsettled, a `default` or `static` interface method, a `native` method, a second method with a body,
   * or a private or static one.
   */
  const concreteOverrider = (type: TypeDecl, above: ReturnType<JavaProject["hierarchy"]>, named: readonly MethodDecl[], invocation: Node, file: JavaFile, caller: TypeDecl | undefined): MethodDecl | undefined => {
    if (type.kind !== "class" || type.isAbstract || unsettledGaps(above).length > 0) return undefined;
    const isAbstract = (method: MethodDecl) => !method.hasBody && (method.owner.kind === "interface" || method.modifiers.includes("abstract"));
    const concrete = named.filter((method) => method.parameterTypes.length === argumentCount(invocation) && !isAbstract(method));
    const [only] = concrete;
    if (only === undefined || concrete.length > 1 || !only.hasBody || only.modifiers.includes("static") || only.modifiers.includes("private") || !project.classChain(type).includes(only.owner)) return undefined;
    return offeredAmong(type, named, invocation, file, caller)?.includes(only) === true ? only : undefined;
  };

  /**
   * What a call on a type whose hierarchy the sources leave open is resolved to, where the language rules out every
   * member an unread supertype may declare (ADR-0086): a call that writes no argument binds to the nearest declaration
   * without parameters up the class chain, which overrides that signature anywhere above it and is applicable before
   * variable arity is considered (JLS 8.4.8, 15.12.2.2); a call through the name of a class whose every unread supertype
   * is an interface names a static method, which no interface passes down (JLS 8.4.8, 15.12.3). The classes of a declared
   * hierarchy are its class chain: no interface extends a class.
   */
  const openMemberOf = (receiver: OverloadReceiver, above: ReturnType<JavaProject["hierarchy"]>, named: readonly MethodDecl[], invocation: Node, file: JavaFile, caller: TypeDecl | undefined, typeName: boolean): { method: MethodDecl } | { candidates: readonly MethodDecl[] } | undefined => {
    const declared = named.filter((method) => method.owner.kind === "class");
    if (argumentCount(invocation) === 0) return selectAmong(receiver, declared.filter((method) => method.parameterTypes.length === 0), invocation, file, caller);
    if (!typeName || unsettledGaps(above).some((gap) => !gap.isInterface) || declared.some(hasVarargs)) return undefined;
    return selectAmong(receiver, declared, invocation, file, caller);
  };

  /** The declarations of the call's arity the call's file reaches; none when one is a private member of another class or its reach is unknown. */
  const offeredAmong = (type: TypeDecl, named: readonly MethodDecl[], invocation: Node, file: JavaFile, caller: TypeDecl | undefined): readonly MethodDecl[] | undefined => {
    const candidates = named.filter((method) => method.parameterTypes.length === argumentCount(invocation) || hasVarargs(method));
    if (candidates.some((method) => method.modifiers.includes("private") && (method.owner !== type || method.owner !== caller))) return undefined;
    const reach = candidates.map((method) => reachability(method, file));
    if (reach.includes("unknown")) return undefined;
    return candidates.filter((_, index) => reach[index] === "reachable");
  };

  const selectAmong = (receiver: OverloadReceiver, named: readonly MethodDecl[], invocation: Node, file: JavaFile, caller: TypeDecl | undefined): { method: MethodDecl } | { candidates: readonly MethodDecl[] } | undefined => {
    const { type } = receiver;
    const reachable = offeredAmong(type, named, invocation, file, caller) ?? [];
    const [first] = reachable;
    if (first === undefined) return undefined;
    const selection = selectOverload(reachable, invocation, file, typing, receiver);
    if (selection.kind === "candidates") return { candidates: selection.methods };
    if (selection.kind === "none") return { candidates: reachable };
    for (const current of project.classChain(type)) {
      const own = selection.methods.find((method) => method.owner === current);
      if (own !== undefined) return { method: own };
    }
    return selection.methods.length === 1 ? { method: selection.methods[0]! } : { candidates: selection.methods };
  };

  /**
   * The constructor a `super(...)` or `this(...)` names: the one of the superclass, or of the class, with the call's
   * arity, a compact canonical constructor counting the record's components. None when the superclass is outside the
   * repository or the record's canonical constructor is implicit; `unproven` when the type declares no single
   * constructor of that arity.
   */
  const constructorOf = (invocation: Node, file: JavaFile): MethodDecl | "unproven" | undefined => {
    const type = thisType(invocation, file, project);
    const target = type === undefined ? undefined : invocation.childForFieldName("constructor")?.text === "super" ? project.classChain(type)[1] : type;
    if (target === undefined) return undefined;
    const arity = argumentCount(invocation);
    const candidates = target.constructors.filter((constructor) => constructorArity(constructor) === arity || hasVarargs(constructor));
    const selected = selectOverload(candidates, invocation, file, typing);
    if (selected.kind === "selected" && selected.methods.length === 1) return selected.methods[0];
    const implicitCanonical = target.node.type === "record_declaration" && arity === recordComponents(target.node) && candidates.length === 0;
    return implicitCanonical || (target.constructors.length === 0 && arity === 0) ? undefined : "unproven";
  };

  /**
   * What a construction of `type` with `arity` arguments runs where the language supplies its constructor: `generated` for
   * a record's canonical constructor that no source writes, which only assigns the components (JLS 8.10.4), and
   * `supplied`, at `type`'s place, for the default constructor of a class that writes none and holds no annotation by
   * which a processor may add one (JLS 8.8.9); none for any other construction. An abstract class is constructed only as
   * the superclass of a class body.
   */
  const suppliedConstruction = (type: TypeDecl, arity: number, asSuperclass = false): ReceiverMethod | undefined => {
    if (type.node.type === "record_declaration") return arity === recordComponents(type.node) && !type.constructors.some((constructor) => constructorArity(constructor) === arity) ? GENERATED : undefined;
    return type.node.type === "class_declaration" && (asSuperclass || !type.isAbstract) && arity === 0 && type.constructors.length === 0 && !mayGenerateConstructors(type.node) ? { kind: "supplied", ...typePlace(type) } : undefined;
  };

  /**
   * What `new T(...)` runs where the language or a library type supplies `T`'s constructor; none for a qualified creation
   * or any other type. A class body runs `T`'s constructor and then its own initializers (JLS 15.9.5, 12.5); one that
   * declares a method or a type holds code the construction does not run, which leaves none.
   */
  const creationOf = (creation: Node, file: JavaFile): ReceiverMethod | undefined => {
    const written = creation.childForFieldName("type");
    if (creation.children[0]?.type !== "new" || written === null) return undefined;
    const body = creation.namedChildren.find((child) => child?.type === "class_body");
    if (body != null && !body.namedChildren.every((member) => member !== null && INITIALIZER_MEMBERS.has(member.type))) return undefined;
    const typed = typing.writtenType(written, file);
    if (typed.kind === "library") return { kind: "outside", type: typed.fqn, module: packageOf(typed.fqn), exact: true };
    const type = repositoryType(written, file, written);
    return type === undefined ? undefined : suppliedConstruction(type, argumentCount(creation), body != null);
  };

  /** What `T::new` runs where `T` writes no constructor, so the language supplies its only one. */
  const suppliedReference = (reference: Node, file: JavaFile): ReceiverMethod | undefined => {
    const object = reference.namedChildren[0];
    if (!reference.children.some((child) => child?.type === "new") || object === undefined || object === null) return undefined;
    const typed = typing.writtenType(object, file);
    if (typed.kind === "library") return { kind: "outside", type: typed.fqn, module: packageOf(typed.fqn), exact: true };
    const type = repositoryType(object, file, object);
    if (type === undefined || type.constructors.length > 0) return undefined;
    return suppliedConstruction(type, type.node.type === "record_declaration" ? recordComponents(type.node) : 0);
  };

  /**
   * The direct superclass of the class `this` denotes at `node`: a class the sources declare, the qualified name of a type
   * outside the repository a written name resolves to, or the root class a class that names none extends (JLS 8.1.4); an
   * anonymous class extends the class it creates. None for a record, an enum, an enum constant's body, an anonymous class
   * of an interface, or a superclass the sources do not settle.
   */
  const superclassAt = (node: Node, file: JavaFile): { type: TypeDecl } | { outside: string } | undefined => {
    const holder = thisHolder(node);
    if (holder?.type !== "class_declaration" && holder?.type !== "object_creation_expression") return undefined;
    const written = holder.type === "object_creation_expression" ? holder.childForFieldName("type") : holder.childForFieldName("superclass")?.namedChildren[0];
    if (written === null || written === undefined) return holder.type === "class_declaration" ? { outside: ROOT_CLASS } : undefined;
    const head = written.type === "generic_type" ? written.namedChildren[0] : written;
    if (head === null || head === undefined) return undefined;
    const held = thisType(node, file, project);
    const scope = enclosingType(held === undefined ? head : (held.node.parent ?? held.node), file, project);
    const found = resolve(head, file, project, scope, head, true);
    if (found?.kind === "platform" || found?.kind === "library") return { outside: found.fqn };
    const outside = found === undefined ? onDemandOutside(typeNodeName(head).replace(/\s+/g, ""), { file, type: scope, at: head }, project)?.qualifiedName : undefined;
    if (outside !== undefined) return { outside };
    return found?.kind === "repository" && found.type?.kind === "class" && found.type.node.type === "class_declaration" ? { type: found.type } : undefined;
  };

  /** The outside class whose constructor `super(...)` runs: the superclass the class around it names; none for `this(...)`. */
  const outsideConstructorOf = (invocation: Node, file: JavaFile): ReceiverMethod | undefined => {
    const above = invocation.childForFieldName("constructor")?.text === "super" ? superclassAt(invocation, file) : undefined;
    return above === undefined || !("outside" in above) ? undefined : { kind: "outside", type: above.outside, module: packageOf(above.outside), exact: true };
  };

  /**
   * What `super.m(...)` runs (JLS 15.12.4.4): the member of the direct superclass the selection of a declared receiver
   * settles, or the outside receiver of a superclass outside the repository, both `exact`; `unproven` otherwise.
   */
  const superMethodOf = (invocation: Node, file: JavaFile): ReceiverMethod => {
    const name = invocation.childForFieldName("name")?.text;
    const above = name === undefined ? undefined : superclassAt(invocation, file);
    if (above === undefined || name === undefined) return UNPROVEN;
    if ("outside" in above) return { kind: "outside", type: above.outside, module: packageOf(above.outside), exact: true };
    const offered = memberOf({ type: above.type }, name, invocation, file, enclosingType(invocation, file, project), false, false);
    if (offered === undefined) return generated && generatedOf({ type: above.type, typeName: false }, name, argumentCount(invocation)) !== undefined ? GENERATED : UNPROVEN;
    return "method" in offered ? { ...placedAt(offered.method), exact: true } : { kind: "unproven", candidates: offered.candidates.map(placeOf).sort(byPlace), ...(offered.open === true ? { open: true as const } : {}) };
  };

  const shownHierarchies = new Map<TypeDecl, readonly TypeDecl[]>();
  const shownAbove = (type: TypeDecl): readonly TypeDecl[] => {
    let known = shownHierarchies.get(type);
    if (known === undefined) shownHierarchies.set(type, (known = project.hierarchy(type).types));
    return known;
  };
  /** The typing that reads as the sources show it what only a declaration they do not hold could change. */
  const shown = createExpressionTyping({
    project,
    shown: true,
    ...(libraries === undefined ? {} : { libraries }),
    above: shownAbove,
    ancestors: shownAbove,
    selected: (invocation, file) => settledMember(invocation, file),
  });
  const shownTypes = (type: JavaExpressionType): readonly TypeDecl[] => {
    const held = type.kind === "type-name" ? type.names : type;
    return held.kind === "repository" ? shownAbove(held.type) : [];
  };

  /** The types a call on `this`, `super` or nothing may name a member of: the classes around it, innermost first, up to the one that has a member of the name (JLS 15.12.1), then those a static import names it from. */
  const typesAround = (invocation: Node, file: JavaFile, name: string, object: Node | null): readonly MethodPlace[] => {
    const around: MethodPlace[] = [];
    for (let body = enclosingBody(invocation); body !== undefined; body = enclosingBody(body)) {
      const holder = body.parent;
      if (holder === null) break;
      const type = project.typesOf(file).find(({ node }) => node.id === holder.id);
      const above = type === undefined ? supertypesOf(holder).flatMap((written) => shownTypes(shown.writtenType(written, file))) : shownAbove(type);
      if (type === undefined) around.push({ file: file.path, start: holder.startPosition.row + 1, nameLine: body.startPosition.row + 1 });
      around.push(...above.map(typePlace));
      if (object !== null || (type === undefined && declaredMethods(body, name) > 0) || above.some((owner) => owner.methods.some((method) => method.name === name) || generatedMember(owner, project, name, argumentCount(invocation)) !== undefined)) return around;
    }
    const imported = [...file.staticImports.filter(({ member }) => member === name).map(({ className }) => className), ...file.staticOnDemandImports];
    return [...around, ...imported.flatMap((className) => project.typesDeclaring(className)).flatMap(shownAbove).map(typePlace)];
  };

  /**
   * The types whose member a call can run when its receiver's static type is proven: that type and those above it, and,
   * where the call dispatches, those below it with all theirs. None stated where a type above or below may be one of the
   * repository the reading does not place, where a method reference of the name may be the value, or where a bare call may
   * name a member of a class further out, which it does unless the class searched has one of the name.
   */
  const typesRunBy = (invocation: Node, file: JavaFile, name: string, object: Node | null): readonly TypeDecl[] | undefined => {
    const viaSuper = object?.type === "super";
    const superclass = viaSuper ? superclassAt(invocation, file) : undefined;
    const held = !viaSuper ? receiverOf(invocation, file) : superclass !== undefined && "type" in superclass ? { type: superclass.type, typeName: false } : undefined;
    if (held === undefined || held === "unproven" || ("builder" in held && held.builder === true)) return undefined;
    if (object === null && !hasMember(held.type, name, invocation)) return undefined;
    const below = viaSuper || held.typeName ? [] : typesBelow(held.type);
    const read = [held.type, ...below];
    if (!read.every((type) => openOnlyOutside(declaredHierarchy(type)))) return undefined;
    if (!viaSuper && !held.typeName && (read.some(hasUnplacedBelow) || below.some((type) => type.kind === "other" && !isPlainEnum(type)) || (read.some(mayBeFunctional) && isReferenced(name)))) return undefined;
    return [...new Set(read.flatMap((type) => declaredHierarchy(type).types))];
  };

  /** `ReceiverHolder` for a member call or a method reference and the type that starts at a place; unknown for any other form. */
  const holderOf = (invocation: Node, file: JavaFile, holder: ReceiverHolderSite["holder"]): ReceiverHolder["kind"] => {
    const reference = invocation.type === "method_reference";
    const object = reference ? invocation.namedChildren[0] ?? null : invocation.childForFieldName("object");
    const name = reference ? invocation.namedChildren.at(-1)?.text : invocation.childForFieldName("name")?.text;
    if (name === undefined || (!reference && invocation.type !== "method_invocation")) return "unknown";
    const isHolder = ({ file: path, start, nameLine }: MethodPlace): boolean => path === holder.file && start <= holder.line && holder.line <= nameLine;
    const stated = object === null || object.type === "this" || object.type === "super"
      ? typesAround(invocation, file, name, object)
      : shownTypes(TYPE_NAMES.has(object.type) ? shown.writtenType(object, file) : shown.receiverTypeOf(object, file)).map(typePlace);
    if (stated.some(isHolder)) return "stated";
    const runs = reference ? undefined : typesRunBy(invocation, file, name, object);
    return runs === undefined || runs.map(typePlace).some(isHolder) ? "unknown" : "excluded";
  };

  return {
    typing,
    holderOf,
    constructorOf,
    outsideConstructorOf,
    creationOf,
    superMethodOf,
    suppliedReference,
    outsideReferenceOf,
    referenceOf,
    /** Whether every supertype of the interface outside the sources is a Spring Data repository interface of the closed vocabulary. */
    isDataRepository: (type: TypeDecl): boolean => dataRepositoryHierarchy(type) !== undefined,
    hasDeclaredReceiver: (invocation: Node, file: JavaFile): boolean => receiverOf(invocation, file) !== undefined,
    outsideReceiverOf,
    /** The method the call names through its declared receiver and one settled signature; dispatch decides its body separately. */
    methodOf: (invocation: Node, file: JavaFile) => methodNamed(invocation, file),
    settledMember,
    /**
     * Whether the call's receiver is a value the call reads, whose class the call's own place does not state: a variable
     * (a parameter, a local or a field, `this.f` included), a member read through another value (`a.b`), or what another
     * call returns. A bare call, a call on `this` or `super`, and a call on a name that denotes a type are not.
     */
    holdsValue: (invocation: Node, file: JavaFile): boolean => {
      const object = invocation.childForFieldName("object");
      if (object === null) return false;
      if (object.type === "method_invocation" || object.type === "field_access") return true;
      if (object.type !== "identifier") return false;
      if (localBinding(object) !== undefined || fieldAround(object, file, project)) return true;
      const named = resolve(object, file, project, enclosingType(object, file, project), object);
      return named === undefined;
    },
  };
}

/** How many methods of the name a type body declares. */
function declaredMethods(body: Node, name: string): number {
  return body.namedChildren.filter((member) => member?.type === "method_declaration" && member.childForFieldName("name")?.text === name).length;
}

/** Whether a lexical type or its hierarchy declares, or may supply, a field of the name. */
function fieldAround(identifier: Node, file: JavaFile, project: JavaProject): boolean {
  for (let body = enclosingBody(identifier); body !== undefined; body = enclosingBody(body)) if (fieldsOf(body).some((declarator) => declarator.childForFieldName("name")?.text === identifier.text)) return true;
  const type = enclosingType(identifier, file, project);
  if (type === undefined) return false;
  const above = project.hierarchy(type);
  return above.gaps.length > 0 || above.types.some((owner) => {
    const body = owner.node.childForFieldName("body");
    return body !== null && fieldsOf(body).some((declarator) => declarator.childForFieldName("name")?.text === identifier.text);
  });
}

/** Method invocations by their member, `super(...)`/`this(...)` by their keyword and `new T(...)` by `T`'s simple name, at the place each starts. */
export function invocationsOf(root: Node): ReadonlyMap<string, readonly Node[]> {
  const found = new Map<string, Node[]>();
  const pending: Node[] = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (node.type === "method_invocation" || node.type === "explicit_constructor_invocation" || node.type === "method_reference" || node.type === "object_creation_expression") {
      const constructor = node.type === "method_reference" && node.children.some((child) => child?.type === "new");
      const member = node.type === "object_creation_expression" ? simpleTypeName(node.childForFieldName("type")) : node.type === "method_reference" ? (constructor ? simpleTypeName(node.namedChildren[0] ?? null) : node.namedChildren.at(-1)?.text) : node.type === "method_invocation" ? node.childForFieldName("name")?.text : node.childForFieldName("constructor")?.text;
      const key = callKey(node.startPosition.row + 1, node.startPosition.column + 1, member ?? "");
      found.set(key, [...(found.get(key) ?? []), node]);
    }
    for (const child of node.namedChildren) if (child !== null) pending.push(child);
  }
  return found;
}

/** The simple name a written type ends with, without its qualifier or type arguments. */
function simpleTypeName(type: Node | null): string | undefined {
  const named = type?.type === "generic_type" ? type.namedChildren[0] : type;
  return named?.text.split(".").at(-1);
}

/** The enum constant that starts at a site, when the site asks for the constructor of its enum, which the constant runs (JLS 8.9.1). */
function enumConstantAt(root: Node, { line, column, member }: ReceiverCallSite): Node | undefined {
  const point = { row: line - 1, column: column - 1 };
  let node = root.descendantForPosition(point);
  while (node !== null && node.type !== "enum_constant") node = node.parent;
  const starts = node?.startPosition.row === point.row && node.startPosition.column === point.column;
  return node !== null && starts && node.parent?.parent?.childForFieldName("name")?.text === member ? node : undefined;
}

function argumentCount(invocation: Node): number {
  return (invocation.childForFieldName("arguments")?.namedChildren ?? []).filter((argument) => argument !== null && !NOT_ARGUMENTS.has(argument.type)).length;
}

/** The arguments a constructor takes: a compact canonical one takes the record's components. */
function constructorArity(constructor: MethodDecl): number {
  return constructor.node.type === "compact_constructor_declaration" ? recordComponents(constructor.owner.node) : constructor.parameterTypes.length;
}

function recordComponents(record: Node): number {
  return (record.childForFieldName("parameters")?.namedChildren ?? []).filter((component) => component?.type === "formal_parameter").length;
}

/** How a file reaches a method (JLS 6.6): `unknown` when a protected member of another package depends on the receiver's type. */
type Reach = "reachable" | "hidden" | "unknown";

function reachability(method: MethodDecl, file: JavaFile): Reach {
  if (method.modifiers.some((modifier) => modifier === "public" || modifier === "private") || method.owner.kind === "interface" || method.owner.kind === "annotation") return "reachable";
  if (method.owner.file.packageName === file.packageName) return "reachable";
  return method.modifiers.includes("protected") ? "unknown" : "hidden";
}

/** A method the index places by its file and the lines from its first token to its name (a compact constructor's first line). */
export function placeOf(method: MethodDecl): MethodPlace {
  return { file: method.owner.file.path, start: method.node.startPosition.row + 1, nameLine: (method.node.childForFieldName("name") ?? method.node).startPosition.row + 1 };
}

/** A type by its file and the lines from its first token to its name. */
function typePlace(type: TypeDecl): MethodPlace {
  return { file: type.file.path, start: type.node.startPosition.row + 1, nameLine: (type.node.childForFieldName("name") ?? type.node).startPosition.row + 1 };
}

function placedAt(method: MethodDecl): Extract<ReceiverMethod, { kind: "method" }> {
  return { kind: "method", ...placeOf(method) };
}

/** The order a cut names candidates in: by file, then by the lines each declaration spans. */
function byPlace(first: MethodPlace, second: MethodPlace): number {
  return first.file < second.file ? -1 : first.file > second.file ? 1 : first.start - second.start || first.nameLine - second.nameLine;
}

export function hasVarargs(method: MethodDecl): boolean {
  return (method.node.childForFieldName("parameters")?.namedChildren ?? []).some((parameter) => parameter?.type === "spread_parameter");
}

function sameReading(first: ReceiverMethod, second: ReceiverMethod): boolean {
  return JSON.stringify(first) === JSON.stringify(second);
}

/**
 * The member calls of a file whose receiver one declaration types, by the call's place and member. They read the file's
 * own syntax tree alone, so a derived fact keeps them by the file's content.
 */
export function receiverBindingsOf(file: JavaFile, source: SourceFile | undefined, facts?: DerivedFacts, reading: keyof typeof BINDING_READINGS = "declared-fields"): ReadonlyMap<string, ReceiverBinding> {
  const { slot, options } = BINDING_READINGS[reading];
  const derive = (): ReceiverBinding[] => javaReceiverBindings(file.root, options);
  const bindings = facts === undefined || source === undefined ? derive() : facts.ofFile(slot, source, derive);
  return new Map(bindings.map((binding) => [callKey(binding.line, binding.column, binding.member), binding]));
}

/** The binding of the variable or field `invocation` is called on; none for a call on what another returns, which starts where the first call of its chain does. */
export function receiverBindingAt(bindings: ReadonlyMap<string, ReceiverBinding>, invocation: Node): ReceiverBinding | undefined {
  const object = invocation.childForFieldName("object");
  if (object === null || (object.type !== "identifier" && thisField(object) === undefined)) return undefined;
  return bindings.get(callKey(invocation.startPosition.row + 1, invocation.startPosition.column + 1, invocation.childForFieldName("name")?.text ?? ""));
}

export function callKey(line: number, column: number, member: string): string {
  return `${line}:${column}:${member}`;
}

function isPlainEnum(type: TypeDecl): boolean {
  return type.node.type === "enum_declaration" && !namedChildren(type.node.childForFieldName("body") ?? type.node).some((constant) => constant.type === "enum_constant" && constant.childForFieldName("body") !== null);
}
