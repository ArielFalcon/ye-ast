import type { Node } from "web-tree-sitter";

const KEPT_MODIFIERS: readonly string[] = ["public", "protected", "private", "static", "abstract"];
const PARAMETERS: readonly string[] = ["formal_parameter", "spread_parameter"];
const CLAUSES: readonly string[] = ["superclass", "super_interfaces", "extends_interfaces", "throws"];
/** Nodes no signature states; the kept modifiers of a declaration are read apart. */
const LEFT_OUT: readonly string[] = ["modifiers", "annotation", "marker_annotation", "line_comment", "block_comment"];

/** The `signature` of a method, a constructor or a type declaration (RFC-0041 §3.10), its parts in the order Java writes them. */
export function javaSignature(declaration: Node, name: Node): string {
  const children = declaration.children.filter((child) => child !== null);
  const field = (named: string): string => {
    const node = declaration.childForFieldName(named);
    return node === null ? "" : tokensOf(node);
  };
  const modifiers = (children.find(({ type }) => type === "modifiers")?.children ?? []).flatMap((modifier) => (modifier !== null && KEPT_MODIFIERS.includes(modifier.type) ? [modifier.type] : []));
  const generics = field("type_parameters");
  const precedes = (declaration.childForFieldName("type_parameters")?.startIndex ?? 0) < name.startIndex;
  const before = [...modifiers, precedes ? generics : "", field("type")].filter((part) => part !== "").map((part) => `${part} `).join("");
  const list = declaration.childForFieldName("parameters");
  const parameters = list === null ? "" : `(${list.namedChildren.flatMap((parameter) => (parameter !== null && PARAMETERS.includes(parameter.type) ? [tokensOf(parameter)] : [])).join(", ")})`;
  const clauses = children.filter(({ type }) => CLAUSES.includes(type)).map((clause) => ` ${tokensOf(clause)}`).join("");
  return `${before}${name.text}${precedes ? "" : generics}${parameters}${field("dimensions")}${clauses}`;
}

/** The tokens under a node on one line, spaced by what they are and never by how the source lays them out. */
function tokensOf(node: Node): string {
  let text = "";
  const visit = (at: Node): void => {
    if (LEFT_OUT.includes(at.type)) return;
    if (at.childCount === 0) text += `${isSpaced(text, at.text) ? " " : ""}${at.text}`;
    for (const child of at.children) if (child !== null) visit(child);
  };
  visit(node);
  return text;
}

/** A space precedes every token but punctuation, one opening the text or a type argument list, and a qualified name's next part. */
function isSpaced(text: string, token: string): boolean {
  return !/^[.<>,[\]]/.test(token) && !/(?:^|<|(?<!\.)\.)$/.test(text);
}
