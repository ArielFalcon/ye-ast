import { ArrowFunction, AST, ASTWithSource, BindingPipe, Interpolation, LiteralMap, LiteralPrimitive, RegularExpressionLiteral, TemplateLiteralElement, type TmplAstNode } from "@angular/compiler";

/** The words of Angular's expression syntax. */
const KEYWORDS: ReadonlySet<string> = new Set(["true", "false", "null", "undefined", "this", "typeof", "void", "in", "instanceof"]);
/** A word that may be a name. */
export const WORD = /(?!\$\{)[\p{ID_Start}$_#][\p{ID_Continue}$]*/gu;

/**
 * The words the expressions of a template write that `read`, the offsets of the names its walk placed, does not hold and
 * nothing here tells to be another thing: a keyword, a text, the key of an object, a pipe or the parameter of an arrow
 * function. The expressions come from every node the parser gives, whether the walk visits it or not.
 */
export function unreadNames(nodes: readonly TmplAstNode[], text: string, read: ReadonlySet<number>): { name: string; offset: number }[] {
  const expressions: { start: number; end: number }[] = [];
  const texts: { start: number; end: number }[] = [];
  const named = new Set<number>();
  const seen = new Set<object>();
  const pending: unknown[] = [...nodes];
  while (pending.length > 0) {
    const node = pending.pop();
    if (typeof node !== "object" || node === null || seen.has(node)) continue;
    seen.add(node);
    if (node instanceof ASTWithSource) expressions.push(...(node.ast instanceof Interpolation ? node.ast.expressions : [node.ast as AST]).map(({ sourceSpan }) => sourceSpan));
    if ((node instanceof LiteralPrimitive && typeof node.value === "string") || node instanceof TemplateLiteralElement || node instanceof RegularExpressionLiteral) texts.push(node.sourceSpan);
    if (node instanceof BindingPipe) named.add(node.nameSpan.start);
    if (node instanceof LiteralMap) texts.push(...node.keys.flatMap((key) => (key.kind === "property" ? [key.sourceSpan] : [])));
    if (node instanceof ArrowFunction) for (const { sourceSpan } of node.parameters) named.add(sourceSpan.start);
    pending.push(...Object.values(node));
  }
  const inText = (offset: number): boolean => texts.some(({ start, end }) => start <= offset && offset < end);
  const found = new Map<number, string>();
  for (const { start, end } of expressions) {
    for (const { 0: name, index } of text.slice(start, end).matchAll(WORD)) {
      const offset = start + index;
      if (!KEYWORDS.has(name) && !read.has(offset) && !named.has(offset) && !inText(offset)) found.set(offset, name);
    }
  }
  return [...found].map(([offset, name]) => ({ name, offset }));
}
