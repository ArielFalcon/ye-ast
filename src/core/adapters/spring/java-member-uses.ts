import type { Node } from "web-tree-sitter";
import { isUncoveredJvmSource } from "../../domain/languages/path-class.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { ImportOrigins, MemberUse, MemberUses, ValueMemberSite } from "../../ports/import-origins.port.ts";
import type { LibraryReading } from "../../ports/library-signatures.port.ts";
import type { ParseHold } from "../../ports/parse-holds.port.ts";
import { declaredName, declaredVariablesOnce, declaresInScope, declaresLocal, recordComponentsOf } from "../tree-sitter/java-declared-variables.ts";
import type { JavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { fieldTypeInScope, fieldTypeOf } from "./java-ambiguous-names.ts";
import { generatedCallsOf, generatedMember } from "./java-generated-members.ts";
import type { KeptReads } from "./java-kept-reads.ts";
import { enclosingType, heldJavaProject, thisType, withJavaSources, type UnparsedSource } from "./java-project.ts";
import { createResolver, generatesSettledMembers, provesBinding, provesFromIndex } from "./java-receiver-methods.ts";
import { createJavaProject, supertypeClauses, typeNodeName, type JavaFile, type JavaProject, type ProjectBuild, type TypeDecl } from "./java-symbols.ts";

/** Where a name declares something or names what is no variable: a type, a label, a package, the key of an annotation's element. */
const NAMES_NO_VARIABLE: ReadonlySet<string> = new Set(["labeled_statement", "break_statement", "continue_statement", "package_declaration", "import_declaration", "scoped_identifier", "marker_annotation", "annotation", "inferred_parameters", "type_pattern", "record_pattern", "record_pattern_component", "scoped_type_identifier"]);

/** The tokens whose text names nothing: a type is no member, and a comment, a string or a character writes no code. */
const NO_NAME: ReadonlySet<string> = new Set(["type_identifier", "line_comment", "block_comment", "string_literal", "string_fragment", "multiline_string_fragment", "escape_sequence", "character_literal"]);

/** The member a site names: the type that declares it and what of the sources may write its name for it. */
interface Member {
  type: TypeDecl;
  name: string;
  enumConstant: boolean;
  isStatic: boolean;
  /** Whether a file may write the member's own name for it (JLS 6.6.1). */
  readableIn(file: JavaFile): boolean;
}

/** `ours` when the place uses the member, `open` when the sources do not type what it is read on, `other` when they rule it out. */
type Verdict = "ours" | "open" | "other";

/**
 * `ImportOrigins.memberUses` for Java sources: every place that writes the name of a field, a record component or an enum
 * constant is bound as Java binds a variable (JLS 6.4.1, 6.5.6, 15.11), through the types around it, the declared type of
 * what it is read on, or a static import; and every call of a member a record or a Lombok annotation adds for it is bound
 * as its receiver is typed (ADR-0067). No type outside the repository is a subtype of a repository type (ADR-0089), so a
 * receiver of a library type rules the member out.
 */
export function createJavaMemberUses(parser: () => Promise<JavaParser>, sources: readonly SourceFile[], paths: readonly string[], hold?: ParseHold, build: ProjectBuild = {}, reads?: KeptReads, libraries?: LibraryReading): NonNullable<ImportOrigins["memberUses"]> {
  const generated = generatesSettledMembers(paths);
  const contents = new Map(sources.map(({ path, content }) => [path, content]));

  const usesIn = (sites: readonly ValueMemberSite[], files: readonly JavaFile[], unparsed: readonly UnparsedSource[], project: JavaProject, proves: () => boolean): MemberUses[] => {
    const byPath = new Map(files.map((file) => [file.path, file]));
    const resolver = createResolver(project, generated, undefined, libraries);
    const variables = declaredVariablesOnce();

    const verdictOnType = (type: TypeDecl, member: Member, file: JavaFile): Verdict => {
      const found = fieldTypeOf(type, member.name, file, project);
      return found === "maybe" ? (project.typesDeclaring(member.type.fqn).length > 1 ? "open" : "other") : found === member.type ? "ours" : "other";
    };
    const verdictOnReceiver = (object: Node, member: Member, file: JavaFile): Verdict => {
      const outer = qualifierOfThis(object);
      if (outer !== undefined) {
        const type = project.lookupType(outer.text, { file, type: enclosingType(object, file, project) });
        return typeof type === "object" ? verdictOnType(type, member, file) : "open";
      }
      if (object.type === "this" || object.type === "super") {
        const type = thisType(object, file, project);
        if (type === undefined) return "open";
        if (object.type === "this") return verdictOnType(type, member, file);
        const above = supertypeClauses(type).map(({ node }) => project.lookupType(typeNodeName(node), { file, type: type.outer }));
        return strongest(above.map((supertype) => (typeof supertype === "object" ? verdictOnType(supertype, member, file) : "other")));
      }
      const typed = resolver.typing.receiverTypeOf(object, file);
      const receiver = typed.kind === "type-name" ? typed.names : typed;
      if (receiver.kind === "repository") return verdictOnType(receiver.type, member, file);
      return receiver.kind === "unknown" ? "open" : "other";
    };
    const verdictOnName = (node: Node, member: Member, file: JavaFile): Verdict => {
      if (node.parent?.type === "switch_label") return verdictOnLabel(node, member, file);
      if (declaresInScope(member.name, node)) return "other";
      const owner = enclosingType(node, file, project);
      const { type, declared, open } = fieldTypeInScope(node, file, owner, project);
      const hidden = open || declaresLocal(variables(file.root), member.name, node);
      if (type === member.type) return hidden ? "open" : "ours";
      if (declared || !member.isStatic) return "other";
      const imported = file.staticImports.some(({ className, member: name }) => name === member.name && className === member.type.fqn) || file.staticOnDemandImports.includes(member.type.fqn);
      return !imported ? "other" : hidden ? "open" : "ours";
    };
    /** A label names a constant of the selector's own type (JLS 14.11.1). */
    const verdictOnLabel = (node: Node, member: Member, file: JavaFile): Verdict => {
      if (!member.enumConstant) return "other";
      let around: Node | null = node;
      while (around !== null && around.type !== "switch_expression" && around.type !== "switch_statement") around = around.parent;
      const selector = around?.childForFieldName("condition");
      const typed = selector == null ? undefined : resolver.typing.typeOf(selector, file);
      return typed?.kind === "repository" ? (typed.type === member.type ? "ours" : "other") : typed === undefined || typed.kind === "unknown" ? "open" : "other";
    };
    const isAbove = (above: TypeDecl, type: TypeDecl): boolean => above !== type && project.hierarchy(type).types.includes(above);
    /**
     * A call of a name a member generated for the field may have. One the sources bind to another field's accessor or to a
     * method declared outside the types above the member's is another's; one bound to a method above runs the accessor that
     * implements it, as a read through a type above is a use of the member (ADR-0176).
     */
    const verdictOnCall = (node: Node, spelled: string, arity: number | undefined, member: Member, file: JavaFile): Verdict => {
      const reference = node.type === "method_reference";
      const named = reference ? resolver.referenceOf(node, file) : resolver.settledMember(node, file);
      if (named !== undefined && "generated" in named) {
        const { generated: made } = named;
        const field = "field" in made ? made.field : undefined;
        return field?.type !== member.type || field.name !== member.name ? "other" : proves() ? "ours" : "open";
      }
      const accessor = (arity === undefined ? [0, 1] : [arity]).map((count) => generatedMember(member.type, project, spelled, count)).find((made) => made !== undefined && "field" in made);
      const isModelled = generated && accessor !== undefined && "field" in accessor && accessor.field?.name === member.name && accessor.field.type === member.type;
      if (named !== undefined && "method" in named) return !isAbove(named.method.owner, member.type) ? "other" : isModelled && proves() ? "ours" : "open";
      const object = reference ? node.namedChildren[0] : node.childForFieldName("object");
      const isNear = (type: TypeDecl): boolean => type === member.type || isAbove(member.type, type) || isAbove(type, member.type);
      if (object == null || object.type === "this" || object.type === "super") {
        for (let around = enclosingType(node, file, project); around !== undefined; around = object == null ? around.outer : undefined) if (isNear(around)) return "open";
        return "other";
      }
      const typed = resolver.typing.receiverTypeOf(object, file);
      const receiver = typed.kind === "type-name" ? typed.names : typed;
      if (receiver.kind === "repository") return isNear(receiver.type) ? "open" : "other";
      return receiver.kind === "unknown" ? "open" : "other";
    };
    /** A record pattern reads every component by its position (JLS 14.30.2): the pattern at each place that may take the member's record apart. */
    const patternsOf = (member: Member, file: JavaFile): { node: Node; verdict: Verdict }[] => {
      const index = recordComponentsOf(member.type.node).findIndex((component) => declaredName(component)?.text === member.name);
      if (index < 0 || !(contents.get(file.path) ?? "").includes(member.type.name)) return [];
      return file.root.descendantsOfType("record_pattern").flatMap((pattern) => {
        const name = pattern?.namedChildren[0];
        if (name == null) return [];
        const type = project.lookupType(typeNodeName(name), { file, type: enclosingType(name, file, project) });
        const node = pattern!.namedChildren.find((child) => child?.type === "record_pattern_body")?.namedChildren[index] ?? name;
        return [{ node, verdict: type === member.type ? "ours" : typeof type === "object" || typeNodeName(name).split(".").at(-1) !== member.type.name ? "other" : "open" }];
      });
    };

    return sites.map((site): MemberUses => {
      const member = memberAt(site, byPath.get(site.file), project);
      if (member === undefined) return { kind: "unknown" };
      const calls = generatedCallsOf(member, project, !generated);
      const spellings = [...new Set([member.name, ...calls.map(({ name }) => name)])];
      const written = new RegExp(`(?<![\\w$])(?:${spellings.map((name) => name.replaceAll("$", "\\$")).join("|")})(?![\\w$])`, "g");
      const uses: MemberUse[] = [];
      const open: MemberUse[] = [];
      const keep = (verdict: Verdict, node: Node, path: string, writes: boolean): void => {
        if (verdict !== "other") (verdict === "ours" ? uses : open).push({ file: path, line: node.startPosition.row + 1, column: node.startPosition.column + 1, ...(writes ? { writes: true as const } : {}) });
      };
      for (const { path } of unparsed) {
        const content = contents.get(path) ?? "";
        for (const { index } of content.matchAll(written)) open.push({ file: path, line: content.slice(0, index).split("\n").length, column: index - content.lastIndexOf("\n", index - 1) });
      }
      for (const file of files) {
        const readable = member.readableIn(file);
        for (const { node, verdict } of patternsOf(member, file)) keep(verdict, node, file.path, false);
        if (!readable && calls.length === 0) continue;
        for (const { 0: spelled, index } of (contents.get(file.path) ?? "").matchAll(written)) {
          const node = file.root.descendantForIndex(index, index + spelled.length);
          if (node === null || NO_NAME.has(node.type)) continue;
          if (node.type !== "identifier" || node.text !== spelled || node.parent === null) {
            keep("open", node, file.path, false);
            continue;
          }
          const place = placeOfName(node);
          if (place === undefined) continue;
          if (place.kind === "call") {
            const call = calls.find(({ name, arity }) => name === spelled && (place.arity === undefined || arity === undefined || place.arity === arity));
            if (call !== undefined) keep(verdictOnCall(node.parent, spelled, place.arity, member, file), node, file.path, (place.arity ?? call.arity) === 1);
          } else if (readable && spelled === member.name) {
            keep(place.kind === "member" ? verdictOnReceiver(place.object, member, file) : verdictOnName(node, member, file), node, file.path, isAssigned(place.kind === "member" ? node.parent : node));
          }
        }
      }
      return { kind: "uses", uses: uses.toSorted(byPlace), open: open.toSorted(byPlace) };
    });
  };

  return async (sites, _places, signal) => {
    if (sites.length === 0 || signal?.aborted) return sites.map(() => ({ kind: "unknown" }));
    const read = await parser();
    const unreadJvm = paths.some(isUncoveredJvmSource);
    if (hold !== undefined) {
      const held = await heldJavaProject(hold, () => Promise.resolve(read), sources, [], build);
      const files = held.files.map(({ file }) => file);
      const index = await reads?.index();
      const byPath = new Map(files.map((file) => [file.path, file]));
      return usesIn(sites, files, held.unparsed, held.project, () => (index === undefined ? provesBinding(files, held.project, held.unparsed, unreadJvm) : provesFromIndex(held.project, (question) => index.answer(question), (path) => byPath.get(path))));
    }
    return withJavaSources(read, (parse) => {
      const { files, unparsed } = parse(sources);
      const project = createJavaProject(files, build);
      return usesIn(sites, files, unparsed, project, () => provesBinding(files, project, unparsed, unreadJvm));
    });
  };
}

const RANK: readonly Verdict[] = ["ours", "open", "other"];
const strongest = (verdicts: readonly Verdict[]): Verdict => RANK.find((verdict) => verdicts.includes(verdict)) ?? "other";
const byPlace = (a: MemberUse, b: MemberUse): number => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.column - b.column);

function memberAt({ startLine, endLine, name }: ValueMemberSite, file: JavaFile | undefined, project: JavaProject): Member | undefined {
  if (file === undefined) return undefined;
  for (const type of project.typesOf(file)) {
    const declared = declarationOf(type.node, name);
    const line = declared === undefined ? 0 : declared.startPosition.row + 1;
    if (declared === undefined || line < startLine || line > endLine) continue;
    const words = declared.type === "variable_declarator" ? declared.parent!.namedChildren.find((child) => child?.type === "modifiers")?.children.map((word) => word?.text) ?? [] : [];
    const isPrivate = declared.type === "formal_parameter" || declared.type === "spread_parameter" || words.includes("private");
    const shared = declared.type === "enum_constant" || words.includes("public") || words.includes("protected");
    return { type, name, enumConstant: declared.type === "enum_constant", isStatic: declared.type === "enum_constant" || words.includes("static"), readableIn: (reader) => reader === file || (!isPrivate && (shared || reader.packageName === file.packageName)) };
  }
  return undefined;
}

/** What declares the field, the component or the enum constant of the name in a type's own body. */
function declarationOf(type: Node, name: string): Node | undefined {
  const components = recordComponentsOf(type);
  const members = (type.childForFieldName("body")?.namedChildren ?? []).flatMap((child) => (child?.type === "enum_body_declarations" ? child.namedChildren : [child]));
  const declared = [...components, ...members.flatMap((member) => (member?.type === "field_declaration" || member?.type === "constant_declaration" ? member.childrenForFieldName("declarator") : member?.type === "enum_constant" ? [member] : []))];
  return declared.find((declaration) => declaration != null && declaredName(declaration)?.text === name) ?? undefined;
}

/** What a written name is in its place: a call or a reference of a method, a member read on `object`, or a name alone; none where it declares something or names no variable. */
function placeOfName(node: Node): { kind: "call"; arity?: number } | { kind: "member"; object: Node } | { kind: "name" } | undefined {
  const parent = node.parent!;
  if (parent.type === "method_invocation" && parent.childForFieldName("name")?.id === node.id) return { kind: "call", arity: (parent.childForFieldName("arguments")?.namedChildren ?? []).filter((argument) => argument !== null && !argument.type.endsWith("comment")).length };
  if (parent.type === "method_reference" && parent.namedChildren.at(-1)?.id === node.id) return { kind: "call" };
  if (parent.type === "field_access" && parent.childForFieldName("field")?.id === node.id) return { kind: "member", object: parent.childForFieldName("object")! };
  if (NAMES_NO_VARIABLE.has(parent.type) || parent.childForFieldName("name")?.id === node.id) return undefined;
  if (parent.type === "element_value_pair" && parent.childForFieldName("key")?.id === node.id) return undefined;
  if (parent.type === "lambda_expression" && parent.childForFieldName("parameters")?.id === node.id) return undefined;
  if (parent.type === "instanceof_expression" && parent.childForFieldName("left")?.id !== node.id) return undefined;
  return { kind: "name" };
}

/** The type `T.this` names (JLS 15.8.4). */
function qualifierOfThis(object: Node): Node | undefined {
  return object.type === "field_access" && object.childForFieldName("field")?.type === "this" ? object.childForFieldName("object") ?? undefined : undefined;
}

function isAssigned(node: Node): boolean {
  let value = node;
  while (value.parent?.type === "parenthesized_expression") value = value.parent;
  return value.parent?.type === "update_expression" || (value.parent?.type === "assignment_expression" && value.parent.childForFieldName("left")?.id === value.id);
}
