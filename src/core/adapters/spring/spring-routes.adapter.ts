import type { LibrarySource } from "../../domain/topology/library-source.ts";
import type { Entrypoint } from "../../domain/entrypoints/entrypoint.ts";
import { sortFindings } from "../../domain/entrypoints/finding-order.ts";
import { httpRouteName, requestMethodOf, type RouteAccess, type AccessRule, type BasePath, type HttpMethod } from "../../domain/entrypoints/http-route.ts";
import { isJavaSource, isJvmTestFile } from "../../domain/languages/java.ts";
import { isSpringConfigFile, resourcesOfSource } from "../../domain/languages/spring-config.ts";
import { declarationSpan } from "../../domain/shared/fact.ts";
import type { Evidence, Finding } from "../../domain/shared/fact.ts";
import type { ContractOperation, ContractRoutes } from "../../ports/contract-routes.port.ts";
import type { DerivedFacts } from "../../ports/derived-facts.port.ts";
import type { EntrypointExtractor, EntrypointReading, SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { ParseHold } from "../../ports/parse-holds.port.ts";
import type { JavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { heldJavaProject, withJavaSources, type ParseJava, type UnparsedSource } from "./java-project.ts";
import { javaDeclarationIndex } from "./java-declaration-index.ts";
import { questions } from "./java-declaration-questions.ts";
import { delegateMethodsOf, sourceGeneratorIn } from "./api-delegates.ts";
import { basePathOf, configurationsOf, type Configuration } from "./application-config.ts";
import { spanOf, subjectOf, unknown, unknownAt, type MappedEntrypoint, type MappedRoute } from "./findings.ts";
import { foreignEndpointsOf } from "./foreign-endpoints.ts";
import { callbacksOfFile, mergeCallbacks, type FileCallbacks } from "./callbacks.ts";
import { pathVariableTypesOf } from "./route-parameter-types.ts";
import { variableOfSegment } from "../../domain/entrypoints/route-parameter.ts";
import { SPRING_INVOCATIONS } from "./spring-invocations.ts";
import { listenersOf, unreadBaseOf } from "./listeners.ts";
import { natsListenersOf } from "./nats-listeners.ts";
import { registeredJobsOf } from "./registered-jobs.ts";
import { basePathCallsIn, basePathSourcesOf, inPathOrder, pathPrefixCallsIn, pathPrefixSubclassesOf } from "./path-prefix.ts";
import {
  counterpart,
  createJavaProject,
  isLibraryPath,
  externalNames,
  scopeOf,
  type Expr,
  type Gap,
  type GapReason,
  type Hierarchy,
  type JavaFile,
  type JavaProject,
  type MethodDecl,
  type SupertypeGap,
  type TypeDecl,
} from "./java-symbols.ts";
import {
  annotationName,
  annotationUses,
  createSpringAnnotations,
  pathExpressions,
  isScannedBean,
  SPRING_BOOT_APPLICATION,
  type Attributes,
  type Mapping,
  type MappingLookup,
  type SpringAnnotations,
} from "./request-mapping.ts";
import { JavaValueEvaluator } from "./java-value-evaluator.ts";
import { compareText } from "../../domain/shared/code-node.ts";

const ROUTER_FUNCTIONS: readonly string[] = [
  "org.springframework.web.reactive.function.server.RouterFunction",
  "org.springframework.web.servlet.function.RouterFunction",
];

type Outcome<T> = { value: T } | { gap: GapReason };

interface Resolution<T> {
  values: T[];
  gaps: { expr: Expr; reason: GapReason }[];
}

interface Controller {
  type: TypeDecl;
  hierarchy: Hierarchy;
  classMapping: MappingLookup;
  /** What keeps every mapped handler from being read: the class mapping or the controller itself is not decided. */
  blocking: Gap | undefined;
  /** The class shows no stereotype, but something the sources do not show may give it one: only its mapped handlers are reported. */
  speculative: boolean;
  project: JavaProject;
  annotations: SpringAnnotations;
  /** The contract operations of the repository, by the method name a generated interface gives them. */
  operations: ContractIndex;
}

/** The operations of every contract document in the repository, by `operationId`; two documents may declare one name. */
interface ContractOperations {
  byOperationId: ReadonlyMap<string, readonly ContractOperation[]>;
  /** A document the reader could not parse, as the item that reports it. */
  faults: readonly Finding<never>[];
}

interface ContractIndex extends ContractOperations {
  /** The routes of a contract whose servers disagree on the path: their base path is not known. */
  undecided: WeakSet<object>;
}

const NO_CONTRACTS: ContractRoutes = { operations: () => [] };

function contractIndex(operations: readonly Finding<ContractOperation>[]): ContractOperations {
  const byOperationId = new Map<string, ContractOperation[]>();
  const faults: Finding<never>[] = [];
  for (const finding of operations) {
    if (finding.status === "unknown") {
      faults.push(finding);
      continue;
    }
    const { operationId } = finding.value;
    if (operationId === undefined) continue;
    const held = byOperationId.get(operationId);
    if (held === undefined) byOperationId.set(operationId, [finding.value]);
    else held.push(finding.value);
  }
  return { byOperationId, faults };
}

export function createSpringRoutesExtractor(parser: JavaParser, contracts: ContractRoutes = NO_CONTRACTS): EntrypointExtractor {
  return {
    extract: async (files, libraries = [], reading = {}) => {
      const javaLibraries = javaSourcesOf(libraries);
      const findings = reading.hold === undefined || javaLibraries.length > 0 ? extractRoutes(parser, files, libraries, contracts) : await extractHeld(parser, files, contracts, reading.hold, reading.facts);
      return { findings, readingCuts: [] };
    },
  };
}

const javaSourcesOf = <T extends { path: string }>(sources: readonly T[]): T[] => sources.filter((source) => isJavaSource(source.path) && !isJvmTestFile(source.path));

/** What the derivation of one Java file reads that is not the Java project: the configuration of the modules, the contract operations the repository holds and the source generator its build declares. */
interface RoutesEnvironment {
  configurations: (file: JavaFile) => Configuration;
  contracts: ContractOperations;
  operations: readonly Finding<ContractOperation>[];
  generator: Evidence | undefined;
  configurationFiles: readonly SourceFile[];
}

function environmentOf(files: readonly SourceFile[], contracts: ContractRoutes): RoutesEnvironment {
  const operations = contracts.operations(files);
  const configurationFiles = files.filter((file) => isSpringConfigFile(file.path));
  return { configurations: configurationsOf(configurationFiles), contracts: contractIndex(operations), operations, generator: sourceGeneratorIn(files), configurationFiles };
}

/** What one Java file contributes to the entrypoints of its project: plain data, which a read of the project merges. */
interface FileRoutes {
  types: Finding<MappedEntrypoint>[];
  /** The positions in `types` of the routes of a contract whose servers disagree on the path. */
  undecided: number[];
  listeners: Finding<MappedEntrypoint>[];
  pathPrefixCalls: Evidence[];
  pathPrefixSubclasses: Evidence[];
  basePathCalls: Evidence[];
  basePathSources: Evidence[];
  applicationResources: string[];
}

interface NatsView {
  project: JavaProject;
  text: JavaValueEvaluator;
}

/** The entrypoints of one Java file of `project`; a read of another file goes through the project's recorded questions (ADR-0116), and no state is shared with the derivation of another file. */
function routesOfFile(file: JavaFile, project: JavaProject, environment: RoutesEnvironment, view?: NatsView): FileRoutes {
  const annotations = createSpringAnnotations(project);
  const text = new JavaValueEvaluator(project, environment.configurations);
  const operations: ContractIndex = { ...environment.contracts, undecided: new WeakSet() };
  const types = project.typesOf(file);
  const found = types.flatMap((type) => guarded(() => findingsOfType(type, project, annotations, text, environment.generator, operations), () => unknown("unresolved", [spanOf(type.file.path, type.node)])));
  return {
    types: found,
    undecided: found.flatMap((finding, index) => (operations.undecided.has(finding) ? [index] : [])),
    listeners: natsListenersIn(file, view ?? { project, text }),
    pathPrefixCalls: pathPrefixCallsIn(file),
    pathPrefixSubclasses: pathPrefixSubclassesOf(types, project),
    basePathCalls: basePathCallsIn(file),
    basePathSources: basePathSourcesOf(types, annotations),
    applicationResources: applicationResourcesOf(types, annotations),
  };
}

interface RoutesReading {
  unparsed: Finding<never>[];
  unreadable: Finding<never>[];
  files: FileRoutes[];
}

/** The entrypoints of the sources: the reading of each file in order, then the base path of each route and the callbacks of each file. */
function mergeRoutes(sources: readonly SourceFile[], environment: RoutesEnvironment, reading: RoutesReading, callbacks: readonly FileCallbacks[]): Finding<Entrypoint>[] {
  const undecided = new WeakSet<object>();
  const findings: Finding<MappedEntrypoint>[] = [...reading.unparsed, ...environment.contracts.faults, ...reading.unreadable];
  for (const read of reading.files) {
    for (const index of read.undecided) undecided.add(read.types[index]!);
    findings.push(...read.types);
  }
  for (const read of reading.files) findings.push(...read.listeners);
  const prefixes = inPathOrder([...reading.files.flatMap((read) => read.pathPrefixCalls), ...reading.files.flatMap((read) => read.pathPrefixSubclasses)]);
  const basePaths = inPathOrder([...reading.files.flatMap((read) => read.basePathCalls), ...reading.files.flatMap((read) => read.basePathSources)]);
  const applications = new Set(reading.files.flatMap((read) => read.applicationResources));
  const entrypoints = sortFindings(withPathPrefixes(findings, prefixes));
  return sortFindings([...withBasePaths(entrypoints, sources, applications, basePaths, undecided), ...mergeCallbacks(callbacks, SPRING_INVOCATIONS.rows)]);
}

function routesOver(sources: readonly SourceFile[], parsed: readonly JavaFile[], unparsed: readonly UnparsedSource[], project: JavaProject, environment: RoutesEnvironment, view?: NatsView): Finding<Entrypoint>[] {
  const readable = parsed.filter((file) => !project.unreadable.includes(file));
  const reading: RoutesReading = {
    unparsed: unparsed.map(({ path, line }) => unreadable(path, line)),
    unreadable: project.unreadable.map((file) => unreadable(file.path, 1)),
    files: readable.map((file) => routesOfFile(file, project, environment, view)),
  };
  return mergeRoutes(sources, environment, reading, parsed.map((file) => callbacksOfFile(file, project, SPRING_INVOCATIONS, createSpringAnnotations(project))));
}

export function extractRoutes(parser: JavaParser, files: readonly SourceFile[], libraries: readonly LibrarySource[], contracts: ContractRoutes): readonly Finding<Entrypoint>[] {
  const environment = environmentOf(files, contracts);
  return withJavaSources(parser, (parse) => {
    const { files: parsed, unparsed } = parse(javaSourcesOf(files));
    const project = createJavaProject(parsed);
    const javaLibraries = javaSourcesOf(libraries);
    return routesOver(files, parsed, unparsed, project, environment, javaLibraries.length === 0 ? undefined : withLibraries(parsed, javaLibraries, environment, parse));
  });
}

interface HeldRoutes {
  project: JavaProject;
  parsed: JavaFile[];
  unparsed: readonly UnparsedSource[];
  files: ReadonlyMap<string, JavaFile>;
}

/** The entrypoints over the project the read's hold built once, each Java file kept by what it read when the read keeps facts. */
async function extractHeld(parser: JavaParser, files: readonly SourceFile[], contracts: ContractRoutes, hold: ParseHold, facts: DerivedFacts | undefined): Promise<Finding<Entrypoint>[]> {
  const environment = environmentOf(files, contracts);
  const sources = hold.keep(javaSourcesOf(files));
  let held: Promise<HeldRoutes> | undefined;
  const heldOver = () => (held ??= heldJavaProject(hold, () => Promise.resolve(parser), sources).then(({ project, files: parsed, unparsed }) => ({ project, parsed: parsed.map(({ file }) => file), unparsed, files: new Map(parsed.map(({ file }) => [file.path, file])) })));
  if (facts !== undefined) return keptByReads(parser, files, sources, environment, heldOver, facts);
  const { project, parsed, unparsed } = await heldOver();
  return routesOver(files, parsed, unparsed, project, environment);
}

const ROUTES_SLOT = "java-entrypoints";
const CALLBACKS_SLOT = "java-callbacks";

/** The entrypoints and the callbacks of each Java file, each kept by the questions its derivation asked of the declaration index and the answers it got (ADR-0117, ADR-0118). */
async function keptByReads(
  parser: JavaParser,
  files: readonly SourceFile[],
  sources: readonly SourceFile[],
  environment: RoutesEnvironment,
  heldOver: () => Promise<HeldRoutes>,
  facts: DerivedFacts,
): Promise<Finding<Entrypoint>[]> {
  const index = javaDeclarationIndex(facts, parser, sources, { generatesInterfaces: false, unreadJvm: false });
  const unread = index.unread();
  const unreadPaths = new Set(unread.map(({ path }) => path));
  const unparsedPaths = new Set(unread.filter(({ state }) => state.state === "unparsed" || state.state === "declarations-only").map(({ path }) => path));
  const environmentKey = facts.fingerprint({ configurations: environment.configurationFiles.map(({ path, content }) => [path, content]), operations: environment.operations, generator: environment.generator ?? null });
  const reading: RoutesReading = {
    unparsed: unread.flatMap(({ path, state }) => (state.state === "unparsed" || state.state === "declarations-only" ? [unreadable(path, state.line)] : [])),
    unreadable: unread.flatMap(({ path, state }) => (state.state === "unreadable" ? [unreadable(path, 1)] : [])),
    files: [],
  };
  for (const { path } of sources) {
    if (unreadPaths.has(path)) continue;
    const subject = { path, content: index.answer(questions.file(path)), environment: environmentKey };
    reading.files.push(await facts.ofReads(ROUTES_SLOT, subject, index, async (record) => {
      const { project, files: held } = await heldOver();
      return project.reading((question) => void record(question, index.answer(question)), () => routesOfFile(held.get(path)!, project, environment));
    }));
  }
  const callbacks: FileCallbacks[] = [];
  for (const { path } of sources) {
    if (unparsedPaths.has(path)) continue;
    const subject = { path, content: index.answer(questions.file(path)) };
    callbacks.push(await facts.ofReads(CALLBACKS_SLOT, subject, index, async (record) => {
      const { project, files: held } = await heldOver();
      return project.reading((question) => void record(question, index.answer(question)), () => callbacksOfFile(held.get(path)!, project, SPRING_INVOCATIONS, createSpringAnnotations(project)));
    }));
  }
  return mergeRoutes(files, environment, reading, callbacks);
}

function withLibraries(parsed: readonly JavaFile[], libraries: readonly LibrarySource[], environment: RoutesEnvironment, parse: ParseJava): NatsView {
  const foreign = parse(libraries).files;
  const project = createJavaProject([...parsed, ...foreign]);
  return { project, text: new JavaValueEvaluator(project, environment.configurations) };
}

/**
 * The NATS listeners of the classes of one file. With libraries, the classes are read over a project that also holds the
 * library sources, so a subscription a base class declares there is found; without, over the repository's own.
 */
function natsListenersIn(file: JavaFile, view: NatsView): Finding<MappedEntrypoint>[] {
  const annotations = createSpringAnnotations(view.project);
  return view.project
    .typesOf(file)
    .filter((type) => type.kind === "class" && !type.isAbstract && !isLibraryPath(type.file.path))
    .flatMap((type) =>
      guarded(
        () => {
          const subscribed = natsListenersOf(type, view.project, view.text);
          return subscribed.length > 0 ? subscribed : unreadBaseOf(type, view.project, annotations);
        },
        () => unknown("unresolved", [spanOf(type.file.path, type.node)]),
      ),
    );
}

function unreadable(path: string, line: number): Finding<never> {
  return { status: "unknown", reason: "source-unreadable", evidence: [{ path, line }] };
}

/** An unexpected throw while one construct is read (a source can nest it deeper than the stack) leaves that construct unknown, never the whole extraction. */
function guarded(attempt: () => Finding<MappedEntrypoint>[], fallback: () => Finding<MappedEntrypoint>): Finding<MappedEntrypoint>[] {
  try {
    return attempt();
  } catch {
    return [fallback()];
  }
}

function findingsOfType(type: TypeDecl, project: JavaProject, annotations: SpringAnnotations, text: JavaValueEvaluator, generator: Evidence | undefined, operations: ContractIndex): Finding<MappedEntrypoint>[] {
  const found: Finding<MappedEntrypoint>[] = [...routerFunctionsOf(type), ...foreignEndpointsOf(type, annotations)];
  if (type.kind !== "class" || type.isAbstract) return found;
  const controller = controllerOf(type, project, annotations, operations);
  if (controller !== undefined) found.push(...routesOf(controller));
  found.push(...delegateMethodsOf(type, project, annotations, generator, (name) => operations.byOperationId.has(name)));
  found.push(...listenersOf(type, project, annotations, isScannedBean(type, annotations)));
  found.push(...registeredJobsOf(type, project));
  return found;
}

/**
 * Each route gets the base path of the configuration of its handler's module when that module holds a Spring Boot
 * application; otherwise the module that serves it, and so its configuration, is not known. Code that may set a base
 * path leaves every base path unknown.
 */
function withBasePaths(
  findings: readonly Finding<MappedEntrypoint>[],
  files: readonly SourceFile[],
  applications: ReadonlySet<string>,
  inCode: readonly Evidence[],
  undecided: WeakSet<object>,
): Finding<Entrypoint>[] {
  const configs = files.filter((file) => isSpringConfigFile(file.path)).toSorted((a, b) => compareText(a.path, b.path));
  const byModule = new Map<string, Finding<BasePath>>();
  const basePathAt = (resources: string): Finding<BasePath> => {
    const known = byModule.get(resources) ?? basePathOf(configs.filter((file) => /^(config\/)?[^/]+$/.test(file.path.slice(resources.length)) && file.path.startsWith(resources)));
    byModule.set(resources, known);
    return known;
  };
  return findings.map((finding): Finding<Entrypoint> => {
    if (finding.status === "unknown") return finding;
    const { value } = finding;
    if (value.kind !== "http-route") return { ...finding, value };
    const resources = resourcesOfSource(value.handler.path);
    const basePath: Finding<BasePath> =
      undecided.has(finding) || resources === undefined || !applications.has(resources)
        ? { status: "unknown", reason: "unresolved", evidence: finding.evidence }
        : inCode.length > 0
          ? { status: "unknown", reason: "no-extractor", evidence: inCode }
          : basePathAt(resources);
    return { ...finding, value: { ...value, basePath } };
  });
}

/** The main resources of the module of each `@SpringBootApplication` class among `types`; a type whose annotations cannot be read declares none. */
function applicationResourcesOf(types: readonly TypeDecl[], annotations: SpringAnnotations): string[] {
  return types
    .filter((type) => {
      try {
        return annotationUses(type.node, scopeOf(type)).some((use) => annotations.keyOf(use) === SPRING_BOOT_APPLICATION);
      } catch {
        return false;
      }
    })
    .flatMap((type) => resourcesOfSource(type.file.path) ?? []);
}

/** Where a path prefix may be configured, no route is known: which routes it reaches depends on a predicate that is not evaluated. */
function withPathPrefixes(findings: readonly Finding<MappedEntrypoint>[], configurations: readonly Evidence[]): Finding<MappedEntrypoint>[] {
  if (configurations.length === 0) return [...findings];
  return findings.map((finding) => (finding.status === "complete" && finding.value.kind === "http-route" ? unknown("no-extractor", [...finding.evidence, ...configurations], subjectOf("http-route", finding.value.handler.symbol, undefined)) : finding));
}

/**
 * Spring serves a class when its type hierarchy carries a controller stereotype (`isHandler` expects a type-level
 * `@Controller`; a class mapping alone does not make a handler). A class that shows none is still reported when
 * something the sources do not give may supply one.
 */
function controllerOf(type: TypeDecl, project: JavaProject, annotations: SpringAnnotations, operations: ContractIndex): Controller | undefined {
  const hierarchy = project.hierarchy(type);
  const uses = hierarchy.types.map((member) => annotationUses(member.node, scopeOf(member)));
  const lookups = uses.map((own) => annotations.mappingIn(own));
  const classMapping = firstLookup(lookups);
  const stereotypes = uses.map((own) => annotations.stereotypeIn(own));
  const stereotype = stereotypes.find((candidate) => candidate === "controller") ?? stereotypes.find((candidate) => candidate !== "none") ?? "none";
  const controller = { type, hierarchy, classMapping, project, annotations, operations };
  const ambiguousSupertype = gapOf(hierarchy.gaps.find((gap) => gap.kind === "ambiguous"), "unresolved");
  if (stereotype === "controller") {
    const mappedAt = lookups.findIndex((lookup) => lookup !== undefined);
    const absentBeforeMapping = hierarchy.gaps.find((gap) => gap.kind === "missing" && (mappedAt === -1 || gap.before <= mappedAt));
    const blocking =
      ambiguousSupertype ??
      (classMapping !== undefined && "gap" in classMapping ? classMapping.gap : undefined) ??
      gapOf(absentBeforeMapping, "no-extractor") ??
      (isScannedBean(type, annotations) ? undefined : { reason: "no-extractor" as const, file: type.file, node: type.node });
    return { ...controller, blocking, speculative: false };
  }
  if (stereotype !== "none") {
    const [reason, use] = "ambiguous" in stereotype ? (["unresolved", stereotype.ambiguous] as const) : (["no-extractor", stereotype.unmodelled] as const);
    return { ...controller, blocking: { reason, file: use.scope.file, node: use.node, raisedBy: annotationName(use, annotations) }, speculative: false };
  }
  const library = uses.map((own) => annotations.libraryAnnotationIn(own)).find((use) => use !== undefined);
  const blocking =
    ambiguousSupertype ??
    (library && { reason: "no-extractor" as const, file: library.scope.file, node: library.node, raisedBy: annotationName(library, annotations) }) ??
    gapOf(hierarchy.gaps.find((gap) => gap.kind === "missing"), "no-extractor");
  return blocking === undefined ? undefined : { ...controller, blocking, speculative: true };
}

function gapOf(gap: SupertypeGap | undefined, reason: GapReason): Gap | undefined {
  return gap && { reason, file: gap.file, node: gap.node, raisedBy: gap.name };
}

function firstLookup(lookups: readonly MappingLookup[]): MappingLookup {
  return lookups.find((lookup) => lookup !== undefined);
}

function routesOf(controller: Controller): Finding<MappedRoute>[] {
  const { type, project, annotations } = controller;
  const { handlers, undecided } = handlerCandidates(project.classChain(type), controller.hierarchy);
  const served = handlers.flatMap((method) => findingsOfHandler(controller, method));
  if (controller.speculative) return served;
  const classLibrary = controller.classMapping === undefined ? annotations.libraryAnnotationIn(annotationUses(type.node, scopeOf(type))) : undefined;
  const missing = controller.hierarchy.gaps.filter((gap) => gap.kind === "missing");
  return [
    ...(classLibrary === undefined ? [] : [unknown("no-extractor", [spanOf(type.file.path, classLibrary.node)], subjectOf("http-route", type.qualifiedName, annotationName(classLibrary, annotations)))]),
    ...(contractCoversOverrides(controller, handlers, missing) ? [] : missing.map((gap) => unknown("no-extractor", [spanOf(gap.file.path, gap.node)], subjectOf("http-route", type.qualifiedName, gap.name)))),
    ...undecided.map((method) => unknownAt(method, { reason: "unresolved", file: method.owner.file, node: method.node }, "http-route")),
    ...served,
  ];
}

/**
 * A single interface the sources do not give, on a class with no mapping of its own, is fully read by a contract document
 * when that contract names every method the class overrides: the contract is the interface's source, so nothing of it is
 * left unknown. Two absent supertypes, a class mapping or an override no operation names leave the item in place.
 */
function contractCoversOverrides(controller: Controller, handlers: readonly MethodDecl[], missing: readonly SupertypeGap[]): boolean {
  if (controller.classMapping !== undefined || missing.length !== 1 || missing[0]?.isInterface !== true) return false;
  const overriding = handlers.filter((method) => method.overrides);
  return (
    overriding.length > 0 &&
    overriding.every((method) => {
      const join = contractJoin(controller, method);
      return join !== undefined && "finding" in join && mappingOfMethod(method, controller.project, controller.annotations) === undefined;
    })
  );
}

/** The methods that serve a request: those of the class chain that no nearer class overrides, and the default methods of its interfaces that nothing overrides. */
function handlerCandidates(chain: readonly TypeDecl[], hierarchy: Hierarchy): { handlers: MethodDecl[]; undecided: MethodDecl[] } {
  const handlers: MethodDecl[] = [];
  const undecided: MethodDecl[] = [];
  const classify = (method: MethodDecl, nearer: readonly TypeDecl[]): void => {
    for (const type of nearer) {
      const match = counterpart(type, method);
      if (match === "ambiguous") return void undecided.push(method);
      if (match !== undefined) return;
    }
    handlers.push(method);
  };
  chain.forEach((owner, index) => owner.methods.filter((method) => method.hasBody).forEach((method) => classify(method, chain.slice(0, index))));
  hierarchy.types.forEach((owner, index) => {
    const nearer = [...chain, ...hierarchy.types.slice(0, index).filter((type) => !chain.includes(type))];
    owner.methods.filter((method) => method.hasBody && method.modifiers.includes("default")).forEach((method) => classify(method, nearer));
  });
  return { handlers, undecided };
}

function findingsOfHandler(controller: Controller, method: MethodDecl): Finding<MappedRoute>[] {
  try {
    return readHandler(controller, method);
  } catch {
    return [unknownAt(method, { reason: "unresolved", file: method.owner.file, node: method.node }, "http-route")];
  }
}

function accessOf(method: MethodDecl, controller: TypeDecl, annotations: SpringAnnotations, project: JavaProject): RouteAccess {
  const types = new Set(SPRING_INVOCATIONS.rows.flatMap((row) => row.by === "annotation" && row.invocation === "access-rule" ? [row.type] : []));
  const rules: AccessRule[] = [];
  const read = (node: MethodDecl | TypeDecl, on: AccessRule["on"]): void => {
    for (const use of annotationUses(node.node, scopeOf("owner" in node ? node.owner : node))) {
      const annotation = annotations.keyOf(use);
      if (annotation === undefined || !types.has(annotation)) continue;
      const values = (use.attributes.get("value") ?? []).map((expression) => project.evaluate(expression));
      rules.push({ annotation, on, values: values.some((value) => "gap" in value) ? "unread" : values.flatMap((value) => "value" in value ? [value.value] : []) });
    }
  };
  read(method, "method");
  for (const type of project.classChain(controller)) read(type, "class");
  rules.sort((a, b) => (a.on === b.on ? 0 : a.on === "method" ? -1 : 1) || compareText(a.annotation, b.annotation) || compareText(JSON.stringify(a.values), JSON.stringify(b.values)));
  return { read: ["handler-annotations"], unread: ["request-filters"], rules };
}

function readHandler(controller: Controller, method: MethodDecl): Finding<MappedRoute>[] {
  const lookup = mappingOfMethod(method, controller.project, controller.annotations);
  if (lookup === undefined) {
    const joined = controller.speculative ? undefined : contractJoin(controller, method);
    if (joined !== undefined) return ["finding" in joined ? joined.finding : joined.ambiguous];
    const gap = controller.speculative ? undefined : unmappedGap(controller, method);
    return gap === undefined ? [] : [unknownAt(method, gap, "http-route")];
  }
  if ("gap" in lookup) return [unknownAt(method, lookup.gap, "http-route")];
  if (controller.blocking !== undefined) return [unknownAt(method, controller.blocking, "http-route")];
  const classMapping = controller.classMapping !== undefined && "mapping" in controller.classMapping ? controller.classMapping.mapping : undefined;
  return routesOfHandler(method, lookup.mapping, classMapping, controller.project).map((finding) => finding.status === "complete" ? { ...finding, value: { ...finding.value, access: accessOf(method, controller.type, controller.annotations, controller.project) } } : finding);
}

/**
 * A handler a contract document names: an `@Override` method of a controller that implements an interface the sources do
 * not give, joined to the contract's operation by `operationId` (RFC-0007 row S5). A name two operations of the repository
 * declare picks neither.
 */
function contractJoin(controller: Controller, method: MethodDecl): { operation: ContractOperation; finding: Finding<MappedRoute> } | { ambiguous: Finding<never> } | undefined {
  if (!method.overrides || !controller.hierarchy.gaps.some((gap) => gap.kind === "missing" && gap.isInterface)) return undefined;
  const candidates = controller.operations.byOperationId.get(method.name);
  if (candidates === undefined) return undefined;
  const span = spanOf(method.owner.file.path, method.node);
  if (candidates.length > 1) return { ambiguous: unknown("unresolved", [span, ...candidates.map((operation) => ({ path: operation.document, line: operation.line }))], subjectOf("http-route", `${method.owner.qualifiedName}.${method.name}`, undefined)) };
  const [operation] = candidates;
  if (operation === undefined) return undefined;
  const path = operation.basePath === undefined || operation.basePath === "" ? operation.path : joinPath(operation.basePath, operation.path);
  const variables = new Set(path.split("/").flatMap((segment) => variableOfSegment(segment) ?? []));
  const parameterTypes = pathVariableTypesOf(method, controller.project, variables);
  const finding: Finding<MappedRoute> = {
    status: "complete",
    value: {
      kind: "http-route",
      name: httpRouteName({ method: operation.method, path }),
      access: accessOf(method, controller.type, controller.annotations, controller.project),
      method: operation.method,
      path,
      handler: { path: span.path, symbol: `${method.owner.qualifiedName}.${method.name}`, line: span.line, ...declarationSpan(span.line, span.endLine) },
      ...(parameterTypes === undefined ? {} : { parameterTypes }),
    },
    evidence: [span, { path: operation.document, line: operation.line }],
  };
  if (operation.basePath === undefined) controller.operations.undecided.add(finding);
  return { operation, finding };
}

/** A method with no mapping of its own that may still be one: it carries a library annotation, or overrides a method of a supertype the sources do not give. */
function unmappedGap(controller: Controller, method: MethodDecl): Gap | undefined {
  const library = controller.annotations.libraryAnnotationIn(annotationUses(method.node, scopeOf(method.owner)));
  if (library !== undefined) return { reason: "no-extractor", file: library.scope.file, node: library.node, raisedBy: annotationName(library, controller.annotations) };
  if (!method.overrides) return undefined;
  const ambiguous = controller.hierarchy.gaps.find((gap) => gap.kind === "ambiguous");
  const missing = controller.hierarchy.gaps.find((gap) => gap.kind === "missing");
  return gapOf(ambiguous, "unresolved") ?? gapOf(missing, "no-extractor");
}

function mappingOfMethod(method: MethodDecl, project: JavaProject, annotations: SpringAnnotations): MappingLookup {
  for (const type of project.hierarchy(method.owner).types) {
    const declaration = type === method.owner ? method : counterpart(type, method);
    if (declaration === "ambiguous") return { gap: { reason: "unresolved", file: method.owner.file, node: method.node } };
    const found = declaration && annotations.mappingIn(annotationUses(declaration.node, scopeOf(declaration.owner)));
    if (found !== undefined) return found;
  }
  return undefined;
}

function routerFunctionsOf(type: TypeDecl): Finding<MappedRoute>[] {
  return type.methods
    .flatMap((method) => {
      const routerFunction = routerFunctionOf(method);
      return routerFunction === undefined ? [] : [unknown("no-extractor", [spanOf(type.file.path, method.node)], subjectOf("http-route", `${type.qualifiedName}.${method.name}`, routerFunction))];
    });
}

function routerFunctionOf(method: MethodDecl): string | undefined {
  const returnType = method.node.childForFieldName("type");
  const name = (returnType?.type === "generic_type" ? returnType.namedChildren[0] : returnType)?.text;
  return name === undefined ? undefined : externalNames(name, method.owner.file, false).find((candidate) => ROUTER_FUNCTIONS.includes(candidate));
}

function routesOfHandler(handler: MethodDecl, mapping: Mapping, classMapping: Mapping | undefined, project: JavaProject): Finding<MappedRoute>[] {
  const span = spanOf(handler.owner.file.path, handler.node);
  const classAttributes: Attributes = classMapping?.attributes ?? new Map();
  const prefixes = resolveStrings(pathExpressions(classAttributes), project);
  const paths = resolveStrings(pathExpressions(mapping.attributes), project);
  const methods = resolveMethods([classMapping, mapping]);
  const versions = resolveVersion(mapping.attributes.get("version") ?? classAttributes.get("version"), project);

  const parameterTypes = pathVariableTypesOf(handler, project);
  const routes: Finding<MappedRoute>[] = [];
  for (const prefix of prefixes.values) {
    for (const path of paths.values) {
      for (const method of methods.values) {
        for (const version of versions.values) {
          const routePath = joinPath(prefix, path);
          routes.push({
            status: "complete",
            value: {
              kind: "http-route",
              name: httpRouteName({ method, path: routePath, ...(version === undefined ? {} : { version }) }),
              method,
              path: routePath,
              ...(version === undefined ? {} : { version }),
              handler: { path: span.path, symbol: `${handler.owner.qualifiedName}.${handler.name}`, line: span.line, ...declarationSpan(span.line, span.endLine) },
              ...(parameterTypes === undefined ? {} : { parameterTypes }),
            },
            evidence: [span],
          });
        }
      }
    }
  }
  const unresolved = [...prefixes.gaps, ...paths.gaps, ...methods.gaps, ...versions.gaps];
  return [...routes, ...unresolved.map(({ expr, reason }) => unknown(reason, [span, spanOf(expr.scope.file.path, expr.node)], subjectOf("http-route", `${handler.owner.qualifiedName}.${handler.name}`, undefined)))];
}

function resolveStrings(exprs: readonly Expr[] | undefined, project: JavaProject): Resolution<string> {
  if (exprs === undefined || exprs.length === 0) return { values: [""], gaps: [] };
  return partition(exprs, (expr) => project.evaluate(expr));
}

function resolveVersion(exprs: readonly Expr[] | undefined, project: JavaProject): Resolution<string | undefined> {
  return exprs === undefined || exprs.length === 0 ? { values: [undefined], gaps: [] } : partition(exprs, (expr) => project.evaluate(expr));
}

/** The methods of the class mapping and of the handler are combined; none named at all serves any method. */
function resolveMethods(mappings: readonly (Mapping | undefined)[]): Resolution<HttpMethod> {
  const values = new Set<HttpMethod>();
  const gaps: Resolution<HttpMethod>["gaps"] = [];
  for (const mapping of mappings) {
    if (mapping === undefined) continue;
    if (mapping.verb !== undefined) values.add(mapping.verb);
    const resolution = partition(mapping.attributes.get("method") ?? [], mappedMethod);
    resolution.values.forEach((value) => values.add(value));
    gaps.push(...resolution.gaps);
  }
  if (values.size === 0 && gaps.length === 0) values.add("ANY");
  return { values: [...values], gaps };
}

function mappedMethod(expr: Expr): Outcome<HttpMethod> {
  const name = expr.node.type === "identifier" || expr.node.type === "field_access" ? (expr.node.text.split(".").pop() ?? "") : "";
  const method = requestMethodOf(name);
  return method === undefined ? { gap: "unresolved" } : { value: method };
}

function partition<T>(exprs: readonly Expr[], resolve: (expr: Expr) => Outcome<T>): Resolution<T> {
  const resolution: Resolution<T> = { values: [], gaps: [] };
  for (const expr of exprs) {
    const outcome = resolve(expr);
    if ("gap" in outcome) resolution.gaps.push({ expr, reason: outcome.gap });
    else resolution.values.push(outcome.value);
  }
  return resolution;
}

function joinPath(prefix: string, path: string): string {
  const joined = prefix === "" || path === "" ? prefix + path : `${prefix.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
  return joined.startsWith("/") ? joined : `/${joined}`;
}
