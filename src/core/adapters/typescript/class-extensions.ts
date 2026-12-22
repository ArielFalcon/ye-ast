import ts from "typescript";
import { isPackageManifest } from "../../domain/languages/typescript.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import { injectedToken, type FileNames } from "./angular-injection.ts";
import { defaultExportOf } from "./import-bindings.ts";
import { propertyNameText } from "./syntax.ts";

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

/** Whether every class that extends one is a class the snapshot names: no other code receives it, and no other repository can import it. */
export function extendedInSight(cls: ts.ClassDeclaration, handedOn: ReadonlySet<string>, importable: boolean): boolean {
  return !importable && cls.name !== undefined && !handedOn.has(cls.name.text) && !(defaultExportOf(cls) === cls && handedOn.has("default"));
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
