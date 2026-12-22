import ts from "typescript";
import type { DeclaredType, MethodPlace, OutsideValue, ReceiverCallSite, ReceiverMethod } from "../../ports/import-origins.port.ts";
import type { CellFactory, FrameworkValueCells } from "../../ports/framework-cells.port.ts";
import type { BoundFile } from "./lexical-bindings.ts";
import { annotated, isWritten, localReceivers, namesMember } from "./function-value-calls.ts";
import { typeScopeOf } from "./syntax-names.ts";
import { hasModifier, isStatic, lineOf, seenThrough, thisClass } from "./syntax.ts";

export const RECEIVER_TYPE_CAUSES = ["own-instance", "root-binding", "dynamic-scope", "type-assertion", "untyped-declaration", "destructured", "union", "type-parameter", "structural-type", "outside-call-result", "undeclared-return", "member-type", "computed-receiver", "ambiguous-place", "unparsed"] as const;
export type ReceiverTypeCause = (typeof RECEIVER_TYPE_CAUSES)[number];
export type ReceiverTypeProof = "value" | "declared";
export type ReceiverType =
  | { kind: "repository"; file: string; line: number; name: string; nominal: boolean; proof: ReceiverTypeProof }
  | { kind: "package"; module: string; name: string; proof: ReceiverTypeProof }
  | { kind: "global"; name: string; primitive?: true; proof: ReceiverTypeProof }
  | { kind: "cell"; module: string; name: string; members: ReadonlySet<string>; kept: boolean }
  | { kind: "unknown"; cause: ReceiverTypeCause };
export interface ReceiverTypingDeps {
  cells?: FrameworkValueCells;
  factoryOf?(file: string, callee: ts.Expression): Promise<CellFactory | undefined>;
  treeOf(file: string): ts.SourceFile | undefined;
  boundOf(file: string): BoundFile;
  outsideTypeOf(file: string, head: ts.Identifier, member?: string): Promise<DeclaredType>;
  repositoryTypeOf(file: string, name: ts.EntityName | ts.Expression): Promise<{ file: string; node: ts.ClassLikeDeclaration | ts.InterfaceDeclaration } | undefined>;
  callableOf(file: string, callee: ts.Expression): Promise<readonly ts.SignatureDeclaration[] | undefined>;
  candidatesOf(file: string, node: ts.ClassLikeDeclaration | ts.InterfaceDeclaration, member: string): Promise<readonly MethodPlace[] | undefined>;
  memberOf(file: string, node: ts.ClassLikeDeclaration | ts.InterfaceDeclaration, member: string): Promise<ts.Declaration | undefined>;
  keywordTypeOf(kind: ts.SyntaxKind): string | undefined;
  /** Whether the repository declares the library type `global`, or may replace the member its values have by that name. */
  replaces(global: string, member: string): boolean;
  nominal(node: ts.ClassLikeDeclaration | ts.InterfaceDeclaration): boolean;
}
/** This pack's value reading cannot return method, generated, supplied, bound, open or repositoryWide answers. */
export interface ReceiverTyping {
  typeAt(site: ReceiverCallSite): Promise<ReceiverType>;
  methodAt(site: ReceiverCallSite): Promise<ReceiverMethod>;
}
const unknown = (cause: ReceiverTypeCause): ReceiverType => ({ kind: "unknown", cause });
const UNKNOWN: ReceiverMethod = { kind: "unknown" };

/** The library type of a literal or of a keyword annotation, which holds a primitive unless the language makes the value an object. */
const library = (name: string, proof: ReceiverTypeProof): ReceiverType => ({ kind: "global", name, ...(name === "Array" || name === "RegExp" ? {} : { primitive: true }), proof });
const declared = (type: ReceiverType): ReceiverType => type.kind === "unknown" || type.kind === "cell" ? type : { ...type, proof: "declared" };

export function createReceiverTyping(deps: ReceiverTypingDeps): ReceiverTyping {
  async function named(file: string, name: ts.EntityName | ts.Expression, proof: ReceiverTypeProof): Promise<ReceiverType> {
    const repository = await deps.repositoryTypeOf(file, name);
    if (repository !== undefined && repository.node.name !== undefined) return { kind: "repository", file: repository.file, line: lineOf(repository.node.getSourceFile(), repository.node.name), name: repository.node.name.text, nominal: deps.nominal(repository.node), proof };
    let head: ts.Node = name;
    const parts: string[] = [];
    while (ts.isQualifiedName(head) || ts.isPropertyAccessExpression(head)) {
      parts.unshift(ts.isQualifiedName(head) ? head.right.text : head.name.text);
      head = ts.isQualifiedName(head) ? head.left : head.expression;
    }
    if (!ts.isIdentifier(head) || parts.length > 1) return unknown("ambiguous-place");
    const outside = await deps.outsideTypeOf(file, head, parts[0]);
    if (outside.kind === "package" || outside.kind === "global") return { ...outside, proof };
    const declarations = typeScopeOf(head);
    return unknown(declarations?.some((node) => ts.isTypeParameterDeclaration(node) || !ts.isSourceFile(node.parent)) ? "type-parameter" : declarations?.some(ts.isTypeAliasDeclaration) ? "structural-type" : "ambiguous-place");
  }
  async function annotation(file: string, node: ts.TypeNode): Promise<ReceiverType> {
    const read = annotated(node, node.getSourceFile());
    if (read === undefined) return unknown(ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node) ? "union" : "structural-type");
    if (read.scoped) return unknown("type-parameter");
    let inner = node;
    for (;;) {
      if (ts.isParenthesizedTypeNode(inner) || ts.isTypeOperatorNode(inner)) inner = inner.type;
      else if (ts.isUnionTypeNode(inner)) inner = inner.types.find((part) => part.kind !== ts.SyntaxKind.UndefinedKeyword && !(ts.isLiteralTypeNode(part) && part.literal.kind === ts.SyntaxKind.NullKeyword))!;
      else break;
    }
    const keyword = deps.keywordTypeOf(inner.kind);
    if (keyword !== undefined || ts.isArrayTypeNode(inner)) return library(keyword ?? "Array", "declared");
    return ts.isTypeReferenceNode(inner) ? named(file, inner.typeName, "declared") : unknown("structural-type");
  }
  async function declaration(file: string, node: ts.Declaration, site: ReceiverCallSite, depth: number): Promise<ReceiverType> {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node) || ts.isPropertySignature(node) || ts.isGetAccessorDeclaration(node)) {
      if (node.type !== undefined) return annotation(file, node.type);
      if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node)) && node.initializer !== undefined) {
        const type = await expression(file, node.initializer, site, depth + 1);
        const initializer = receiverExpression(node.initializer);
        if (type.kind === "unknown" && (type.cause === "untyped-declaration" || type.cause === "outside-call-result") && ts.isCallExpression(initializer)) {
          const factory = await deps.factoryOf?.(file, initializer.expression);
          const cell = factory === undefined ? undefined : deps.cells?.typeOf?.(factory);
          if (cell !== undefined) return { kind: "cell", module: factory!.module, name: cell.name, members: cell.members, kept: keepsInitializer(node) };
        }
        if (type.kind === "global" && type.primitive === true && !keepsInitializer(node)) return { kind: "global", name: type.name, proof: "declared" };
        return declared(type);
      }
    }
    return unknown("untyped-declaration");
  }
  async function expression(file: string, value: ts.Expression, site: ReceiverCallSite, depth: number): Promise<ReceiverType> {
    if (depth >= 8) return unknown("computed-receiver");
    const inner = receiverExpression(value);
    if (inner !== value) return expression(file, inner, site, depth);
    if (ts.isAsExpression(value) || ts.isTypeAssertionExpression(value)) return ts.isTypeReferenceNode(value.type) && ts.isIdentifier(value.type.typeName) && value.type.typeName.text === "const" ? expression(file, value.expression, site, depth) : unknown("type-assertion");
    if (value.kind === ts.SyntaxKind.ThisKeyword || value.kind === ts.SyntaxKind.SuperKeyword) return unknown("own-instance");
    if (ts.isNewExpression(value)) return named(file, value.expression, "value");
    const literal = ts.isStringLiteralLike(value) || ts.isTemplateExpression(value) ? "String" : ts.isArrayLiteralExpression(value) ? "Array" : ts.isRegularExpressionLiteral(value) ? "RegExp" : ts.isNumericLiteral(value) ? "Number" : ts.isBigIntLiteral(value) ? "BigInt" : value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword ? "Boolean" : undefined;
    if (literal !== undefined) return library(literal, "value");
    if (value.kind === ts.SyntaxKind.NullKeyword || ts.isIdentifier(value) && value.text === "undefined") return unknown("untyped-declaration");
    if (ts.isObjectLiteralExpression(value) || ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isClassExpression(value)) return unknown("structural-type");
    if (ts.isIdentifier(value)) {
      const bound = deps.boundOf(file);
      const identifier = bound.identifierAt(value.getStart(), value.text);
      const binding = identifier === undefined ? undefined : bound.bindingOf(identifier);
      if (binding?.kind === "dynamic") return unknown("dynamic-scope");
      if (binding?.kind !== "declared" || binding.declarations.length !== 1) return unknown("root-binding");
      const node = binding.declarations[0]!;
      if (ts.isBindingElement(node) || ts.isVariableDeclaration(node) && (ts.isCatchClause(node.parent) || ts.isVariableDeclarationList(node.parent) && (ts.isForOfStatement(node.parent.parent) || ts.isForInStatement(node.parent.parent)))) return unknown("destructured");
      if (!ts.isVariableDeclaration(node) && !ts.isParameter(node)) return unknown("root-binding");
      const holds = localReceivers(deps.treeOf(file)!).receiverBindings.find((entry) => entry.line === site.line && entry.column === site.column && entry.receiver === value.text)?.holds;
      if (holds !== undefined && !writtenThrough(value, bound)) {
        if (holds.kind === "literal") return library(holds.type, "value");
        if (holds.kind === "constructed" || holds.kind === "declared") {
          const tree = deps.treeOf(file)!;
          const at = holds.kind === "constructed" ? tree.getPositionOfLineAndCharacter(holds.line - 1, holds.column - 1) : undefined;
          let name: ts.Identifier | undefined;
          const visit = (node: ts.Node): void => {
            if (at !== undefined && ts.isNewExpression(node) && node.getStart(tree) === at && ts.isIdentifier(node.expression) && node.expression.text === holds.name) name = node.expression;
            else if (at === undefined && ts.isIdentifier(node) && node.text === holds.name && lineOf(tree, node) === holds.line) name = node;
            else node.forEachChild(visit);
          };
          visit(tree);
          if (name !== undefined) return named(file, name, "value");
        }
      }
      return declaration(file, node, site, depth);
    }
    if (ts.isPropertyAccessExpression(value)) {
      let owner: { file: string; node: ts.ClassLikeDeclaration | ts.InterfaceDeclaration } | undefined;
      if (value.expression.kind === ts.SyntaxKind.ThisKeyword) {
        const cls = thisClass(value);
        if (cls !== undefined) owner = { file, node: cls };
      } else {
        const type = await expression(file, value.expression, site, depth + 1);
        if (type.kind !== "repository") return unknown(type.kind === "unknown" ? type.cause : "member-type");
        const tree = deps.treeOf(type.file);
        const node = tree === undefined ? undefined : repositoryNode(tree, type);
        if (node !== undefined) owner = { file: type.file, node };
      }
      const member = owner === undefined ? undefined : await deps.memberOf(owner.file, owner.node, value.name.text);
      return member === undefined ? unknown("ambiguous-place") : declaration(member.getSourceFile().fileName.replace(/^\//, ""), member, site, depth);
    }
    if (ts.isCallExpression(value)) {
      const signatures = await deps.callableOf(file, value.expression);
      if (signatures === undefined || signatures.length === 0) return unknown("outside-call-result");
      const first = signatures[0]!;
      const async = hasModifier(first, ts.SyntaxKind.AsyncKeyword);
      const generator = "asteriskToken" in first && first.asteriskToken !== undefined;
      if (async || generator) return { kind: "global", name: generator ? async ? "AsyncGenerator" : "Generator" : "Promise", proof: "declared" };
      if (first.type === undefined || signatures.some((signature) => signature.type?.getText() !== first.type!.getText())) return unknown("undeclared-return");
      return annotation(first.getSourceFile().fileName.replace(/^\//, ""), first.type);
    }
    let alternatives: readonly [ts.Expression, ts.Expression] | undefined;
    if (ts.isConditionalExpression(value)) alternatives = [value.whenTrue, value.whenFalse];
    if (ts.isBinaryExpression(value) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(value.operatorToken.kind)) alternatives = [value.left, value.right];
    if (alternatives !== undefined) {
      const [left, right] = await Promise.all(alternatives.map((operand) => expression(file, operand, site, depth + 1)));
      return left?.kind !== "unknown" && right?.kind !== "unknown" && JSON.stringify(declared(left!)) === JSON.stringify(declared(right!)) ? declared(left!) : unknown("union");
    }
    return unknown("computed-receiver");
  }
  async function typeAt(site: ReceiverCallSite): Promise<ReceiverType> {
    const tree = deps.treeOf(site.file);
    if (tree === undefined) return unknown("unparsed");
    const matches: ts.PropertyAccessExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const at = tree.getLineAndCharacterOfPosition(node.getStart(tree));
        if (at.line + 1 === site.line && at.character + 1 === site.column && node.expression.name.text === site.member) matches.push(node.expression);
      }
      node.forEachChild(visit);
    };
    visit(tree);
    return matches.length === 1 ? expression(site.file, matches[0]!.expression, site, 0) : unknown("ambiguous-place");
  }
  return {
    typeAt,
    async methodAt(site) {
      const type = await typeAt(site);
      const noFunctionValue = !["call", "apply", "bind"].includes(site.member);
      const holds: OutsideValue | undefined = (type.kind === "global" && type.primitive === true && !deps.replaces(type.name, site.member)) || (type.kind === "cell" && type.kept) ? "library" : undefined;
      if (type.kind === "global" || type.kind === "package") return { kind: "outside", type: type.kind === "global" ? type.name : `${type.module}#${type.name}`, ...(type.kind === "global" ? { global: true } : { module: type.module }), ...(noFunctionValue ? { noFunctionValue: true } : {}), ...(type.proof === "value" ? { exact: true } : {}), ...(holds === undefined ? {} : { holds }) };
      if (type.kind === "cell") return type.members.has(site.member) ? { kind: "outside", type: `${type.module}#${type.name}`, module: type.module, ...(noFunctionValue ? { noFunctionValue: true } : {}), ...(holds === undefined ? {} : { holds }) } : UNKNOWN;
      if (type.kind !== "repository" || !type.nominal) return UNKNOWN;
      const tree = deps.treeOf(type.file);
      const node = tree === undefined ? undefined : repositoryNode(tree, type);
      const candidates = node === undefined ? undefined : await deps.candidatesOf(type.file, node, site.member);
      return candidates === undefined || candidates.length === 0 ? UNKNOWN : { kind: "unproven", candidates };
    },
  };
}

/** Whether nothing stores another value in a declaration after its initializer: a `const`, or a `readonly`, `private` or `#` property its class stores nothing into. */
function keepsInitializer(node: ts.Declaration): boolean {
  if (ts.isVariableDeclaration(node)) return ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const;
  if (!ts.isPropertyDeclaration(node) || ts.isComputedPropertyName(node.name)) return false;
  if (!ts.isPrivateIdentifier(node.name) && !hasModifier(node, ts.SyntaxKind.ReadonlyKeyword) && !hasModifier(node, ts.SyntaxKind.PrivateKeyword)) return false;
  const name = node.name.text;
  let kept = true;
  const visit = (inner: ts.Node): void => {
    if (namesMember(inner, name) && (ts.isCallExpression(inner) || (ts.isExpression(inner) && isWritten(inner)))) kept = false;
    else inner.forEachChild(visit);
  };
  visit(node.parent);
  return kept;
}

function writtenThrough(value: ts.Identifier, bound: BoundFile): boolean {
  let scope: ts.Node = value;
  while (scope.parent !== undefined && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
  const identifier = bound.identifierAt(value.getStart(), value.text);
  if (identifier === undefined) return true;
  const binding = bound.bindingOf(identifier);
  if (binding.kind !== "declared") return true;
  let written = false;
  const visit = (node: ts.Node): void => {
    const target = ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment ? node.left : ts.isDeleteExpression(node) ? node.expression : (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator) ? node.operand : undefined;
    if (target !== undefined && (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) && ts.isIdentifier(target.expression)) {
      const root = bound.identifierAt(target.expression.getStart(), target.expression.text);
      const other = root === undefined ? undefined : bound.bindingOf(root);
      if (other?.kind === "declared" && other.symbol === binding.symbol) written = true;
    }
    node.forEachChild(visit);
  };
  visit(scope);
  return written;
}

function repositoryNode(tree: ts.SourceFile, type: Extract<ReceiverType, { kind: "repository" }>): ts.ClassDeclaration | ts.InterfaceDeclaration | undefined {
  let found: ts.ClassDeclaration | ts.InterfaceDeclaration | undefined;
  const visit = (node: ts.Node): void => {
    if ((ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name?.text === type.name && lineOf(tree, node.name) === type.line) found = node;
    else node.forEachChild(visit);
  };
  visit(tree);
  return found;
}

function receiverExpression(value: ts.Expression): ts.Expression {
  const inner = seenThrough(value);
  return (ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) && ts.isTypeReferenceNode(inner.type) && ts.isIdentifier(inner.type.typeName) && inner.type.typeName.text === "const" ? receiverExpression(inner.expression) : inner;
}
