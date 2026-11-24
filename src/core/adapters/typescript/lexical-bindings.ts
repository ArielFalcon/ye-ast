import ts from "typescript";
import { programTree } from "./source-tree.ts";
import { unwrapped } from "./syntax.ts";

/** What a name binds at one place: the symbol and its declarations, nothing the file declares, or a scope decided at run time (a `with` body, or one a sloppy direct `eval` can extend). */
export type LexicalBinding = { kind: "declared"; symbol: ts.Symbol; declarations: readonly ts.Declaration[] } | { kind: "none" } | { kind: "dynamic" };

export interface BoundFile {
  /** The file's own tree, bound; `bindingOf` answers for its identifiers. */
  tree: ts.SourceFile;
  /** Answers only for a name read in a lexical position; a key, a member name, a type or a JSX name answers `none`. */
  bindingOf(identifier: ts.Identifier): LexicalBinding;
  /** How many types the program's checker holds; ADR-0029 keeps it at the count the program started with. */
  typeCount(): number;
  /** The identifier spelled `name` that starts at `start`, an offset into the file's text. */
  identifierAt(start: number, name: string): ts.Identifier | undefined;
}

/** One file alone: no library, no module resolution, no configuration; the binder sees nothing but the file (ADR-0029). */
const OPTIONS: ts.CompilerOptions = { noLib: true, noResolve: true, types: [], allowJs: true, noEmit: true, target: ts.ScriptTarget.Latest };
const NONE: LexicalBinding = { kind: "none" };
const DYNAMIC: LexicalBinding = { kind: "dynamic" };

interface HeldBinding {
  content: string;
  bound: WeakRef<BoundFile>;
}

/** The last binding of a path, without keeping it alive: an unchanged file read in two revisions shares its program. */
const bindings = new Map<string, HeldBinding>();
const forgotten = new FinalizationRegistry<{ path: string; held: HeldBinding }>(({ path, held }) => {
  if (bindings.get(path) === held) bindings.delete(path);
});

/**
 * Binds one source through a program over that file alone, with the compiler's own scoping (ADR-0029). One path and
 * content bind once, so every reader of a file shares its program while a holder keeps it alive; nothing here asks for
 * a type.
 */
export function bindFile(path: string, content: string): BoundFile {
  const held = bindings.get(path);
  const same = held?.content === content ? held.bound.deref() : undefined;
  if (same !== undefined) return same;
  const bound = bindFileOnce(path, content);
  const entry: HeldBinding = { content, bound: new WeakRef(bound) };
  bindings.set(path, entry);
  forgotten.register(bound, { path, held: entry });
  return bound;
}

function bindFileOnce(path: string, content: string): BoundFile {
  const fileName = `/${path}`;
  const tree = programTree(fileName, content, ts.ScriptTarget.Latest);
  const host: ts.CompilerHost = {
    getSourceFile: (name) => (name === fileName ? tree : undefined),
    getDefaultLibFileName: () => "lib.d.ts",
    writeFile: () => {},
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => name === fileName,
    readFile: (name) => (name === fileName ? content : undefined),
  };
  const program = ts.createProgram({ rootNames: [fileName], options: OPTIONS, host });
  const checker = program.getTypeChecker();
  const dynamicScopes = dynamicScopesOf(tree);
  let starting: Map<number, ts.Identifier[]> | undefined;

  const isDynamic = (identifier: ts.Identifier): boolean => {
    for (let node: ts.Node | undefined = identifier.parent; node !== undefined; node = node.parent) if (dynamicScopes.has(node)) return true;
    return false;
  };

  return {
    tree,
    bindingOf(identifier) {
      if (!isLexicalReference(identifier)) return NONE;
      if (isDynamic(identifier)) return DYNAMIC;
      const parent = identifier.parent;
      const symbol =
        ts.isShorthandPropertyAssignment(parent) && parent.name === identifier ? checker.getShorthandAssignmentValueSymbol(parent)
        : ts.isExportSpecifier(parent) ? checker.getExportSpecifierLocalTargetSymbol(parent)
        : checker.getSymbolAtLocation(identifier);
      const declarations = symbol?.declarations ?? [];
      return symbol === undefined || declarations.length === 0 ? NONE : { kind: "declared", symbol, declarations };
    },
    typeCount: () => program.getTypeCount(),
    identifierAt(start, name) {
      if (starting === undefined) {
        const index = new Map<number, ts.Identifier[]>();
        const visit = (node: ts.Node): void => {
          if (ts.isIdentifier(node)) index.set(node.getStart(tree), [...(index.get(node.getStart(tree)) ?? []), node]);
          node.forEachChild(visit);
        };
        visit(tree);
        starting = index;
      }
      return starting.get(start)?.find((identifier) => identifier.text === name);
    },
  };
}

/**
 * The scopes whose names are decided at run time: the function bodies and the file whose own code, outside strict mode,
 * calls `eval` directly, since a `var` it evaluates joins that scope; and the body of a `with`, whose object may hold any
 * name it reads or writes.
 */
function dynamicScopesOf(tree: ts.SourceFile): ReadonlySet<ts.Node> {
  const scopes = new Set<ts.Node>();
  const visit = (node: ts.Node, scope: ts.Node, strict: boolean): void => {
    if (ts.isCallExpression(node) && isDirectEval(node) && !strict) scopes.add(scope);
    if (ts.isWithStatement(node)) scopes.add(node.statement);
    if (ts.isClassLike(node)) return node.forEachChild((child) => visit(child, scope, true));
    if (ts.isFunctionLike(node) && "body" in node && node.body !== undefined) {
      const inner = strict || (ts.isBlock(node.body) && declaresStrict(node.body.statements));
      return node.forEachChild((child) => visit(child, node, inner));
    }
    node.forEachChild((child) => visit(child, scope, strict));
  };
  const strict = ts.isExternalModule(tree) || declaresStrict(tree.statements);
  tree.forEachChild((child) => visit(child, tree, strict));
  return scopes;
}

/**
 * A name read where the binder alone answers what it binds. Elsewhere `getSymbolAtLocation` reaches the checker's types:
 * a destructuring key, a member or property name, a qualified or type name, a JSX tag or attribute. A destructuring
 * default is a read; so is an export specifier's local name.
 */
function isLexicalReference(identifier: ts.Identifier): boolean {
  if (ts.isPartOfTypeNode(identifier)) return false;
  const parent = identifier.parent;
  if (ts.isShorthandPropertyAssignment(parent)) return parent.name === identifier;
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === identifier;
  if (ts.isBindingElement(parent)) return parent.initializer === identifier;
  if (ts.isExportSpecifier(parent)) return (parent.propertyName ?? parent.name) === identifier;
  if (ts.isQualifiedName(parent) || ts.isJsxAttribute(parent) || ts.isJsxOpeningLikeElement(parent) || ts.isJsxClosingElement(parent) || ts.isJsxNamespacedName(parent) || ts.isMetaProperty(parent)) return false;
  return !(("name" in parent && parent.name === identifier) || ("propertyName" in parent && parent.propertyName === identifier) || ("label" in parent && parent.label === identifier));
}

/** A call of `eval` itself, through parentheses or erased type syntax; `(0, eval)(...)` and `eval?.(...)` are indirect and see only the global scope. */
export function isDirectEval(call: ts.CallExpression): boolean {
  if (call.questionDotToken !== undefined) return false;
  const callee = unwrapped(call.expression);
  return ts.isIdentifier(callee) && callee.text === "eval";
}


function declaresStrict(statements: readonly ts.Statement[]): boolean {
  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) return false;
    if (statement.expression.text === "use strict") return true;
  }
  return false;
}
