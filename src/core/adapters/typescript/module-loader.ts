import ts from "typescript";
import { isAssignment } from "./function-value-calls.ts";
import { hasModifier } from "./syntax.ts";
import { declarationCounts } from "./syntax-names.ts";

const LOADER = "require";
export const LOCAL_REQUIRE = "the file binds its own require, so the call is not proven to load a module";
export const FOREIGN_REQUIRE = "the file creates its require over another place, so what a specifier names there is not known";

/** Every text that may write the module loader's name; the syntax of a source that holds one tells whether it does. */
const LOADER_WRITTEN = /\brequire\s*(?:=(?!=)|:)|(?<!declare\s)\bfunction\s+require\b|\{\s*require\s*[,}]|["'`]require["'`]/;

/**
 * Whether a source may replace the module loader for the whole repository: it assigns the global or a member of that
 * name, writes the name as a property of an object or as a string, or declares it at the top level of a script. A
 * parameter, a declaration of a module's own scope, a type member and an ambient declaration replace nothing.
 */
export function replacesLoader(content: string, treeOf: () => ts.SourceFile): boolean {
  if (!LOADER_WRITTEN.test(content)) return false;
  const tree = treeOf();
  const script = !ts.isExternalModule(tree);
  const writes = (node: ts.Node): boolean => {
    if (isAmbient(node)) return false;
    if (ts.isStringLiteralLike(node)) return node.text === LOADER;
    if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind) && namesLoader(node.left)) return true;
    if (ts.isObjectLiteralElementLike(node) && node.name !== undefined && ts.isIdentifier(node.name) && node.name.text === LOADER) return true;
    if (script && (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) && isTopLevel(node) && declaresLoader(node)) return true;
    return ts.forEachChild(node, writes) === true;
  };
  return writes(tree);
}

/**
 * Why a call of `require` in the file is not proven to load a module as the module system does from that file; nothing
 * when it is. An ambient declaration binds nothing at run time, and `createRequire(import.meta.url)`, or over
 * `__filename`, is the loader of the file itself (Node, `node:module`).
 */
export function unprovenLoader(tree: ts.SourceFile, imported: ReadonlySet<string>): string | undefined {
  if (imported.has(LOADER)) return LOCAL_REQUIRE;
  let own = declarationCounts(tree).get(LOADER) ?? 0;
  if (own === 0) return undefined;
  let foreign = false;
  const visit = (node: ts.Node): void => {
    if ((ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) && declaresLoader(node)) {
      const base = ts.isVariableDeclaration(node) ? loaderBase(node.initializer) : undefined;
      if (isAmbient(node) || base === "file") own--;
      else if (base === "elsewhere") foreign = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return foreign ? FOREIGN_REQUIRE : own > 0 ? LOCAL_REQUIRE : undefined;
}

function loaderBase(initializer: ts.Expression | undefined): "file" | "elsewhere" | undefined {
  if (initializer === undefined || !ts.isCallExpression(initializer)) return undefined;
  const callee = ts.isPropertyAccessExpression(initializer.expression) ? initializer.expression.name : initializer.expression;
  if (!ts.isIdentifier(callee) || callee.text !== "createRequire") return undefined;
  const base = initializer.arguments[0]?.getText();
  return base === "import.meta.url" || base === "__filename" ? "file" : "elsewhere";
}

const declaresLoader = (node: ts.VariableDeclaration | ts.FunctionDeclaration): boolean => node.name !== undefined && ts.isIdentifier(node.name) && node.name.text === LOADER;

const isTopLevel = (node: ts.Node): boolean => ts.isSourceFile(node.parent) || (ts.isVariableDeclarationList(node.parent) && ts.isVariableStatement(node.parent.parent) && ts.isSourceFile(node.parent.parent.parent));

function namesLoader(target: ts.Expression): boolean {
  return ts.isIdentifier(target) ? target.text === LOADER : ts.isPropertyAccessExpression(target) && target.name.text === LOADER;
}

function isAmbient(node: ts.Node): boolean {
  if (node.getSourceFile().isDeclarationFile) return true;
  for (let at: ts.Node | undefined = node; at !== undefined; at = at.parent) if (hasModifier(at, ts.SyntaxKind.DeclareKeyword)) return true;
  return false;
}
