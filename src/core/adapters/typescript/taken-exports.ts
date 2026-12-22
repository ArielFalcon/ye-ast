import ts from "typescript";
import { bindFile } from "./lexical-bindings.ts";
import { propertyNameText } from "./syntax.ts";

interface Source {
  path: string;
  content: string;
}

/** Exports by name, or nothing stated where the code may read any export of the module. */
type Taken = readonly string[] | undefined;

/** The promise methods whose result still settles to the module. */
const PASSES_MODULE: ReadonlySet<string> = new Set(["catch", "finally"]);

/**
 * The exports the code around a runtime import, or an import type, takes from the module by name: a member read on the
 * awaited module, a destructuring of it, a variable or a `then` parameter that holds it, or the type's own qualifier.
 * None when the module is only loaded; not stated when it is handed on whole or read by a computed name.
 */
export function takenExports(reference: ts.CallExpression | ts.ImportTypeNode, source: Source): Taken {
  if (ts.isCallExpression(reference)) return ofPromise(reference, source);
  let name = reference.qualifier;
  while (name !== undefined && ts.isQualifiedName(name)) name = name.left;
  return name === undefined ? undefined : [name.text];
}

function ofPromise(promise: ts.Expression, source: Source): Taken {
  const held = outward(promise);
  const { parent } = held;
  if (ts.isAwaitExpression(parent)) return ofModule(parent, source);
  if (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent)) return [];
  if (!ts.isPropertyAccessExpression(parent) || !ts.isCallExpression(parent.parent) || parent.parent.expression !== parent) return undefined;
  const call = parent.parent;
  if (PASSES_MODULE.has(parent.name.text)) return ofPromise(call, source);
  const callback = parent.name.text === "then" ? call.arguments[0] : undefined;
  if (callback === undefined || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return undefined;
  const [module] = callback.parameters;
  if (module === undefined) return [];
  return module.dotDotDotToken === undefined ? ofBinding(module.name, source) : undefined;
}

function ofModule(module: ts.Expression, source: Source): Taken {
  const held = outward(module);
  const { parent } = held;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === held) return [parent.name.text];
  if (ts.isElementAccessExpression(parent) && parent.expression === held) return ts.isStringLiteralLike(parent.argumentExpression) ? [parent.argumentExpression.text] : undefined;
  if (ts.isVariableDeclaration(parent) && parent.initializer === held) return ofBinding(parent.name, source);
  return ts.isExpressionStatement(parent) ? [] : undefined;
}

function ofBinding(name: ts.BindingName, source: Source): Taken {
  if (ts.isIdentifier(name)) return union(usesOf(name, source)?.map((use) => ofModule(use, source)));
  if (ts.isArrayBindingPattern(name)) return undefined;
  return union(name.elements.map((element) => {
    const key = element.dotDotDotToken !== undefined ? undefined : element.propertyName ?? element.name;
    const text = key === undefined || ts.isObjectBindingPattern(key) || ts.isArrayBindingPattern(key) ? undefined : propertyNameText(key);
    return text === undefined ? undefined : [text];
  }));
}

function union(taken: readonly Taken[] | undefined): Taken {
  return taken === undefined || taken.includes(undefined) ? undefined : [...new Set(taken.flatMap((names) => names ?? []))].sort();
}

/** The reads of the variable a name declares, by the compiler's own scoping; not stated where a scope decided at run time may hold one. */
function usesOf(declared: ts.Identifier, { path, content }: Source): readonly ts.Identifier[] | undefined {
  const bound = bindFile(path, content);
  const tree = declared.getSourceFile();
  const start = declared.parent.getStart(tree);
  const uses: ts.Identifier[] = [];
  let open = false;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === declared.text && node !== declared) {
      const place = bound.identifierAt(node.getStart(tree), node.text);
      const binding = place === undefined ? undefined : bound.bindingOf(place);
      if (binding?.kind === "dynamic") open = true;
      else if (binding?.kind === "declared" && binding.declarations.some((declaration) => declaration.getStart(bound.tree) === start)) uses.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return open ? undefined : uses;
}

function outward(expression: ts.Expression): ts.Expression {
  let at = expression;
  while (ts.isParenthesizedExpression(at.parent) || ts.isAsExpression(at.parent) || ts.isNonNullExpression(at.parent) || ts.isSatisfiesExpression(at.parent)) at = at.parent;
  return at;
}
