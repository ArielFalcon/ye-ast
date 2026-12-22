import type { Node } from "web-tree-sitter";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { ImportOrigins, RootBinding, UseSite } from "../../ports/import-origins.port.ts";
import type { JavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { keptByFile, type KeptReads } from "./java-kept-reads.ts";
import { enclosingType, thisType, withJavaSources } from "./java-project.ts";
import { createJavaProject, qualifiedTypeName, type JavaFile, type JavaProject, type ProjectBuild, type TypeDecl } from "./java-symbols.ts";
import { typeVariableAround } from "../tree-sitter/java-declared-variables.ts";
import { variablesAround, type VariableAround } from "./java-variables-around.ts";

const UNKNOWN: RootBinding = { kind: "unknown" };
const ROOT_BINDINGS_SLOT = "java-root-bindings";
/** Links of a chain whose first name is the root: a member access, a call on a receiver, a qualified name. */
const CHAIN_LINKS: readonly string[] = ["field_access", "method_invocation", "scoped_identifier", "scoped_type_identifier"];

/**
 * `ImportOrigins.rootBindings` for Java sources, from the types the snapshot's Java sources declare (`java-symbols`): a
 * local or parameter is declared in the file, a field or a method of the enclosing types is a member of `this`, a type
 * the sources declare is located by its fully qualified name, and a type a single import or `java.lang` names under a
 * platform package is external. A type one on-demand import offers is the name's, since the repository compiles
 * (ADR-0062); one that several offer, or that several files declare, is ambiguous among them. With `reads`, the bindings of a file of sites are kept
 * by the questions they asked of the declaration index (ADR-0120); without, every Java source is read when a site asks,
 * and released after.
 */
export function createJavaRootBindings(parser: Promise<JavaParser>, sources: readonly SourceFile[], build: ProjectBuild = {}, reads?: KeptReads): ImportOrigins["rootBindings"] {
  return async (sites, signal) => {
    const results: RootBinding[] = sites.map(() => UNKNOWN);
    if (sites.length === 0 || (reads !== undefined && signal?.aborted)) return results;
    if (reads !== undefined) return [...(await keptByFile<UseSite, RootBinding>(reads, { slot: ROOT_BINDINGS_SLOT, parser: () => parser, sources, build, over: "sources" }, sites, placeOf, UNKNOWN, ({ project, files }, places) => bindingsAt(places, project, (path) => files.get(path))))];
    const read = await parser;
    return withJavaSources(read, (parse) => {
      const files = new Map(parse(sources).files.map((file) => [file.path, file]));
      const project = createJavaProject([...files.values()], build);
      for (const [index, site] of sites.entries()) {
        if (signal?.aborted) break;
        results[index] = bindingsAt([site], project, (path) => files.get(path))[0]!;
      }
      return results;
    });
  };
}

const placeOf = ({ line, column, spelled, owner }: UseSite): string => JSON.stringify([line, column, spelled, owner.name, owner.line, owner.endLine]);

/** What binds each site's root over one project; a file whose declarations the project could not read answers nothing, which depends on its own content alone. */
function bindingsAt(sites: readonly UseSite[], project: JavaProject, fileAt: (path: string) => JavaFile | undefined): RootBinding[] {
  const variableOf = variablesAround(project);
  return sites.map((site) => {
    const file = fileAt(site.file);
    return file === undefined || project.unreadable.includes(file) ? UNKNOWN : bindingAt(site, file, project, variableOf);
  });
}

function bindingAt(site: UseSite, file: JavaFile, project: JavaProject, variableOf: (name: Node, file: JavaFile) => VariableAround | undefined): RootBinding {
  const spelled = spelledAt(file.root, site);
  if (spelled === undefined) return UNKNOWN;
  const whole = chainFrom(spelled);
  const head = headOf(whole);
  const member = chainNames(whole)[1];
  if (head.type === "this") return { kind: "this", ...(member === undefined ? {} : { member }) };
  if (head.type === "super") {
    const base = thisType(head, file, project)?.node.childForFieldName("superclass")?.namedChildren[0];
    return base === undefined || base === null ? UNKNOWN : typeBinding(headOf(base), file, project, site.owner);
  }
  if (head.parent?.type === "method_invocation" && head.parent.childForFieldName("object") === null) return staticImport(head.text, file, project) ?? { kind: "this", member: head.text };
  const variable = head.type === "identifier" ? variableOf(head, file) : undefined;
  if (variable === undefined) return typeBinding(head, file, project, site.owner);
  if ("local" in variable) return declaredBinding(head, variable.local, site.owner, variable.captured);
  return "field" in variable ? { kind: "this", member: head.text } : { kind: "located", root: head.text, file: variable.constantOf.file.path, path: `${variable.constantOf.fqn}.${head.text}` };
}

/** A name no variable hides: a type variable around it, a type the sources declare, or a platform type a single import or `java.lang` names. */
function typeBinding(name: Node, file: JavaFile, project: JavaProject, owner: UseSite["owner"]): RootBinding {
  const type = enclosingType(name, file, project);
  const variable = typeVariableAround(name);
  if (variable !== undefined) return declaredBinding(name, variable, owner, false);
  const declared = project.bindName(name.text, { file, type, at: name }, "lenient");
  if (typeof declared === "object" && "local" in declared) return declaredBinding(name, declared.local, owner, false);
  const among = declared === undefined ? [] : typesNamed(name.text, file, project);
  if (declared === "ambiguous" || declared === "unsettled" || (declared !== undefined && among.length > 1 && among.includes(declared))) return { kind: "ambiguous", root: name.text, ...(among.length === 0 ? {} : { among: among.map(({ file: { path }, fqn }) => ({ file: path, path: fqn })) }) };
  if (declared !== undefined) return { kind: "located", root: name.text, file: declared.file.path, path: declared.fqn };
  const named = qualifiedTypeName(name.text, { file, type }, project);
  return (named === undefined ? undefined : platformImport(name.text, named, project)) ?? UNKNOWN;
}

/** `local` when the declaration lies inside the syntax of the declaration whose body writes the use, otherwise declared by the line its name is written on. */
function declaredBinding(root: Node, declaration: Node, owner: UseSite["owner"], captured: boolean): RootBinding {
  const around = ownerAround(root, owner);
  const lines = [(nameOf(declaration) ?? declaration).startPosition.row + 1];
  if (around !== undefined && declaration.id !== around.id && around.startIndex <= declaration.startIndex && declaration.endIndex <= around.endIndex) return { kind: "local", root: root.text, lines };
  return { kind: "declared", root: root.text, lines, captured };
}

/** The innermost declaration around `node` that is `owner`: its name is the owner's, written on a line the owner spans. */
function ownerAround(node: Node, owner: UseSite["owner"]): Node | undefined {
  for (let around = node.parent; around !== null; around = around.parent) {
    const name = nameOf(around);
    if (name !== undefined && name.text === owner.name && owner.line <= name.startPosition.row + 1 && name.startPosition.row + 1 <= owner.endLine) return around;
  }
  return undefined;
}

function nameOf(declaration: Node): Node | undefined {
  if (declaration.type === "type_parameter") return declaration.namedChildren[0] ?? undefined;
  return declaration.childForFieldName("name") ?? undefined;
}

/** The types a name the scoping leaves open may be: those of the one qualified name several files declare, or those several on-demand imports offer. */
function typesNamed(name: string, file: JavaFile, project: JavaProject): readonly TypeDecl[] {
  const imported = file.singleImports.get(name);
  const own = project.typesDeclaring(imported ?? (file.packageName === "" ? name : `${file.packageName}.${name}`));
  return imported !== undefined || own.length > 0 ? own : file.onDemandImports.flatMap((container) => project.typesDeclaring(`${container}.${name}`));
}

function platformImport(root: string, qualifiedName: string, project: JavaProject): RootBinding | undefined {
  return project.isPlatformName(qualifiedName) ? { kind: "import", root, origin: { kind: "external", module: qualifiedName.slice(0, qualifiedName.lastIndexOf(".")) } } : undefined;
}

/** The identifier, type name, `this` or `super` the site spells, starting where the index places it; an instantiation stands for its class. */
function spelledAt(root: Node, site: UseSite): Node | undefined {
  const point = { row: site.line - 1, column: site.column - 1 };
  for (let node: Node | null = root.descendantForPosition(point); node !== null && node.startPosition.row === point.row && node.startPosition.column === point.column; node = node.parent) {
    if (node.type === "object_creation_expression") {
      const created = node.childForFieldName("type");
      return created === null ? undefined : headOf(created).text === site.spelled ? headOf(created) : undefined;
    }
    if (["identifier", "type_identifier", "this", "super"].includes(node.type) && (node.text === site.spelled || chainNames(chainFrom(node)).includes(site.spelled))) return node;
  }
  return undefined;
}

/** The chain of member accesses, calls and qualified names `node` begins, up to its whole. */
function chainFrom(node: Node): Node {
  let whole = node;
  while (whole.parent !== null && CHAIN_LINKS.includes(whole.parent.type) && whole.parent.childForFieldName("arguments")?.id !== whole.id) whole = whole.parent;
  return whole;
}

function headOf(node: Node): Node {
  let head = node;
  for (;;) {
    const next = head.type === "field_access" || head.type === "method_invocation" ? head.childForFieldName("object") ?? (head.type === "method_invocation" ? head.childForFieldName("name") : null)
      : head.type === "scoped_identifier" || head.type === "scoped_type_identifier" || head.type === "generic_type" ? head.namedChildren[0] ?? null
      : null;
    if (next === null) return head;
    head = next;
  }
}

function chainNames(node: Node): string[] {
  if (node.type === "field_access") return [...chainNames(node.childForFieldName("object")!), node.childForFieldName("field")?.text ?? ""];
  if (node.type === "method_invocation") {
    const object = node.childForFieldName("object");
    const name = node.childForFieldName("name")?.text ?? "";
    return object === null ? [name] : [...chainNames(object), name];
  }
  if (node.type === "scoped_identifier" || node.type === "scoped_type_identifier") return node.namedChildren.flatMap((child) => (child === null ? [] : chainNames(child)));
  return [node.text];
}

/** A method a static import names: of a type the sources declare, or of one under a platform package. */
function staticImport(name: string, file: JavaFile, project: JavaProject): RootBinding | undefined {
  const imported = file.staticImports.filter(({ member }) => member === name);
  if (imported.length !== 1) return undefined;
  const { className } = imported[0]!;
  const declared = project.lookupType(className, { file, type: undefined });
  if (declared !== undefined && declared !== "ambiguous") return { kind: "located", root: name, file: declared.file.path, path: `${declared.fqn}.${name}` };
  return platformImport(name, className, project);
}
