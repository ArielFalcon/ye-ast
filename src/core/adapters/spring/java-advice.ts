import type { Node } from "web-tree-sitter";
import { placeAt } from "../../domain/impact/impact-cuts.ts";
import { type AdviceRuns, type InvocationRow } from "../../ports/framework-invocations.port.ts";
import type { ImportOrigins, AdviceAt, AdvisedSite, UnprovenCause } from "../../ports/import-origins.port.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { ParseHold } from "../../ports/parse-holds.port.ts";
import type { JavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { isUncoveredJvmSource } from "../../domain/languages/path-class.ts";
import type { Hierarchy, Superclass } from "./java-hierarchy-types.ts";
import { declarationsProject, heldJavaProject, withJavaSources, type UnparsedSource } from "./java-project.ts";
import { createJavaProject, modifierWords, namedChildren, qualifiedTypeName, scopeOf, writtenSimpleName, type JavaFile, type JavaProject, type MethodDecl, type ProjectBuild, type TypeDecl } from "./java-symbols.ts";
import { annotationUseOf, CONTROLLERS, createSpringAnnotations, isScannedBean, SCANNED_STEREOTYPES } from "./request-mapping.ts";
import { SPRING_INVOCATIONS } from "./spring-invocations.ts";

export type Selection = "selects" | "may" | "no";

/**
 * The execution a pointcut is asked about. By default the body of `method` runs, so the questions a pointcut puts to the
 * code are read from the type that declares it. `generated`: a class made at run time implements `method`.
 * `undecided`: dispatch has not named the body, which any of these types may declare.
 */
interface JoinPoint {
  method: MethodDecl;
  hierarchy: Hierarchy;
  project: JavaProject;
  generated?: true;
  undecided?: { types: readonly TypeDecl[]; outside: boolean };
}
type JoinPoints = (at: JoinPoint) => Selection;
type TypeTest = (type: TypeDecl, at: JoinPoint) => Selection;
export interface Advice { runs: AdviceRuns; place: string; method: MethodDecl; aspect: TypeDecl; annotation: Node; select(target: MethodDecl, hierarchy: Hierarchy): Selection; mayJoin(call: JoinPoint): boolean }
export interface UnreadAdvice { runs: AdviceRuns; place: string; method: MethodDecl }
/** `unread`: the advice whose pointcut does not parse or decides nothing for any join point. */
export interface AspectReading { advice: readonly Advice[]; unread: readonly UnreadAdvice[]; escapes: readonly string[] }
const simpleTypeName = (type: string): string => type.split(".").at(-1)!;
const annotationSimpleName = (annotation: Node): string => writtenSimpleName((annotation.childForFieldName("name") ?? annotation).text);
const causeAt = (file: string, node: Node): string => placeAt(file, node.startPosition.row + 1, "advice");

/** Every repository type below `type`, through any number of supertypes. */
export function belowOf(type: TypeDecl, hierarchy: Pick<Hierarchy, "subtypes">): ReadonlySet<TypeDecl> {
  const below = new Set<TypeDecl>();
  for (let frontier = [type]; frontier.length > 0; ) {
    frontier = frontier.flatMap((current) => hierarchy.subtypes.get(current) ?? []).filter((next) => next !== type && !below.has(next));
    for (const next of frontier) below.add(next);
  }
  return below;
}

/** The type and every repository type above it. */
export function ancestorsOf(type: TypeDecl, hierarchy: Pick<Hierarchy, "supertypes">): TypeDecl[] {
  const above = new Set<TypeDecl>([type]);
  for (const current of above) for (const parent of hierarchy.supertypes.get(current) ?? []) above.add(parent);
  return [...above];
}

/** The join point of a call whose body dispatch has not named: any type below the method's owner, or above one of those, may declare it. */
export function advisedCallOf(method: MethodDecl, hierarchy: Hierarchy, project: JavaProject): JoinPoint {
  const types = [...new Set([method.owner, ...belowOf(method.owner, hierarchy)].flatMap((type) => ancestorsOf(type, hierarchy)))];
  return { method, hierarchy, project, undecided: { types, outside: types.some((type) => hierarchy.outside.has(type)) } };
}

/** Whether a body of the repository runs for `method` itself, rather than for a method that implements it. */
function runsItself(method: MethodDecl): boolean {
  return method.hasBody || method.modifiers.includes("native");
}

/** Whether a class the sources write below the method's owner implements it, whichever class declares the body. */
function implementedInSources(method: MethodDecl, hierarchy: Hierarchy): boolean {
  const closure = new Set([method.owner, ...belowOf(method.owner, hierarchy)]);
  return [...closure].some((type) => type.kind === "other" || (type.kind === "class" && !type.isAbstract)) || hierarchy.unplaced.some(({ types }) => types.some((type) => closure.has(type)));
}

/**
 * Whether an advice may run at the method itself: a method whose own body runs, or one no class of the sources
 * implements, which a class made at run time does. An implemented one leaves the join point to its implementations.
 */
export function isJoinPoint(method: MethodDecl, hierarchy: Hierarchy): boolean {
  return runsItself(method) || !implementedInSources(method, hierarchy);
}

/** The aspects of a project, and its hierarchy, read when a selection asks it. */
export interface AdviceReading { aspects: AspectReading; hierarchy(): Hierarchy }
const adviceReadings = new WeakMap<JavaProject, AdviceReading>();

/** The advice reading of the files a project was built over, one for the advice capability and the relations of a read. */
export function adviceReadingOf(files: readonly JavaFile[], project: JavaProject, readHierarchy: (files: readonly JavaFile[], project: JavaProject) => Hierarchy): AdviceReading {
  let reading = adviceReadings.get(project);
  if (reading === undefined) {
    let hierarchy: Hierarchy | undefined;
    reading = { aspects: readAspects(files, project, SPRING_INVOCATIONS.rows), hierarchy: () => (hierarchy ??= readHierarchy(files, project)) };
    adviceReadings.set(project, reading);
  }
  return reading;
}

export function readAspects(files: readonly JavaFile[], project: JavaProject, rows: readonly InvocationRow[]): AspectReading {
  const advice: Advice[] = [];
  const unread: UnreadAdvice[] = [];
  const escapes: string[] = [];
  const aspects = new Map(rows.flatMap((row) => row.by === "aspect" ? [[simpleTypeName(row.type), row.type] as const] : []));
  const kinds = new Map(rows.flatMap((row) => row.by === "advice" ? [[simpleTypeName(row.type), row] as const] : []));
  const introductions = new Set(rows.filter((row) => row.by === "introduction").map((row) => simpleTypeName(row.type)));
  const pointcuts = new Set(rows.filter((row) => row.by === "pointcut").map((row) => simpleTypeName(row.type)));
  const annotations = createSpringAnnotations(project);
  const byNode = new Map(project.types.map((type) => [type.node.id, type]));
  for (const file of files) {
    const pending: Node[] = [file.root];
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      if ((node.type === "annotation" || node.type === "marker_annotation") && aspects.has(annotationSimpleName(node))) {
        const declaration = node.parent?.parent;
        const aspect = declaration === undefined || declaration === null ? undefined : byNode.get(declaration.id);
        const body = declaration?.type === "class_declaration" ? declaration.childForFieldName("body") : null;
        if (aspect === undefined || body == null) escapes.push(causeAt(file.path, node));
        else {
          const aspectBound = annotations.keyOf(annotationUseOf(node, scopeOf(aspect))) === aspects.get(annotationSimpleName(node));
          let escape: string | undefined;
          for (const member of body.namedChildren) {
            for (const annotated of annotationsOf(member)) {
              const name = annotationSimpleName(annotated);
              const place = causeAt(file.path, annotated);
              if (introductions.has(name)) { escape ??= place; continue; }
              const kind = kinds.get(name);
              const method = aspect.methods.find((candidate) => candidate.node.id === member.id);
              if (kind === undefined || method === undefined) continue;
              const { runs } = kind;
              const adviceBound = annotations.keyOf(annotationUseOf(annotated, scopeOf(aspect))) === kind.type;
              const pointcut = pointcutOf(annotated, method, project, pointcuts);
              if (pointcut === UNDECIDED) { unread.push({ runs, place, method }); if (runs === "around") escape ??= place; continue; }
              const bean = isScannedBean(aspect, annotations);
              advice.push({ runs, place, method, aspect, annotation: annotated,
                select: (target, hierarchy) => {
                  const generated = !runsItself(target);
                  const selection = pointcut({ method: target, hierarchy, project, ...(generated ? { generated } : {}) });
                  return selection === "selects" && (generated || !aspectBound || !adviceBound || !bean || target.modifiers.some((modifier) => ["private", "static", "final"].includes(modifier))) ? "may" : selection;
                },
                mayJoin: (call) => pointcut(call) !== "no",
              });
            }
          }
          if (escape !== undefined) escapes.push(escape);
        }
      }
      for (const child of node.namedChildren) if (child !== null) pending.push(child);
    }
  }
  return { advice, unread, escapes };
}

function annotationsOf(declaration: Node | null): Node[] {
  const modifiers = declaration?.namedChildren.find((child) => child?.type === "modifiers");
  return (modifiers?.namedChildren ?? []).filter((child): child is Node => child?.type === "marker_annotation" || child?.type === "annotation");
}

/**
 * The pointcut an annotation of `method` states as a constant string, its `pointcut` or its `value`, with the pointcuts it
 * names read where they are declared. A text that is not constant or does not parse decides nothing, and neither does a
 * name that is missing, overloaded or part of a cycle (`naming`).
 */
function pointcutOf(annotation: Node, method: MethodDecl, project: JavaProject, pointcuts: ReadonlySet<string>, naming: ReadonlySet<MethodDecl> = new Set()): JoinPoints {
  const { attributes } = annotationUseOf(annotation, scopeOf(method.owner));
  const [text, ...rest] = attributes.get("pointcut") ?? attributes.get("value") ?? [];
  const evaluated = text === undefined || rest.length > 0 ? undefined : project.evaluate(text);
  if (evaluated === undefined || !("value" in evaluated)) return UNDECIDED;
  return parsePointcut(evaluated.value, method, project, (name) => {
    const cut = name.lastIndexOf(".");
    const holder = cut < 0 ? method.owner : project.lookupType(name.slice(0, cut), scopeOf(method.owner));
    for (const type of typeof holder === "object" ? project.hierarchy(holder).types : []) {
      const [named, ...overloads] = type.methods.flatMap((candidate) => candidate.name !== name.slice(cut + 1) ? [] : annotationsOf(candidate.node).filter((each) => pointcuts.has(annotationSimpleName(each))).map((each) => ({ annotation: each, method: candidate })));
      if (named !== undefined) return overloads.length > 0 || naming.has(named.method) ? UNDECIDED : pointcutOf(named.annotation, named.method, project, pointcuts, new Set(naming).add(named.method));
    }
    return UNDECIDED;
  });
}

/** A pointcut that decides nothing for any join point: only another part of the expression can tell one method from another. */
const UNDECIDED: JoinPoints = () => "may";
const ANY_TYPE: TypeTest = () => "may";

const all = (values: readonly Selection[]): Selection => values.includes("no") ? "no" : values.every((value) => value === "selects") ? "selects" : "may";
const any = (values: readonly Selection[], open = false): Selection => values.includes("selects") ? "selects" : !open && values.every((value) => value === "no") ? "no" : "may";
/** The answer for the one of several cases that holds, which is not known. */
const oneOf = (values: readonly Selection[], open = false): Selection => open || values.length === 0 ? "may" : values.every((value) => value === values[0]) ? values[0]! : "may";
const opposite = (value: Selection): Selection => value === "selects" ? "no" : value === "no" ? "selects" : "may";

/**
 * A pointcut's text as a test of join points; `named` reads the pointcuts it names. The words `and`, `or` and `not`
 * stand for the operators, as Spring reads them.
 */
function parsePointcut(written: string, method: MethodDecl, project: JavaProject, named: (name: string) => JoinPoints): JoinPoints {
  const text = written.replace(/\sand\s/g, " && ").replace(/\sor\s/g, " || ").replace(/(^|\s)not\s/g, "$1! ");
  let at = 0;
  const skip = (): void => { while (/\s/.test(text[at] ?? "")) at++; };
  const take = (token: string): boolean => {
    skip();
    if (!text.startsWith(token, at)) return false;
    at += token.length;
    return true;
  };
  const joined = (operator: string, part: () => JoinPoints | undefined, undecided: (parts: readonly JoinPoints[]) => boolean, combine: (values: readonly Selection[]) => Selection) => (): JoinPoints | undefined => {
    const parts: JoinPoints[] = [];
    do {
      const read = part();
      if (read === undefined) return undefined;
      parts.push(read);
    } while (take(operator));
    return undecided(parts) ? UNDECIDED : (point) => combine(parts.map((each) => each(point)));
  };
  const primary = (): JoinPoints | undefined => {
    if (take("!")) {
      const negated = primary();
      return negated === undefined || negated === UNDECIDED ? negated : (point) => opposite(negated(point));
    }
    if (take("(")) {
      const inner = either();
      return inner !== undefined && take(")") ? inner : undefined;
    }
    skip();
    const name = /^@?[A-Za-z_$][\w$]*(?:\.[\w$]+)*/.exec(text.slice(at))?.[0];
    if (name === undefined) return undefined;
    at += name.length;
    if (!take("(")) return undefined;
    const start = at;
    for (let depth = 1; depth > 0; at++) {
      if (at >= text.length) return undefined;
      if (text[at] === "(") depth++;
      else if (text[at] === ")") depth--;
    }
    const argument = text.slice(start, at - 1).trim();
    if (UNMODELLED_DESIGNATORS.has(name)) return UNDECIDED;
    return Object.hasOwn(DESIGNATORS, name) ? DESIGNATORS[name]!(argument, method, project) : name.startsWith("@") ? undefined : named(name);
  };
  const both = joined("&&", primary, (parts) => parts.every((part) => part === UNDECIDED), all);
  const either = joined("||", both, (parts) => parts.includes(UNDECIDED), any);
  const joinPoints = either();
  skip();
  return at === text.length && joinPoints !== undefined ? joinPoints : UNDECIDED;
}

/** Designators of the pointcut language whose selection depends on what the sources do not state, or that select no method execution a proxy sees. */
const UNMODELLED_DESIGNATORS: ReadonlySet<string> = new Set(["this", "@this", "bean", "call", "get", "set", "handler", "initialization", "preinitialization", "staticinitialization", "adviceexecution", "withincode", "@withincode", "cflow", "cflowbelow", "if"]);

/** What each modelled designator selects, from its argument and the method whose annotation states it (RFC-0045 R4). */
const DESIGNATORS: Readonly<Record<string, (argument: string, method: MethodDecl, project: JavaProject) => JoinPoints | undefined>> = {
  execution: executionOf,
  within: withinOf,
  "@within": (argument, method, project) => overTypes(annotatedType(boundType(argument, method, project), project), (test) => (at) => any(declaringTypes(at).map((type) => test(type, at)))),
  "@annotation": (argument, method, project) => annotatedMethod(boundType(argument, method, project)),
  target: (argument, method, project) => overTypes(typeTest(`${boundType(argument, method, project)}+`, project), (test) => (at) => overInstances(at, test)),
  "@target": (argument, method, project) => overTypes(annotatedType(boundType(argument, method, project), project), (test) => (at) => overInstances(at, test)),
  args: argumentsOf,
  "@args": argumentsOf,
};

function overTypes(test: TypeTest, points: (test: TypeTest) => JoinPoints): JoinPoints {
  return test === ANY_TYPE ? UNDECIDED : points(test);
}

/** The types one of which declares the body. */
function declaringTypes(at: JoinPoint): readonly TypeDecl[] {
  return at.undecided?.types ?? [at.method.owner];
}

/** What `test` answers for the class of the instance the body runs on. */
function overInstances(at: JoinPoint, test: TypeTest): Selection {
  if (at.undecided !== undefined) return any(at.undecided.types.map((type) => test(type, at)), at.undecided.outside);
  const types = [at.method.owner, ...belowOf(at.method.owner, at.hierarchy)];
  return oneOf(types.filter((type) => type.kind !== "interface" && !type.isAbstract).map((type) => test(type, at)), at.generated === true || types.some((type) => at.hierarchy.unsettled.has(type.name)));
}

/** The type an advice or pointcut parameter of that name declares, qualified when the sources settle it; any other text as written. */
function boundType(written: string, method: MethodDecl, project: JavaProject): string {
  const parameters = method.node.childForFieldName("parameters");
  const parameter = parameters === null ? undefined : namedChildren(parameters).find((candidate) => candidate.childForFieldName("name")?.text === written);
  const type = parameter?.childForFieldName("type")?.text.replace(/<.*>/s, "").replace(/\s+/g, "");
  return type === undefined ? written : qualifiedTypeName(type, scopeOf(method.owner), project) ?? type;
}

/** `within(<type pattern>)` or `within(@<annotation> <type pattern>)`: the type that declares the body, or one written around it. */
function withinOf(argument: string, _method: MethodDecl, project: JavaProject): JoinPoints {
  const [, annotation, pattern = argument] = /^@([\w$.]+)\s+(\S+)$/.exec(argument) ?? [];
  const annotated = annotation === undefined ? undefined : annotatedType(annotation, project);
  const named = typeTest(pattern, project);
  if (named === ANY_TYPE && (annotated === undefined || annotated === ANY_TYPE)) return UNDECIDED;
  return (at) => {
    /** A class made at run time is written in no package of the sources, except beside an interface that is not public. */
    if (at.generated === true && annotated === undefined && modifierWords(at.method.owner.node).includes("public")) return "no";
    return any(declaringTypes(at).flatMap(enclosingTypes).map((type) => all([...(annotated === undefined ? [] : [annotated(type, at)]), named(type, at)])));
  };
}

function enclosingTypes(type: TypeDecl): TypeDecl[] {
  const types: TypeDecl[] = [];
  for (let current: TypeDecl | undefined = type; current !== undefined; current = current.outer) types.push(current);
  return types;
}

/** Whether a declaration of `owner` carries the annotation of that name; `selects` needs both names qualified. */
function annotatedWith(declaration: Node, owner: TypeDecl, annotation: string, project: JavaProject): Selection {
  return any(annotationsOf(declaration).filter((node) => annotationSimpleName(node) === simpleTypeName(annotation)).map((node) => {
    const resolved = qualifiedTypeName((node.childForFieldName("name") ?? node).text, scopeOf(owner), project);
    return resolved === undefined || !annotation.includes(".") ? "may" : resolved === annotation ? "selects" : "no";
  }));
}

function annotatedMethod(annotation: string): JoinPoints {
  if (!TYPE_NAME.test(annotation)) return UNDECIDED;
  return (at) => any((at.undecided === undefined ? [at.method] : at.undecided.types.flatMap((type) => type.methods.filter(({ name }) => name === at.method.name))).map((method) => annotatedWith(method.node, method.owner, annotation, at.project)));
}

/** A written type name: Java's convention tells it from a parameter no declaration binds. */
const TYPE_NAME = /^(?:[\w$]+\.)*[A-Z][\w$]*$/;
/** The stereotypes a class does not take from its superclass (`isScannedBean`). */
const OWN_ONLY: ReadonlySet<string> = new Set([...SCANNED_STEREOTYPES, ...CONTROLLERS]);

/** Whether a type carries the annotation itself or, when the annotation's declaration says so, inherits it from a superclass. */
function annotatedType(annotation: string, project: JavaProject): TypeTest {
  if (!TYPE_NAME.test(annotation)) return ANY_TYPE;
  const declarations = project.typesDeclaring(annotation);
  const inherits = declarations.length > 0 ? declarations.some((type) => annotationsOf(type.node).some((node) => annotationSimpleName(node) === "Inherited")) : !OWN_ONLY.has(annotation);
  return (type, at) => {
    if (at.undecided?.outside) return "may";
    let answer = annotatedWith(type.node, type, annotation, at.project);
    for (let above: Superclass = inherits ? at.hierarchy.superclasses.get(type) ?? "none" : "none"; answer === "no" && above !== "none"; above = at.hierarchy.superclasses.get(above) ?? "none") {
      if (above === "outside") return "may";
      answer = annotatedWith(above.node, above, annotation, at.project);
      if (answer !== "no" && declarations.length === 0) return "may";
    }
    return answer;
  };
}

/** A type name pattern: `*`, a simple name, a qualified name with `*` and `..`, or one of those with `+`; any other form is possible. */
function typeTest(pattern: string, project: JavaProject): TypeTest {
  if (pattern === "*") return () => "selects";
  if (pattern.endsWith("+")) {
    const name = pattern.slice(0, -1);
    const base = typeTest(name, project);
    if (base === ANY_TYPE) return ANY_TYPE;
    const declared = project.typesDeclaring(name).length > 0;
    return (type, at) => {
      const types = ancestorsOf(type, at.hierarchy);
      return any(types.map((above) => base(above, at)), types.some((above) => declared ? at.hierarchy.unsettledSupertypes.has(above) : at.hierarchy.outside.has(above)));
    };
  }
  if (/^[\w$*]+$/.test(pattern)) {
    const name = globOf(pattern);
    return (type) => name.test(type.name) ? "may" : "no";
  }
  if (!QUALIFIED_PATTERN.test(pattern)) return ANY_TYPE;
  const name = globOf(pattern);
  return (type) => name.test(type.fqn) ? "selects" : "no";
}

const QUALIFIED_PATTERN = /^[\w$*]+(?:\.\.?[\w$*]+)+$/;

/** `*` stands for any characters but a dot, `..` for any run of packages, and `$` for the dot before a nested type. */
function globOf(pattern: string): RegExp {
  const words = pattern.replaceAll("$", ".").split("..").map((part) => part.split("*").map((text) => text.replaceAll(".", "\\.")).join("[^.]*"));
  return new RegExp(`^${words.join("(?:\\.[^.]+)*\\.")}$`);
}

/**
 * `execution([@<annotation>] [modifiers] <return> [<declaring type pattern>.]<name pattern>(<parameters>) [throws ...])`.
 * The declaring type is the one that declares the body or a supertype of it. Modifiers, a return type and a `throws`
 * clause are not compared, so they leave the selection possible; a constructor is no method.
 */
function executionOf(argument: string, _method: MethodDecl, project: JavaProject): JoinPoints | undefined {
  const [, head, written, thrown] = /^([^()]*)\((.*)\)\s*(throws\s.*)?$/s.exec(argument) ?? [];
  const parameters = written === undefined ? undefined : patternsOf(written);
  if (head === undefined || parameters === undefined) return UNDECIDED;
  const words = head.trim().split(/\s+/);
  const named = words.pop()!;
  const cut = named.lastIndexOf(".");
  if (named.slice(cut + 1) === "new") return () => "no";
  if (words.length === 0) return undefined;
  if (!/^[\w$*]+$/.test(named.slice(cut + 1))) return UNDECIDED;
  const name = globOf(named.slice(cut + 1));
  const annotations = words.filter((word) => word.startsWith("@")).map((word) => annotatedMethod(word.slice(1)));
  const compared: Selection = thrown === undefined && words.filter((word) => !word.startsWith("@")).join(" ") === "*" ? "selects" : "may";
  const declaring = cut < 0 ? "*" : named.slice(0, cut).endsWith(".") ? `${named.slice(0, cut)}.*` : named.slice(0, cut);
  const declares = typeTest(declaring, project);
  const inherits = typeTest(declaring.endsWith("+") || declaring === "*" ? declaring : `${declaring}+`, project);
  return (at) => {
    if (!name.test(at.method.name)) return "no";
    const own = declares(at.method.owner, at);
    const declared = own === "selects" ? own : at.undecided === undefined ? inherits(at.method.owner, at) : any(at.undecided.types.map((type) => declares(type, at)), at.undecided.outside);
    return all([compared, declared === "selects" && own !== "selects" ? "may" : declared, sequenceOf(parameters, at.method.parameterTypes.length, (pattern, index) => parameterOf(pattern, index, at)), ...annotations.map((annotated) => annotated(at))]);
  };
}

/** The patterns a list writes between its own commas; none when a bracket is not closed inside the list. */
function patternsOf(written: string): readonly string[] | undefined {
  const patterns = [""];
  let depth = 0;
  for (const character of written) {
    if (character === "(" || character === "<") depth++;
    if (character === ")" || character === ">") depth--;
    if (depth < 0) return undefined;
    if (character === "," && depth === 0) patterns.push("");
    else patterns.push(patterns.pop()! + character);
  }
  if (depth !== 0) return undefined;
  return written.trim() === "" ? [] : patterns.map((pattern) => pattern.trim());
}

/** Whether `count` parameters fit the patterns in order, `..` standing for any number of them. */
function sequenceOf(patterns: readonly string[], count: number, fits: (pattern: string, index: number) => Selection): Selection {
  const from = (pattern: number, index: number): Selection => {
    if (pattern === patterns.length) return index === count ? "selects" : "no";
    if (patterns[pattern] === "..") return any(Array.from({ length: count - index + 1 }, (_, skipped) => from(pattern + 1, index + skipped)));
    return index === count ? "no" : all([fits(patterns[pattern]!, index), from(pattern + 1, index + 1)]);
  };
  return from(0, 0);
}

/** `args(...)`: the number of arguments is the method's; what each holds is known only at run time. */
function argumentsOf(argument: string): JoinPoints {
  const patterns = patternsOf(argument);
  return patterns === undefined ? UNDECIDED : (at) => sequenceOf(patterns, at.method.parameterTypes.length, (pattern) => pattern === "*" ? "selects" : "may");
}

/** A parameter pattern against the parameter's written type: an import does not rename a type, so two simple names that differ are two types. */
function parameterOf(pattern: string, index: number, { method, hierarchy }: JoinPoint): Selection {
  if (pattern === "*") return "selects";
  const [, name, dimensions] = /^([\w$.*]+)(?:<.*>)?((?:\[\])*)$/.exec(pattern) ?? [];
  const written = method.parameterTypes[index]!.replace(/(\[\])+$/, "");
  if (name === undefined || method.typeVariables.has(written)) return "may";
  if (!globOf(name.split(/[.$]/).at(-1)!).test(written)) return "no";
  const settled = hierarchy.members.signatureIn(method.owner, method)?.[index];
  if (settled === undefined || "variable" in settled || settled.name.startsWith("context:")) return "may";
  if (settled.dimensions !== dimensions!.length / 2) return "no";
  if (QUALIFIED_PATTERN.test(name) && !globOf(name).test(settled.name)) return "no";
  const settles = QUALIFIED_PATTERN.test(name) || [name, `java.lang.${name}`].includes(settled.name);
  return settles && !pattern.includes("<") ? "selects" : "may";
}

export function createJavaAdvice(parser: () => Promise<JavaParser>, sources: readonly SourceFile[], paths: readonly string[], hold: ParseHold | undefined, build: ProjectBuild, readHierarchy: (files: readonly JavaFile[], project: JavaProject) => Hierarchy): NonNullable<ImportOrigins["advice"]> {
  const uncovered = paths.filter(isUncoveredJvmSource);
  return async (sites, signal) => {
    if (sites.length === 0) return [];
    const java = await parser();
    const answers = (files: readonly JavaFile[], project: JavaProject, unparsed: readonly UnparsedSource[]): AdviceAt[] => {
      const { aspects, hierarchy } = adviceReadingOf(files, project, readHierarchy);
      const read = new Set(files.map(({ path }) => path));
      const unread = [
        ...unparsed.filter(({ path }) => !read.has(path)).map(({ path, line }): UnprovenCause => ({ kind: "unparsed-source", path, line, reach: "repository" })),
        ...uncovered.map((path): UnprovenCause => ({ kind: "unread-source", path, line: 1, reach: "repository" })),
        ...project.unreadable.map(({ path }): UnprovenCause => ({ kind: "unreadable-declaration", path, line: 1, reach: "repository" })),
      ];
      const none = aspects.advice.length === 0 && aspects.unread.length === 0;
      const causes = none ? unread.filter(({ path }) => mayHoldAspect(sources.find((source) => source.path === path))) : unread;
      const nothing: AdviceAt = { kind: "read", undecided: [], unread: [], ...(causes.length === 0 ? {} : { causes }) };
      if (none) return sites.map(() => nothing);
      return sites.map((site: AdvisedSite): AdviceAt => {
        if (signal?.aborted) return { kind: "unknown" };
        const types = project.types.filter((type) => type.file.path === site.file);
        const at = ({ name, node }: MethodDecl): boolean => name === site.name && node.startPosition.row + 1 <= site.line && site.line <= (node.childForFieldName("name") ?? node).startPosition.row + 1;
        const method = types.flatMap((type) => type.methods).find(at);
        if (method === undefined) return causes.some(({ path }) => path === site.file) || types.some((type) => type.constructors.some(at)) ? nothing : { kind: "unknown" };
        if (!isJoinPoint(method, hierarchy())) return nothing;
        return { ...nothing, undecided: aspects.advice.filter((item) => item.select(method, hierarchy()) !== "no").map(({ place }) => place).sort(), unread: aspects.unread.map(({ place }) => place).sort() };
      });
    };
    if (hold !== undefined) {
      const held = await heldJavaProject(hold, () => Promise.resolve(java), sources, [], build);
      return answers([...held.files.map(({ file }) => file), ...held.declared], held.declarations, held.unparsed);
    }
    return withJavaSources(java, (parse) => {
      const parsed = parse(sources);
      return answers([...parsed.files, ...parsed.declared], declarationsProject(parsed, createJavaProject(parsed.files, build), build), parsed.unparsed);
    });
  };
}

const ASPECT_NAMES: readonly string[] = SPRING_INVOCATIONS.rows.flatMap((row) => row.by === "aspect" ? [simpleTypeName(row.type)] : []);

/** Whether a source no reader read may hold an aspect: one whose text is not at hand, or that writes the annotation's name. */
function mayHoldAspect(source: SourceFile | undefined): boolean {
  return source === undefined || ASPECT_NAMES.some((name) => new RegExp(`\\b${name}\\b`).test(source.content));
}
