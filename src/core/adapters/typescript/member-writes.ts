import ts from "typescript";
import { unwrapped } from "./syntax.ts";

/** Which argument of a reflective call states the members it writes: its second as a key, the keys of its later ones, or none. */
type MemberForm = "key" | "keys" | "unstated";

/** The language's own calls that write through their first argument. */
const WRITING_CALLS: ReadonlyMap<string, ReadonlyMap<string, MemberForm>> = new Map([
  ["Object", new Map<string, MemberForm>([["defineProperty", "key"], ["defineProperties", "keys"], ["assign", "keys"], ["setPrototypeOf", "unstated"]])],
  ["Reflect", new Map<string, MemberForm>([["set", "key"], ["defineProperty", "key"], ["deleteProperty", "key"], ["setPrototypeOf", "unstated"]])],
]);

/** A place a source writes: what a store, an update, a `delete`, an iteration or a destructuring writes into, or the object a reflective call writes members of. */
export interface Write {
  expression: ts.Expression;
  /** What a plain assignment stores; absent where no one expression states it. */
  value?: ts.Expression;
  /** The members a writing call states; absent for a store, whose member is the last link of its expression. */
  members?: readonly string[] | "unstated";
  /** What a writing call takes its members from: a key, or the objects whose keys it writes. */
  from?: { key: ts.Expression } | { keysOf: readonly ts.Expression[] };
}

/** Every write of a tree, in source order. */
export function writesIn(tree: ts.SourceFile): Write[] {
  const writes: Write[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const targets = assigned(node.left);
      writes.push(...(targets.length === 1 && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && targets[0]!.expression === unwrapped(node.left) ? [{ ...targets[0]!, value: node.right }] : targets));
    }
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) writes.push({ expression: node.operand });
    if (ts.isDeleteExpression(node)) writes.push({ expression: node.expression });
    if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) writes.push(...assigned(node.initializer));
    if (ts.isCallExpression(node) && node.arguments[0] !== undefined) {
      const callee = unwrapped(node.expression);
      const form = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) ? WRITING_CALLS.get(callee.expression.text)?.get(callee.name.text) : undefined;
      if (form !== undefined) writes.push({ expression: node.arguments[0], ...statedMembers(form, node.arguments.slice(1)) });
    }
    node.forEachChild(visit);
  };
  visit(tree);
  return writes;
}

/** The members a writing call names: its literal key, or the static keys of its object literals; unstated otherwise. */
function statedMembers(form: MemberForm, rest: readonly ts.Expression[]): Required<Pick<Write, "members">> & Pick<Write, "from"> {
  const values = rest.map(unwrapped);
  if (form === "unstated" || values[0] === undefined) return { members: "unstated" };
  if (form === "key") return { members: ts.isStringLiteralLike(values[0]) || ts.isNumericLiteral(values[0]) ? [values[0].text] : "unstated", from: { key: values[0] } };
  const from = { keysOf: values };
  const keys: string[] = [];
  for (const value of values) {
    if (!ts.isObjectLiteralExpression(value)) return { members: "unstated", from };
    for (const property of value.properties) {
      if (ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name) || ts.isPrivateIdentifier(property.name)) return { members: "unstated", from };
      keys.push(property.name.text);
    }
  }
  return { members: keys, from };
}

/** The expressions a store writes: itself, or each element of a destructuring pattern. */
function assigned(target: ts.Expression): Write[] {
  const inner = unwrapped(target);
  if (ts.isArrayLiteralExpression(inner)) return inner.elements.flatMap((element) => assigned(ts.isSpreadElement(element) ? element.expression : element));
  if (ts.isObjectLiteralExpression(inner)) {
    return inner.properties.flatMap((property) => (ts.isPropertyAssignment(property) ? assigned(property.initializer) : ts.isSpreadAssignment(property) ? assigned(property.expression) : ts.isShorthandPropertyAssignment(property) ? [{ expression: property.name }] : []));
  }
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.EqualsToken) return assigned(inner.left);
  return [{ expression: inner }];
}
