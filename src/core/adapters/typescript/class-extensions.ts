import ts from "typescript";
import { isPackageManifest } from "../../domain/languages/typescript.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import { injectedToken, type FileNames } from "./angular-injection.ts";
import { declaringScope, isUndeclaredName } from "./consumer-flow.syntax.ts";
import { defaultExportOf } from "./import-bindings.ts";
import { propertyNameText, unwrapped } from "./syntax.ts";

/** A source and the names it binds. */
export interface NamedSource extends FileNames {
  tree: ts.SourceFile;
}

/**
 * The names the sources write in value position where the value goes on, whatever they name, an imported one under its
 * module's name too. The base of a class goes on unless the class is one a module names, which the snapshot's index of
 * classes holds.
 */
export function handedOnNames(sources: Iterable<NamedSource>): ReadonlySet<string> {
  const names = new Set<string>();
  const visit = (source: NamedSource, node: ts.Node): void => {
    if (ts.isHeritageClause(node)) {
      if (node.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(node.parent)) for (const { expression } of node.types) if (!isIndexed(node.parent, expression)) visit(source, expression);
      return;
    }
    if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isIdentifier(node) && !obtains(source, node)) {
      names.add(node.text);
      names.add(source.imports.get(node.text)?.imported ?? node.text);
    }
    node.forEachChild((child) => visit(source, child));
  };
  for (const source of sources) visit(source, source.tree);
  return names;
}

/** Whether a class is one its module names and its base is a name. */
const isIndexed = (cls: ts.ClassLikeDeclaration, base: ts.Expression): boolean => ts.isClassDeclaration(cls) && cls.name !== undefined && ts.isSourceFile(cls.parent) && ts.isIdentifier(base);

/** The properties of a provider that name a class to register it, never to extend it. */
const PROVIDER_CLASSES: ReadonlySet<string> = new Set(["provide", "useClass", "useExisting"]);

/** Whether a name is written only to obtain or register an instance of what it names. */
function obtains(source: NamedSource, node: ts.Expression): boolean {
  const { parent } = node;
  if (ts.isClassDeclaration(parent)) return true;
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === node || obtains(source, parent);
  if (ts.isBinaryExpression(parent)) return parent.right === node && parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword;
  if (ts.isCallExpression(parent)) return parent.expression === node || injectedToken(parent, source) === node;
  if (ts.isPropertyAssignment(parent)) return PROVIDER_CLASSES.has(propertyNameText(parent.name) ?? "");
  return ts.isArrayLiteralExpression(parent) && ts.isPropertyAssignment(parent.parent) && propertyNameText(parent.parent.name) === "providers";
}

/**
 * The names a class outside the snapshot's index of classes may extend, an imported one under its module's name: the
 * bases such a class writes, and every name handed on once some class extends a value, which may hold any of them.
 */
export function openNames(sources: Iterable<NamedSource>): ReadonlySet<string> {
  const held = [...sources];
  const values = new Set(held.flatMap(({ tree }) => tree.statements.flatMap(valuesOf)));
  const names = new Set<string>();
  let anyValue = false;
  const visit = (source: NamedSource, node: ts.Node): void => {
    const base = ts.isClassLike(node) ? node.heritageClauses?.find(({ token }) => token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression : undefined;
    const named = base === undefined ? undefined : baseNamed(source, unwrapped(base));
    if (base !== undefined && (named === undefined || values.has(named))) anyValue = true;
    if (base !== undefined && named !== undefined && !isIndexed(node as ts.ClassLikeDeclaration, base)) names.add(named);
    node.forEachChild((child) => visit(source, child));
  };
  for (const source of held) visit(source, source.tree);
  return anyValue ? new Set([...names, ...handedOnNames(held)]) : names;
}

/** The name a base is declared under in its module; undefined for a base that is a value: a call, a parameter, a local. */
function baseNamed(source: NamedSource, base: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(base)) return ts.isIdentifier(base.expression) && source.imports.get(base.expression.text)?.imported === "*" ? base.name.text : undefined;
  if (!ts.isIdentifier(base) || (!isUndeclaredName(base) && declaringScope(base) !== source.tree)) return undefined;
  return source.imports.get(base.text)?.imported ?? base.text;
}

/** The names a statement of a file binds to a value that is no class declaration. */
function valuesOf(statement: ts.Statement): string[] {
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.flatMap(({ name }) => boundNames(name));
  const exported = defaultExportOf(statement);
  return exported !== undefined && !ts.isClassDeclaration(exported) ? ["default"] : [];
}

const boundNames = (name: ts.BindingName): string[] => (ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((element) => (ts.isBindingElement(element) ? boundNames(element.name) : [])));

/** Whether every class that extends one is a class the snapshot names: none it does not index can, and no other repository can import it. */
export function extendedInSight(cls: ts.ClassDeclaration, open: ReadonlySet<string>, importable: boolean): boolean {
  return !importable && cls.name !== undefined && !open.has(cls.name.text) && !(defaultExportOf(cls) === cls && open.has("default"));
}

const ENTRIES = ["main", "module", "exports", "types", "typings", "peerDependencies"] as const;

/** Whether another repository can import the sources: a manifest among them names a package that is not private and offers an entry, or expects peers from its importer. */
export function isImportable(files: readonly SourceFile[]): boolean {
  return files.some(({ path, content }) => {
    if (!isPackageManifest(path)) return false;
    try {
      const manifest = JSON.parse(content) as Record<string, unknown>;
      return typeof manifest["name"] === "string" && manifest["private"] !== true && ENTRIES.some((field) => manifest[field] !== undefined);
    } catch {
      return false;
    }
  });
}
