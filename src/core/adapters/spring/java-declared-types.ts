import { SPRING_INVOCATIONS } from "./spring-invocations.ts";
import type { Node } from "web-tree-sitter";
import { isUncoveredJvmSource } from "../../domain/languages/path-class.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { DeclaredType, ImportOrigins, UseSite } from "../../ports/import-origins.port.ts";
import type { JavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { enclosingType, withJavaSources } from "./java-project.ts";
import { createJavaProject, isTypeDeclaration, qualifiedTypeName, type JavaFile, type JavaProject, type ProjectBuild, type TypeDecl } from "./java-symbols.ts";
import { LOMBOK_TYPES, SPRING_DATA_TYPES } from "./data-vocabulary.ts";
import { typeVariableAround } from "../tree-sitter/java-declared-variables.ts";

const UNKNOWN: DeclaredType = { kind: "unknown" };
/** The nodes a type is written as: a name, a qualified name or a name with type arguments. */
export const TYPE_NAMES: ReadonlySet<string> = new Set(["type_identifier", "scoped_type_identifier", "generic_type"]);
/** Nodes the grammar places among a call's arguments or members that are no part of them. */
export const COMMENT_NODES: ReadonlySet<string> = new Set(["line_comment", "block_comment"]);
/** Values whose class is one no declaration names: an implementation of an interface the sources do not state. */
export const FUNCTION_VALUES: ReadonlySet<string> = new Set(["lambda_expression", "method_reference"]);
const QUALIFIED = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;
/** Nodes a qualified name is written as, whose last named child is its last segment. */
const QUALIFIED_LINKS: ReadonlySet<string> = new Set(["scoped_identifier", "scoped_type_identifier", "field_access"]);
/** A package starts lowercase, so a qualified name whose first segment does is one. */
const PACKAGE_SEGMENT = /^[a-z]/;
/**
 * The closed vocabularies a simple name is read from when an on-demand import is the only thing that leaves it unsettled:
 * a package both offers the name and the repository compiles, so no other package offers it too (ADR-0070).
 */
const CLOSED_VOCABULARIES: readonly ReadonlySet<string>[] = [SPRING_DATA_TYPES, LOMBOK_TYPES];
/**
 * Annotations by which a processor changes what a call names without a declaration the sources hold: Lombok's
 * `@Delegate` adds a type's methods to a class, an overload of any signature, and `@ExtensionMethod` makes a call that
 * no member accepts run a static method of another class.
 */
export const CALL_REWRITING_ANNOTATIONS: ReadonlySet<string> = new Set(["Delegate", "ExtensionMethod"]);
/** Aspect members that make a type implement more than its declarations state. */
export const INTRODUCTIONS: ReadonlySet<string> = new Set(SPRING_INVOCATIONS.rows.flatMap((row) => row.by === "introduction" ? [row.type.split(".").at(-1)!] : []));

/** Whether a node is an annotation that makes a type implement more than its declarations state (`INTRODUCTIONS`). */
export function isIntroduction(node: Node): boolean {
  return (node.type === "marker_annotation" || node.type === "annotation") && INTRODUCTIONS.has((node.childForFieldName("name") ?? node).text.replace(/\s+/g, "").split(".").at(-1) ?? "");
}

/** The JDK APIs that make a value implementing an interface at run time, by their simple names. */
export const DYNAMIC_IMPLEMENTATIONS: ReadonlyMap<string, string> = new Map([
  ["Proxy", "java.lang.reflect.Proxy"],
  ["EventHandler", "java.beans.EventHandler"],
  ["MethodHandleProxies", "java.lang.invoke.MethodHandleProxies"],
  ["LambdaMetafactory", "java.lang.invoke.LambdaMetafactory"],
]);
/** The supertypes every repository class, enum and record has without writing them (JLS 8.1.4, 8.9, 8.10). */
const IMPLICIT_SUPERTYPES: readonly string[] = ["java.lang.Object", "java.lang.Enum", "java.lang.Comparable", "java.io.Serializable", "java.lang.constant.Constable", "java.lang.Record"];

/** Strict type identity: a repository type, a platform type, optionally another named library, or nothing proven. */
export type Resolved = { kind: "repository"; type?: TypeDecl } | { kind: "platform"; fqn: string } | { kind: "library"; fqn: string } | undefined;

/**
 * `ImportOrigins.declaredTypes` for Java sources: a platform type (`JavaProject.isPlatformName`) the annotation names
 * through the project's one resolver, by its package and its name below it. Unknown when the name binds a repository type,
 * a type variable or a type no import names (generated code or a dependency outside the platform packages), when the
 * strict reading leaves it unsettled, or when the repository may run its own code behind any platform type: a supertype
 * outside the repository (whose own supertypes the sources do not state), an anonymous class, a lambda or a method
 * reference (whose interface they do not state), a JDK API that implements an interface at run time (a dynamic proxy), an
 * aspect, a Java source that does not parse, or a source of a JVM language no extractor reads (ADR-0029 decision 9).
 */
export function createJavaDeclaredTypes(parser: () => Promise<JavaParser>, sources: readonly SourceFile[], paths: readonly string[], build: ProjectBuild = {}): ImportOrigins["declaredTypes"] {
  const unreadJvm = paths.some(isUncoveredJvmSource);
  return async (sites, signal) => {
    const results: DeclaredType[] = sites.map(() => UNKNOWN);
    if (unreadJvm || sites.length === 0) return results;
    const read = await parser();
    return withJavaSources(read, (parse) => {
      const { files: parsed, unparsed } = parse(sources);
      const files = new Map(parsed.map((file) => [file.path, file]));
      const project = createJavaProject(parsed, build);
      if (unparsed.length > 0 || project.unreadable.length > 0) return results;
      if ([...files.values()].some((file) => opensPlatformTypes(file, project))) return results;
      for (const [index, site] of sites.entries()) {
        if (signal?.aborted) break;
        results[index] = declaredTypeAt(site, files.get(site.file), project);
      }
      return results;
    });
  };
}

/** The platform type the annotation at a site names, by its package; unknown for a type every repository class is below (`IMPLICIT_SUPERTYPES`). */
export function declaredTypeAt(site: UseSite, file: JavaFile | undefined, project: JavaProject): DeclaredType {
  const name = file === undefined ? undefined : annotationAt(file.root, site.line, site.column, site.spelled);
  const resolved = name === undefined ? undefined : resolve(name, file!, project, enclosingType(name, file!, project), name);
  return resolved?.kind === "platform" && !IMPLICIT_SUPERTYPES.includes(resolved.fqn) ? packageType(resolved.fqn) : UNKNOWN;
}

/**
 * Whether a declaration or a value of the file may make a value of any platform type run repository code: a function
 * value, an aspect, a JDK API that implements an interface at run time, or a supertype that is not a repository type.
 * Otherwise a repository type is below no platform type but the implicit ones.
 */
export function opensPlatformTypes(file: JavaFile, project: JavaProject): boolean {
  const pending: Node[] = [file.root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (FUNCTION_VALUES.has(node.type) || isAspect(node) || namesDynamicImplementation(node, file, project)) return true;
    const scope = isTypeDeclaration(node) || isAnonymous(node) ? enclosingType(node.parent ?? node, file, project) : undefined;
    for (const supertype of supertypesOf(node)) if (resolve(supertype, file, project, scope, supertype)?.kind !== "repository") return true;
    for (const child of node.namedChildren) if (child !== null) pending.push(child);
  }
  return false;
}

/** The supertypes a declaration writes: a class's superclass and interfaces, an interface's, and an anonymous class's type. */
export function supertypesOf(node: Node): Node[] {
  if (isAnonymous(node)) return [node.childForFieldName("type")!];
  if (!isTypeDeclaration(node)) return [];
  const superclass = node.childForFieldName("superclass")?.namedChildren[0];
  const clause = node.childForFieldName("interfaces") ?? node.namedChildren.find((child) => child?.type === "extends_interfaces");
  const listed = clause?.namedChildren.find((child) => child?.type === "type_list")?.namedChildren ?? [];
  return [...(superclass === null || superclass === undefined ? [] : [superclass]), ...listed.filter((type): type is Node => type !== null)];
}

/**
 * Whether a name may be a JDK API that implements an interface at run time: its simple name is one of them, and the strict
 * resolver does not prove it a repository type or another platform type; an import, a qualified name and a name no
 * import settles all count.
 */
export function namesDynamicImplementation(node: Node, file: JavaFile, project: JavaProject): boolean {
  if (node.type !== "identifier" && node.type !== "type_identifier") return false;
  const fqn = DYNAMIC_IMPLEMENTATIONS.get(node.text);
  if (fqn === undefined) return false;
  const parent = node.parent;
  const last = parent !== null && QUALIFIED_LINKS.has(parent.type) && parent.lastNamedChild?.id === node.id;
  const resolved = resolveName((last ? parent : node).text.replace(/\s+/g, ""), file, project, enclosingType(node, file, project), node);
  return resolved === undefined || (resolved.kind === "platform" && resolved.fqn === fqn);
}

export function isAnonymous(node: Node): boolean {
  return node.type === "object_creation_expression" && node.namedChildren.some((child) => child?.type === "class_body");
}

export function isAspect(node: Node): boolean {
  return (node.type === "marker_annotation" || node.type === "annotation") && node.childForFieldName("name")?.text.split(".").at(-1) === "Aspect";
}

/** The whole type name an annotation's first name `spelled` begins at the 1-based place. */
export function annotationAt(root: Node, line: number, column: number, spelled: string): Node | undefined {
  const leaf = root.descendantForPosition({ row: line - 1, column: column - 1 });
  if (leaf === null || leaf.type !== "type_identifier" || leaf.text !== spelled || leaf.startPosition.column !== column - 1) return undefined;
  let name: Node = leaf;
  while (name.parent?.type === "scoped_type_identifier" && name.parent.startIndex === name.startIndex) name = name.parent;
  return name;
}

/** Where a type name leads, read through the project's one resolver in its strict reading. */
export function resolve(type: Node, file: JavaFile, project: JavaProject, scope: ReturnType<typeof enclosingType>, at: Node, libraries = false): Resolved {
  return resolveName((type.type === "generic_type" ? type.namedChildren[0] : type)?.text.replace(/\s+/g, "") ?? "", file, project, scope, at, libraries);
}

function resolveName(name: string, file: JavaFile, project: JavaProject, scope: ReturnType<typeof enclosingType>, at: Node, libraries = false): Resolved {
  if (!QUALIFIED.test(name)) return undefined;
  const [head = "", ...rest] = name.split(".");
  const where = { file, type: scope };
  if (rest.length > 0 && PACKAGE_SEGMENT.test(head)) {
    const declared = project.lookupType(name, where);
    if (declared !== undefined) return declared === "ambiguous" ? undefined : { kind: "repository", type: declared };
    return project.isPlatformName(name) ? { kind: "platform", fqn: name } : libraries ? { kind: "library", fqn: name } : undefined;
  }
  if (typeVariableAround(at)?.namedChildren[0]?.text === head) return undefined;
  const bound = project.bindName(head, { ...where, at }, "strict");
  if (bound === "unsettled") return vocabularyType(head, rest, { ...where, at }, project);
  if (bound === "ambiguous") return undefined;
  if (bound !== undefined) {
    if ("local" in bound) return rest.length === 0 ? { kind: "repository" } : undefined;
    const declared = project.lookupType(name, where);
    return typeof declared === "object" ? { kind: "repository", type: declared } : undefined;
  }
  const fqn = qualifiedTypeName(name, where, project);
  return fqn === undefined ? undefined : project.isPlatformName(fqn) ? { kind: "platform", fqn } : libraries ? { kind: "library", fqn } : undefined;
}

/** The vocabulary type a name an on-demand import leaves unsettled stands for: the one package the file imports that a closed vocabulary lists the name in. */
function vocabularyType(head: string, rest: readonly string[], scope: Parameters<JavaProject["importedTypeSources"]>[1], project: JavaProject): Resolved {
  const sources = project.importedTypeSources(head, scope);
  const containers = sources !== undefined && "containers" in sources ? sources.containers : [];
  const offered = containers.map((container) => `${container}.${head}`).filter((fqn) => CLOSED_VOCABULARIES.some((vocabulary) => vocabulary.has(fqn)));
  const fqn = [offered[0], ...rest].join(".");
  return offered.length > 0 ? { kind: "platform", fqn } : undefined;
}

/** A platform type by its package, the segments before the first one that starts uppercase, and its name below it. */
function packageType(fqn: string): DeclaredType {
  const segments = fqn.split(".");
  const first = segments.findIndex((segment) => !PACKAGE_SEGMENT.test(segment));
  return { kind: "package", module: segments.slice(0, first).join("."), name: segments.slice(first).join(".") };
}
