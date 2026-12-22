import ts from "typescript";
import type { HeldValue } from "../../ports/declared-member-names.port.ts";
import type { SourcePosition, SourceSpan } from "../../domain/shared/owning-body.ts";
import { isFunctionValueNode } from "./function-value-calls.ts";
import { propertyNameText, unwrapped } from "./syntax.ts";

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
