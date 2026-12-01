import type { Node } from "web-tree-sitter";
import { placeAt } from "../../domain/impact/impact-cuts.ts";
import { type AdviceRuns, type InvocationRow } from "../../ports/framework-invocations.port.ts";
import type { ImportOrigins, AdviceAt, AdvisedSite } from "../../ports/import-origins.port.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { ParseHold } from "../../ports/parse-holds.port.ts";
import type { LibraryReading } from "../../ports/library-signatures.port.ts";
import type { JavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { isUncoveredJvmSource } from "../../domain/languages/path-class.ts";
import type { Hierarchy } from "./java-hierarchy-types.ts";
import { heldJavaProject, withJavaSources } from "./java-project.ts";
import { createJavaProject, qualifiedTypeName, scopeOf, type JavaFile, type JavaProject, type MethodDecl, type ProjectBuild, type TypeDecl } from "./java-symbols.ts";
import { annotationUseOf, createSpringAnnotations, isScannedBean } from "./request-mapping.ts";
import { SPRING_INVOCATIONS } from "./spring-invocations.ts";

export type Selection = "selects" | "may" | "no";
interface AdvisedCall { method: MethodDecl; types: readonly TypeDecl[]; outside: boolean; hierarchy: Hierarchy; project: JavaProject }
type JoinPoints = (call: AdvisedCall) => Selection;
export interface Advice { runs: AdviceRuns; place: string; method: MethodDecl; aspect: TypeDecl; annotation: Node; select(body: MethodDecl, hierarchy: Hierarchy): Selection; mayJoin(call: AdvisedCall): boolean }
export interface UnreadAdvice { runs: AdviceRuns; place: string; method: MethodDecl }
export interface AspectReading { advice: readonly Advice[]; unread: readonly UnreadAdvice[]; escapes: readonly string[] }
const simpleName = (node: Node): string => node.text.replace(/\s+/g, "").split(".").at(-1) ?? "";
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

export function advisedCallOf(method: MethodDecl, hierarchy: Hierarchy, project: JavaProject): AdvisedCall {
  const types = new Set([method.owner, ...belowOf(method.owner, hierarchy)]);
  for (let frontier = [...types]; frontier.length > 0;) {
    frontier = frontier.flatMap((type) => hierarchy.supertypes.get(type) ?? []).filter((above) => !types.has(above));
    for (const above of frontier) types.add(above);
  }
  return { method, types: [...types], outside: [...types].some((type) => hierarchy.outside.has(type)), hierarchy, project };
}

export function readAspects(files: readonly JavaFile[], project: JavaProject, rows: readonly InvocationRow[]): AspectReading {
  const advice: Advice[] = [];
  const unread: UnreadAdvice[] = [];
  const escapes: string[] = [];
  const aspects = new Map(rows.flatMap((row) => row.by === "aspect" ? [[row.type.split(".").at(-1)!, row.type] as const] : []));
  const kinds = new Map(rows.flatMap((row) => row.by === "advice" ? [[row.type.split(".").at(-1)!, row] as const] : []));
  const introductions = new Set(rows.filter((row) => row.by === "introduction").map((row) => row.type.split(".").at(-1)));
  const annotations = createSpringAnnotations(project);
  const byNode = new Map(project.types.map((type) => [type.node.id, type]));
  for (const file of files) {
    const pending: Node[] = [file.root];
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      if ((node.type === "annotation" || node.type === "marker_annotation") && aspects.has(simpleName(node.childForFieldName("name") ?? node))) {
        const declaration = node.parent?.parent;
        const aspect = declaration === undefined || declaration === null ? undefined : byNode.get(declaration.id);
        const body = declaration?.type === "class_declaration" ? declaration.childForFieldName("body") : null;
        if (aspect === undefined || body == null) escapes.push(causeAt(file.path, node));
        else {
          const aspectBound = annotations.keyOf(annotationUseOf(node, scopeOf(aspect))) === aspects.get(simpleName(node.childForFieldName("name") ?? node));
          let escape: string | undefined;
          for (const member of body.namedChildren) {
            for (const annotated of annotationsOf(member)) {
              const name = simpleName(annotated.childForFieldName("name") ?? annotated);
              const place = causeAt(file.path, annotated);
              if (introductions.has(name)) { escape ??= place; continue; }
              const kind = kinds.get(name);
              const method = aspect.methods.find((candidate) => candidate.node.id === member.id);
              if (kind === undefined || method === undefined) continue;
              const { runs } = kind;
              const adviceBound = annotations.keyOf(annotationUseOf(annotated, scopeOf(aspect))) === kind.type;
              const text = pointcutText(annotated);
              const pointcut = text === undefined ? undefined : parsePointcut(text);
              if (pointcut === undefined) { unread.push({ runs, place, method }); if (runs === "around") escape ??= place; continue; }
              const bean = isScannedBean(aspect, annotations);
              advice.push({ runs, place, method, aspect, annotation: annotated,
                select: (target, hierarchy) => {
                  const selection = pointcut(advisedCallOf(target, hierarchy, project));
                  return selection === "selects" && (!aspectBound || !adviceBound || !bean || target.modifiers.some((modifier) => ["private", "static", "final"].includes(modifier))) ? "may" : selection;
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

/** The pointcut an advice annotation states as one plain string literal, its sole argument or its `value` or `pointcut` element. */
function pointcutText(annotation: Node): string | undefined {
  const values = (annotation.childForFieldName("arguments")?.namedChildren ?? []).flatMap((argument) => {
    if (argument === null) return [];
    if (argument.type !== "element_value_pair") return [argument];
    const key = argument.childForFieldName("key")?.text;
    return key === "value" || key === "pointcut" ? [argument.childForFieldName("value")] : [];
  });
  const [literal] = values;
  return values.length === 1 && literal?.type === "string_literal" && !literal.text.includes("\\") ? literal.text.slice(1, -1) : undefined;
}

/** A pointcut of the closed subset as a test; `undefined` for any other designator, a negation or a named pointcut. */
function parsePointcut(text: string): JoinPoints | undefined {
  let at = 0;
  const skip = (): void => { while (/\s/.test(text[at] ?? "")) at++; };
  const take = (...tokens: string[]): boolean => {
    skip();
    const token = tokens.find((candidate) => text.startsWith(candidate, at));
    if (token === undefined) return false;
    at += token.length;
    return true;
  };
  const either = (): JoinPoints | undefined => {
    const parts: JoinPoints[] = [];
    do {
      const part = both();
      if (part === undefined) return undefined;
      parts.push(part);
    } while (take("||"));
    return (call) => { const values = parts.map((part) => part(call)); return values.includes("selects") ? "selects" : values.every((value) => value === "no") ? "no" : "may"; };
  };
  const both = (): JoinPoints | undefined => {
    const parts: JoinPoints[] = [];
    do {
      const part = primary();
      if (part === undefined) return undefined;
      parts.push(part);
    } while (take("&&"));
    return (call) => { const values = parts.map((part) => part(call)); return values.includes("no") ? "no" : values.every((value) => value === "selects") ? "selects" : "may"; };
  };
  const primary = (): JoinPoints | undefined => {
    if (take("(")) {
      const inner = either();
      return inner !== undefined && take(")") ? inner : undefined;
    }
    skip();
    const designator = /^@?[A-Za-z]+/.exec(text.slice(at))?.[0];
    if (designator === undefined) return undefined;
    at += designator.length;
    if (!take("(")) return undefined;
    const start = at;
    for (let depth = 1; depth > 0; at++) {
      if (at >= text.length) return undefined;
      if (text[at] === "(") depth++;
      else if (text[at] === ")") depth--;
    }
    return designatorOf(designator, text.slice(start, at - 1).trim());
  };
  const joinPoints = either();
  skip();
  return at === text.length ? joinPoints : undefined;
}

function verdict(may: boolean, proven: boolean): Selection { return !may ? "no" : proven ? "selects" : "may"; }
function qualifiedAnnotation(node: Node, written: string, owner: TypeDecl, project: JavaProject): boolean {
  return written.includes(".") && annotationsOf(node).some((annotation) => qualifiedTypeName((annotation.childForFieldName("name") ?? annotation).text, scopeOf(owner), project) === written);
}
function designatorOf(designator: string, argument: string): JoinPoints | undefined {
  if (designator === "within") {
    const annotation = /^@(\S+)\s+\*$/.exec(argument)?.[1];
    if (annotation !== undefined) return annotationName(annotation, (name) => (call) => verdict(call.outside || call.types.some((type) => annotatedWith(type.node, name)), belowOf(call.method.owner, call.hierarchy).size === 0 && qualifiedAnnotation(call.method.owner.node, annotation, call.method.owner, call.project)));
    const pattern = typePattern(argument);
    return pattern === undefined ? undefined : (call) => verdict(call.types.some((type) => pattern.test(type.fqn)), pattern.test(call.method.owner.fqn) && belowOf(call.method.owner, call.hierarchy).size === 0);
  }
  if (designator === "@within") return annotationName(argument, (name) => (call) => verdict(call.outside || call.types.some((type) => annotatedWith(type.node, name)), belowOf(call.method.owner, call.hierarchy).size === 0 && qualifiedAnnotation(call.method.owner.node, argument, call.method.owner, call.project)));
  if (designator === "@annotation") return annotationName(argument, (name) => (call) => verdict(call.types.some((type) => type.methods.some((method) => method.name === call.method.name && annotatedWith(method.node, name))), qualifiedAnnotation(call.method.node, argument, call.method.owner, call.project)));
  return designator === "execution" ? executionOf(argument) : undefined;
}

/** An annotation type's simple name, for a written type name; a bound advice parameter (`@annotation(timed)`) is not one. */
function annotationName(written: string, test: (name: string) => JoinPoints): JoinPoints | undefined {
  const name = /^(?:[a-z_$][\w$]*\.)*([A-Z][\w$]*)$/.exec(written)?.[1];
  return name === undefined ? undefined : test(name);
}

/** `execution([modifiers] <return> [<declaring type pattern>.]<name pattern>(<parameters>))`, read without modifiers, return or parameters. */
function executionOf(argument: string): JoinPoints | undefined {
  const parameters = argument.lastIndexOf("(");
  if (parameters < 0 || !argument.endsWith(")") || /@|\bthrows\b|&&|\|\||!/.test(argument)) return undefined;
  const words = argument.slice(0, parameters).trim().split(/\s+/);
  const named = words.at(-1) ?? "";
  if (words.length < 2) return undefined;
  const cut = named.lastIndexOf(".");
  const name = named.slice(cut + 1);
  if (!/^[\w$*]+$/.test(name)) return undefined;
  const declaring = cut < 0 ? undefined : typePattern(named.slice(0, cut).endsWith(".") ? `${named.slice(0, cut)}.*` : named.slice(0, cut));
  if (cut >= 0 && declaring === undefined) return undefined;
  const method = globOf(name);
  return (call) => verdict(method.test(call.method.name) && (declaring === undefined || call.outside || call.types.some((type) => declaring.test(type.fqn))), words.length === 2 && words[0] === "*" && argument.slice(parameters + 1, -1).trim() === ".." && (declaring === undefined || declaring.test(call.method.owner.fqn)));
}

/** A qualified type name pattern with `*` and `..`; a simple name, `+`, an array or a type argument is outside the subset. */
function typePattern(pattern: string): RegExp | undefined {
  if (pattern === "*") return /^/;
  return /^[\w$*]+(?:\.\.?[\w$*]+)+$/.test(pattern) ? globOf(pattern) : undefined;
}

/** `*` stands for any characters but a dot, `..` for any run of packages. */
function globOf(pattern: string): RegExp {
  const words = pattern.split("..").map((part) => part.split("*").map((text) => text.replace(/[.$]/g, "\\$&")).join("[^.]*"));
  return new RegExp(`^${words.join("(?:\\.[^.]+)*\\.")}$`);
}

function annotatedWith(declaration: Node, name: string): boolean {
  return annotationsOf(declaration).some((annotation) => simpleName(annotation.childForFieldName("name") ?? annotation) === name);
}

export function createJavaAdvice(parser: () => Promise<JavaParser>, sources: readonly SourceFile[], paths: readonly string[], hold: ParseHold | undefined, build: ProjectBuild, libraries: LibraryReading | undefined, readHierarchy: (files: readonly JavaFile[], project: JavaProject, libraries?: LibraryReading) => Hierarchy): NonNullable<ImportOrigins["advice"]> {
  const unreadJvm = paths.some(isUncoveredJvmSource);
  return async (sites, signal) => {
    if (sites.length === 0) return [];
    const java = await parser();
    const answers = (files: readonly JavaFile[], project: JavaProject, incomplete: boolean): AdviceAt[] => {
      const aspects = readAspects(files, project, SPRING_INVOCATIONS.rows);
      if (aspects.advice.length === 0 && aspects.unread.length === 0 && aspects.escapes.length === 0 && !incomplete) return sites.map(() => ({ kind: "read", undecided: [], unread: [] }));
      if (incomplete) return sites.map(() => ({ kind: "unknown" }));
      const hierarchy = readHierarchy(files, project, libraries);
      return sites.map((site: AdvisedSite): AdviceAt => {
        if (signal?.aborted) return { kind: "unknown" };
        const body = project.types.flatMap((type) => type.file.path === site.file ? type.methods : []).find((method) => method.hasBody && method.name === site.name && method.node.startPosition.row + 1 <= site.line && site.line <= (method.node.childForFieldName("name") ?? method.node).startPosition.row + 1);
        if (body === undefined) return { kind: "unknown" };
        return { kind: "read", undecided: aspects.advice.filter((item) => item.select(body, hierarchy) !== "no").map(({ place }) => place).sort(), unread: aspects.unread.map(({ place }) => place).sort() };
      });
    };
    if (hold !== undefined) {
      const held = await heldJavaProject(hold, () => Promise.resolve(java), sources, [], build);
      return answers(held.files.map(({ file }) => file), held.project, unreadJvm || held.unparsed.length > 0 || held.project.unreadable.length > 0);
    }
    return withJavaSources(java, (parse) => {
      const { files, unparsed } = parse(sources);
      const project = createJavaProject(files, build);
      return answers(files, project, unreadJvm || unparsed.length > 0 || project.unreadable.length > 0);
    });
  };
}
