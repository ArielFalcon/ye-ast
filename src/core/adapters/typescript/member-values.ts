import ts from "typescript";
import type { HeldValue, MemberWrite } from "../../ports/declared-member-names.port.ts";
import type { SourcePosition, SourceSpan } from "../../domain/shared/owning-body.ts";
import { annotated, isFunctionValueNode } from "./function-value-calls.ts";
import { writesIn } from "./member-writes.ts";
import { isStatic, lineOf, ownBindings, propertyNameText, thisClass, unwrapped } from "./syntax.ts";

const LOGICAL: readonly ts.SyntaxKind[] = [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken];

/** What the properties, variables and accessors of a source hold, but for the plain data no call runs. */
export function heldValuesOf(tree: ts.SourceFile): HeldValue[] {
  const positionOf = (at: number): SourcePosition => {
    const { line, character } = tree.getLineAndCharacterOfPosition(at);
    return { line: line + 1, column: character };
  };
  const spanOf = (node: ts.Node): SourceSpan => ({ start: positionOf(node.getStart(tree)), end: positionOf(node.getEnd()) });
  const held: HeldValue[] = [];
  const visit = (node: ts.Node): void => {
    const name = (ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node) || ts.isAccessor(node)) ? propertyNameText(node.name) : ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) ? node.name.text : undefined;
    if (name !== undefined && ts.isGetAccessor(node)) held.push({ name, span: spanOf(node), holds: "returned", runs: [] });
    const initializer = ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node) ? node.initializer : undefined;
    if (name !== undefined && initializer !== undefined && !isData(initializer)) {
      const value = unwrapped(initializer);
      const functions = functionsOf(value);
      const made = ts.isCallExpression(value) || ts.isNewExpression(value);
      held.push({
        name,
        span: spanOf(node),
        holds: functions !== undefined ? "function" : made ? "made" : "other",
        runs: (functions ?? (made ? (value.arguments ?? []).map(unwrapped).filter(isFunctionValueNode) : [])).map(spanOf),
        ...(made ? { maker: positionOf(value.getStart(tree)) } : {}),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return held;
}

/** The functions an expression is, whichever branch it takes; none when a branch is anything else. */
function functionsOf(expression: ts.Expression): readonly ts.Expression[] | undefined {
  const value = unwrapped(expression);
  if (isFunctionValueNode(value)) return [value];
  const branches = ts.isConditionalExpression(value) ? [value.whenTrue, value.whenFalse] : ts.isBinaryExpression(value) && LOGICAL.includes(value.operatorToken.kind) ? [value.left, value.right] : undefined;
  const functions = branches?.map(functionsOf);
  return functions?.every((each) => each !== undefined) ? functions.flat() : undefined;
}

/** Whether an expression writes out a value that is no function: a literal, a template, a negation or arithmetic. */
function isData(expression: ts.Expression): boolean {
  const value = unwrapped(expression);
  return ts.isLiteralExpression(value) || ts.isTemplateExpression(value) || ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value) || ts.isPrefixUnaryExpression(value) || ts.isPostfixUnaryExpression(value) || ts.isTypeOfExpression(value) ||
    [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(value.kind) || (ts.isIdentifier(value) && value.text === "undefined") ||
    (ts.isBinaryExpression(value) && !LOGICAL.includes(value.operatorToken.kind) && value.operatorToken.kind !== ts.SyntaxKind.CommaToken && (value.operatorToken.kind < ts.SyntaxKind.FirstAssignment || value.operatorToken.kind > ts.SyntaxKind.LastAssignment));
}

/**
 * The writes of a source that may give a member, or a variable of its top level, another function than its declaration
 * states: what `writesIn` reads, but for the data it stores, and each decorated field, which whoever reads the decorator
 * writes. An unnamed write on an object no annotation, construction or `this` types is left out: it says nothing of what it writes.
 */
export function memberWritesOf(tree: ts.SourceFile): MemberWrite[] {
  const writes: MemberWrite[] = [];
  const variables = new Set(tree.statements.flatMap((statement) => (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const) === 0 ? statement.declarationList.declarations.flatMap(({ name }) => (ts.isIdentifier(name) ? [name.text] : [])) : [])));
  const add = (object: ts.Expression, member: string | undefined, at: ts.Node): void => {
    const on = holderOf(object, tree);
    if (member !== undefined || on.kind !== "any") writes.push({ ...(member === undefined ? {} : { member }), line: lineOf(tree, at), on });
  };
  for (const { expression, value, members } of writesIn(tree)) {
    if (value !== undefined && isData(value)) continue;
    const target = unwrapped(expression);
    if (members !== undefined) for (const member of members === "unstated" ? [undefined] : members) add(target, member, expression);
    else if (ts.isPropertyAccessExpression(target)) add(target.expression, target.name.text, target);
    else if (ts.isElementAccessExpression(target)) {
      const key = unwrapped(target.argumentExpression);
      if (!ts.isNumericLiteral(key)) add(target.expression, ts.isStringLiteralLike(key) ? key.text : undefined, target);
    } else if (ts.isIdentifier(target) && variables.has(target.text)) writes.push({ member: target.text, line: lineOf(tree, target), on: { kind: "top-level" } });
  }
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyDeclaration(node) && !isStatic(node) && (ts.getDecorators(node)?.length ?? 0) > 0) {
      const member = propertyNameText(node.name);
      if (member !== undefined) writes.push({ member, line: lineOf(tree, node), on: { kind: "class", line: lineOf(tree, (node.parent as ts.ClassLikeDeclaration).name ?? node.parent) } });
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return writes.sort((a, b) => a.line - b.line);
}

/** The object a write changes, by the class around `this`, or by the type a name's annotation or construction states. */
function holderOf(expression: ts.Expression, tree: ts.SourceFile): MemberWrite["on"] {
  const object = unwrapped(expression);
  if (object.kind === ts.SyntaxKind.ThisKeyword) {
    const owner = thisClass(object);
    return owner === undefined ? { kind: "any" } : { kind: "class", line: lineOf(tree, owner.name ?? owner) };
  }
  if (!ts.isIdentifier(object)) return { kind: "any" };
  for (let at: ts.Node = object.parent; at !== undefined; at = at.parent) {
    const binding = ownBindings(at).get(object.text);
    if (binding === undefined) continue;
    const { declaration, initializer } = binding;
    const made = initializer === undefined ? undefined : unwrapped(initializer);
    const type = ts.isParameter(declaration) || ts.isVariableDeclaration(declaration) ? annotated(declaration.type, tree)?.type : undefined;
    const name = type ?? (made !== undefined && ts.isNewExpression(made) && ts.isIdentifier(made.expression) ? made.expression.text : undefined);
    return name === undefined ? { kind: "any" } : { kind: "type", name };
  }
  return { kind: "any" };
}
