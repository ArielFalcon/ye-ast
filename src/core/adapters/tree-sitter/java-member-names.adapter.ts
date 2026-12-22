import type { Node } from "web-tree-sitter";
import { compareText } from "../../domain/shared/code-node.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { DeclaredCallable, DeclaredDeclaration, DeclaredMemberNames, DeclaredMemberNamesReader, DeclaredTypeKind, FunctionValueCall, ReceiverBinding, SyntaxCall } from "../../ports/declared-member-names.port.ts";
import { recordComponentsOf } from "./java-declared-variables.ts";
import { isFunctionValueNode, javaFunctionValueCalls } from "./java-function-value-calls.ts";
import type { SourcePosition, SourceSpan } from "../../domain/shared/owning-body.ts";
import { javaReceiverBindings } from "./java-receiver-bindings.ts";
import { javaSignature } from "./java-signature.ts";
import type { JavaParser } from "./java-parser.adapter.ts";

const NONE: DeclaredMemberNames = { names: [], functionValueCalls: [], callables: [], declarations: [], receiverBindings: [], functionValues: [] };
/** Modifiers that keep a subtype from overriding a method. */
const FIXED: readonly string[] = ["static", "private", "final"];

/** Nodes that declare one name under their `name` field. */
const NAMED: readonly string[] = ["method_declaration", "enum_constant", "variable_declarator"];
/** Nodes whose `variable_declarator` children are members, not locals. */
const MEMBER_FIELDS: readonly string[] = ["field_declaration", "constant_declaration"];
/** Nodes that declare a type whose body runs code. */
const TYPES: readonly string[] = ["class_declaration", "interface_declaration", "enum_declaration", "record_declaration"];
const CALLABLES: readonly string[] = ["method_declaration", "constructor_declaration", "compact_constructor_declaration"];
/** Nodes that own the calls written in them, under their `name` field. */
const NAMED_OWNERS: readonly string[] = [...TYPES, ...CALLABLES];
/** Every type declaration, by the kind of type the language makes it. */
const TYPE_KINDS: ReadonlyMap<string, DeclaredTypeKind> = new Map([["class_declaration", "class"], ["record_declaration", "class"], ["interface_declaration", "interface"], ["annotation_type_declaration", "interface"], ["enum_declaration", "enum"]]);

/**
 * The member names a Java source declares: the methods and fields of every type, local and anonymous classes included,
 * enum constants, and a record's components, which name its accessors; every method as a callable; and the member calls
 * whose receiver one declaration types (`javaReceiverBindings`). The tree is freed before they return.
 */
export function createJavaMemberNames(createParser: () => Promise<JavaParser>): DeclaredMemberNamesReader {
  let parser: Promise<JavaParser> | undefined;
  return {
    memberNames: async (file, facts) => {
      parser ??= createParser();
      const ready = await parser;
      return facts === undefined ? derive(ready, file) : facts.ofFile("java-member-names", file, () => derive(ready, file));
    },
  };
}

function derive(parser: JavaParser, file: SourceFile): DeclaredMemberNames {
  const parsed = parser.parse(file);
  if (!parsed.ok) return NONE;
  const names = new Set<string>();
  const callables: DeclaredCallable[] = [];
  const declarations: DeclaredDeclaration[] = [];
  const calls: SyntaxCall[] = [];
  const initializedFields: NonNullable<DeclaredMemberNames["initializedFields"]>[number][] = [];
  const owners: SyntaxCall["owners"][number][] = [];
  const nameOf = (node: Node): void => {
    const name = node.childForFieldName("name");
    if (name !== null) names.add(name.text);
  };
  const declare = (node: Node, member: Node, kind: DeclaredDeclaration["kind"], signed = false): void => {
    const name = node.childForFieldName("name");
    const container = containerOf(member);
    if (name !== null) declarations.push({ name: name.text, kind, typeOrMember: true, invoked: kind === "method", span: spanOf(node), ...(container === undefined ? {} : { container }), ...(signed ? { signature: javaSignature(node, name) } : {}) });
  };
  const functionValues: SourceSpan[] = [];
  const visit = (node: Node): void => {
    const functionValue = isFunctionValueNode(node) || isAnonymousMethod(node);
    if (functionValue) functionValues.push(spanOf(node));
    const ownerName = NAMED_OWNERS.includes(node.type) || (node.type === "variable_declarator" && MEMBER_FIELDS.includes(node.parent?.type ?? "")) ? node.childForFieldName("name") : null;
    const runsInEnclosingBody = isAnonymousBody(node) || (node.type === "variable_declarator" && MEMBER_FIELDS.includes(node.parent?.type ?? "") && isAnonymousBody(node.parent?.parent));
    const owns = ownerName !== null || functionValue || runsInEnclosingBody;
    if (owns) owners.push({ ...(runsInEnclosingBody ? { runsInEnclosingBody: true as const } : {}), name: ownerName?.text ?? "", start: node.startPosition.row + 1, nameLine: (ownerName ?? node).startPosition.row + 1, nameColumn: (ownerName ?? node).startPosition.column, startColumn: node.startPosition.column, endLine: node.endPosition.row + 1, endColumn: node.endPosition.column });
    if (node.type === "method_invocation" || node.type === "object_creation_expression" || node.type === "explicit_constructor_invocation") {
      const argumentsNode = node.childForFieldName("arguments");
      const type = node.childForFieldName("type");
      const callee = node.childForFieldName("name")?.text ?? (type?.type === "generic_type" ? type.namedChildren[0]?.text : type?.text)?.split(".").at(-1);
      const anchors = [];
      let at: Node | null = node;
      while (at !== null && !["method_declaration", "constructor_declaration", "class_body", "block", "lambda_expression"].includes(at.type)) {
        anchors.push({ line: at.startPosition.row + 1, column: at.startPosition.column + 1 });
        at = at.parent;
      }
      const named = node.childForFieldName("name") ?? type;
      if (named !== null) anchors.push({ line: named.startPosition.row + 1, column: named.startPosition.column + 1 });
      calls.push({ anchors, kind: node.type === "object_creation_expression" ? "instantiates" : "calls", ...(callee === undefined ? {} : { callee }), line: node.startPosition.row + 1, column: node.startPosition.column + 1, name: node.type === "object_creation_expression" ? (type?.type === "generic_type" ? type.namedChildren[0]?.text : type?.text) ?? "new" : file.content.slice(node.startIndex, argumentsNode?.startIndex ?? node.endIndex).trim(), owners: [...owners] });
    }
    if (node.type === "method_reference") {
      const receiver = node.namedChildren[0];
      const member = node.namedChildren.at(-1);
      const constructor = node.children.some((child) => child?.type === "new");
      const name = constructor ? receiver?.text.split(".").at(-1) : member?.text;
      if (name !== undefined) calls.push({ kind: "references", name, callee: name, line: node.startPosition.row + 1, column: node.startPosition.column + 1, anchors: [{ line: (constructor ? receiver : member)!.startPosition.row + 1, column: (constructor ? receiver : member)!.startPosition.column + 1 }], owners: [...owners] });
    }
    if (node.type === "variable_declarator" && MEMBER_FIELDS.includes(node.parent?.type ?? "") && node.childForFieldName("value") !== null && ownerName !== null) initializedFields.push({ name: ownerName.text, start: node.parent!.startPosition.row + 1, nameLine: ownerName.startPosition.row + 1 });
    if (node.type === "variable_declarator" ? MEMBER_FIELDS.includes(node.parent?.type ?? "") : NAMED.includes(node.type)) nameOf(node);
    if (CALLABLES.includes(node.type)) {
      const name = node.childForFieldName("name");
      const modifiers = node.namedChildren.find((child) => child?.type === "modifiers")?.children ?? [];
      if (name !== null) callables.push({ ...(node.type === "method_declaration" ? {} : { construction: true as const }), name: name.text, start: node.startPosition.row + 1, nameLine: name.startPosition.row + 1, body: node.childForFieldName("body") !== null, overridable: node.type === "method_declaration" && !modifiers.some((modifier) => FIXED.includes(modifier?.type ?? "")) });
      declare(node, node, "method", true);
    }
    const type = TYPE_KINDS.get(node.type);
    if (type !== undefined) declare(node, node, type, true);
    if (node.type === "annotation_type_element_declaration") declare(node, node, "method", true);
    if (node.type === "enum_constant") declare(node, node, "enum_member");
    if (node.type === "constant_declaration" || node.type === "field_declaration") {
      const words = node.namedChildren.find((child) => child?.type === "modifiers")?.children.map((word) => word?.type) ?? [];
      const constant = node.type === "constant_declaration" || ["static", "final"].every((word) => words.includes(word));
      for (const declarator of node.childrenForFieldName("declarator")) if (declarator !== null) declare(declarator, node, constant ? "constant" : "field");
    }
    for (const component of recordComponentsOf(node)) {
      const declarator = component.type === "spread_parameter" ? component.namedChildren.find((child) => child?.type === "variable_declarator") ?? component : component;
      nameOf(declarator);
      declare(declarator, component, "field");
    }
    for (const child of node.namedChildren) if (child !== null) visit(child);
    if (owns) owners.pop();
  };
  let functionValueCalls: FunctionValueCall[];
  let receiverBindings: ReceiverBinding[];
  try {
    visit(parsed.value.root);
    functionValueCalls = javaFunctionValueCalls(parsed.value.root);
    receiverBindings = javaReceiverBindings(parsed.value.root);
  } finally {
    parsed.value.dispose();
  }
  return { names: [...names].sort(compareText), functionValueCalls, callables, declarations, receiverBindings, calls, functionValues, initializedFields };
}

const startOf = (node: Node): SourcePosition => ({ line: node.startPosition.row + 1, column: node.startPosition.column });
const spanOf = (node: Node): SourceSpan => ({ start: startOf(node), end: { line: node.endPosition.row + 1, column: node.endPosition.column } });

/** Where the declaration that holds `member` starts: the type, the enum constant or the callable around it, the anonymous body it is written in, or the file's package. */
function containerOf(member: Node): SourcePosition | undefined {
  let top = member;
  for (let around = member.parent; around !== null; around = around.parent) {
    if (TYPE_KINDS.has(around.type) || CALLABLES.includes(around.type) || around.type === "enum_constant" || isAnonymousBody(around)) return startOf(around);
    top = around;
  }
  const inPackage = top.namedChildren.find((child) => child?.type === "package_declaration");
  return inPackage === null || inPackage === undefined ? undefined : startOf(inPackage);
}

function isAnonymousMethod(node: Node): boolean {
  return node.type === "method_declaration" && isAnonymousBody(node.parent);
}

function isAnonymousBody(node: Node | null | undefined): boolean {
  return node?.type === "class_body" && node.parent?.type === "object_creation_expression";
}
