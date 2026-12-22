import ts from "typescript";
import { isFunctionValueNode } from "./function-value-calls.ts";
import { hasModifier, unwrapped } from "./syntax.ts";

/** In the order the grammar writes them. */
const KEPT_MODIFIERS = [ts.SyntaxKind.PublicKeyword, ts.SyntaxKind.ProtectedKeyword, ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.StaticKeyword, ts.SyntaxKind.AbstractKeyword, ts.SyntaxKind.AsyncKeyword] as const;

const printer = ts.createPrinter({ removeComments: true });

type Holder = ts.VariableDeclaration | ts.PropertyDeclaration | ts.PropertyAssignment;

/**
 * The `signature` of a declaration (RFC-0041 §3.10): of a function, a method, an accessor, a constructor, a class, an
 * interface, an alias or an enum, and of a variable or a property that holds a function value, under the holder's name.
 * Undefined for any other node.
 */
export function signatureOf(node: ts.Node, tree: ts.SourceFile): string | undefined {
  const declared = isFunctionValueNode(node) ? node.parent : node;
  const header = isHolder(declared) && declared.initializer !== undefined ? unwrapped(declared.initializer) : declared;
  const callable = ts.isFunctionLike(header) ? header : undefined;
  const type = ts.isClassDeclaration(header) || ts.isInterfaceDeclaration(header) || ts.isTypeAliasDeclaration(header) || ts.isEnumDeclaration(header) ? header : undefined;
  if (callable === undefined && type === undefined) return undefined;
  const name = ts.isConstructorDeclaration(header) ? "constructor" : nameText((declared as ts.NamedDeclaration).name as ts.PropertyName, tree);
  const modifiers = KEPT_MODIFIERS.filter((kind) => hasModifier(declared, kind) || hasModifier(header, kind)).map((kind) => `${ts.tokenToString(kind)} `).join("");
  const accessor = ts.isGetAccessor(header) ? "get " : ts.isSetAccessor(header) ? "set " : "";
  const generics = typeList((header as ts.DeclarationWithTypeParameterChildren).typeParameters, tree);
  const parameters = callable === undefined ? "" : `(${callable.parameters.map((parameter) => parameterText(parameter, tree)).join(", ")})${annotation(callable.type, tree)}`;
  const clauses = type !== undefined && "heritageClauses" in type ? type.heritageClauses ?? [] : [];
  const heritage = clauses.map(({ token, types }) => ` ${ts.tokenToString(token)} ${types.map((one) => `${namesIn(one.expression, tree)}${typeList(one.typeArguments, tree)}`).join(", ")}`).join("");
  return `${modifiers}${accessor}${name}${generics}${parameters}${heritage}`;
}

function isHolder(node: ts.Node): node is Holder {
  return ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node);
}

/** A parameter with a default is optional to a caller, so it is marked as one and its default left out. */
function parameterText(parameter: ts.ParameterDeclaration, tree: ts.SourceFile): string {
  const optional = parameter.questionToken !== undefined || parameter.initializer !== undefined;
  return `${parameter.dotDotDotToken === undefined ? "" : "..."}${nameText(parameter.name, tree)}${optional ? "?" : ""}${annotation(parameter.type, tree)}`;
}

function annotation(type: ts.TypeNode | undefined, tree: ts.SourceFile): string {
  return type === undefined ? "" : `: ${typeText(type, tree)}`;
}

function typeList(types: readonly ts.Node[] | undefined, tree: ts.SourceFile): string {
  return types === undefined || types.length === 0 ? "" : `<${types.map((type) => typeText(type, tree)).join(", ")}>`;
}

/** The type as the compiler prints it from its nodes, the lines it breaks a literal or a tuple into joined. */
function typeText(type: ts.Node, tree: ts.SourceFile): string {
  return printer.printNode(ts.EmitHint.Unspecified, type, tree).replace(/(\[?)\s*\n\s*(\]?)/g, (_, open: string, close: string) => open + close || " ");
}

/** A declared name; of a destructuring, the names it binds without their defaults. */
function nameText(name: ts.PropertyName | ts.BindingName, tree: ts.SourceFile): string {
  if (ts.isComputedPropertyName(name)) return `[${ts.isStringLiteralLike(name.expression) || ts.isNumericLiteral(name.expression) ? name.expression.getText(tree) : namesIn(name.expression, tree)}]`;
  if (!ts.isObjectBindingPattern(name) && !ts.isArrayBindingPattern(name)) return name.getText(tree);
  const elements = name.elements.map((element) => (ts.isOmittedExpression(element) ? "" : `${element.dotDotDotToken === undefined ? "" : "..."}${element.propertyName === undefined ? "" : `${nameText(element.propertyName, tree)}: `}${nameText(element.name, tree)}`)).join(", ");
  if (ts.isArrayBindingPattern(name)) return `[${elements}]`;
  return elements === "" ? "{}" : `{ ${elements} }`;
}

/** The names an expression in a header is written with, `...` standing for any other value. */
function namesIn(expression: ts.Expression, tree: ts.SourceFile): string {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return `${namesIn(expression.expression, tree)}.${expression.name.text}`;
  if (ts.isCallExpression(expression)) return `${namesIn(expression.expression, tree)}${typeList(expression.typeArguments, tree)}(${expression.arguments.map((argument) => namesIn(argument, tree)).join(", ")})`;
  return "...";
}
