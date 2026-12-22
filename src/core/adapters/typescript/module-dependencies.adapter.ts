import ts from "typescript";
import { FOREIGN_REQUIRE, replacesLoader, unprovenLoader } from "./module-loader.ts";
import { createExportLookup } from "./declaration-lookup.ts";
import { moduleShape, type ModuleShape } from "./module-shape.ts";
import { bindingNames, hasModifier, readsModuleStatements, writtenStrings } from "./syntax.ts";
import { takenExports } from "./taken-exports.ts";
import { isTypeScriptFile } from "../../domain/languages/typescript.ts";
import { compareText } from "../../domain/shared/code-node.ts";
import type { ModuleDependencies, ModuleDependency, ModuleSource, UntraversedReference } from "../../domain/impact/module-dependency.ts";
import type { ModuleTarget } from "../../domain/shared/module-target.ts";
import type { DerivedFacts } from "../../ports/derived-facts.port.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { ModuleDependenciesReader } from "../../ports/module-dependencies.port.ts";
import { defaultDeclarationName, moduleStatement } from "./import-bindings.ts";
import { createModuleResolver, manifestPackages, moduleResolverOf, packageOf } from "./module-resolver.ts";
import { sourceTree } from "./source-tree.ts";

/** `taken`: the exports a reference takes by name (`takenExports`), before they are followed to the files that declare them. */
type PendingDependency = Omit<ModuleDependency, "target" | "takes"> & { taken?: readonly string[] };

/** The module's exports with the types it declares, which `moduleShape` leaves out: an import type may take one. */
function exportShape(tree: ts.SourceFile): ModuleShape | undefined {
  const shape = moduleShape(tree);
  for (const statement of shape === undefined ? [] : tree.statements) {
    if (!ts.isInterfaceDeclaration(statement) && !ts.isTypeAliasDeclaration(statement)) continue;
    const { text } = statement.name;
    shape!.declared.set(text, { line: tree.getLineAndCharacterOfPosition(statement.getStart(tree)).line + 1, endLine: tree.getLineAndCharacterOfPosition(statement.end).line + 1 });
    if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) shape!.exports.set(hasModifier(statement, ts.SyntaxKind.DefaultKeyword) ? "default" : text, { local: text });
  }
  return shape;
}

const STATEMENTS_SLOT = "ts-module-statements";
const DEFAULT_SLOT = "ts-default-declaration";
const RESOLUTIONS_SLOT = "ts-module-resolutions";

/** What one file's syntax states of its modules, which reads nothing of any other file (ADR-0115); `strings` where the statements are not read. */
type FileSyntax =
  | { strings: readonly string[] }
  | { statements: string[]; moduleOnly: boolean; unsupported: boolean; pending: PendingDependency[]; untraversed: UntraversedReference[] };

type Resolved = { target: ModuleTarget; namesNoFile?: true; stem?: string };

function readSyntax(source: SourceFile, loaderWritten: boolean): FileSyntax {
  const file = source.path;
  const tree = sourceTree(source, ts.ScriptTarget.Latest, ts.ScriptKind.TS);
  if (!readsModuleStatements(tree)) return { strings: writtenStrings(source.content) };
  const pending: PendingDependency[] = [];
  const untraversed: UntraversedReference[] = [];
  const statements: string[] = [];
  let moduleOnly = true;
  let unsupported = false;
  const imported = new Set<string>();
  const exported: string[] = [];
  /** A statement of types alone that names a module and binds nothing: a triple-slash path, an augmentation. */
  const typesOf = (specifier: string, start: number, end: number): void => {
    pending.push({ file, line: tree.getLineAndCharacterOfPosition(start).line + 1, offset: start, endLine: tree.getLineAndCharacterOfPosition(end - 1).line + 1, specifier, kind: "import", typeOnly: true, bindings: [] });
    statements.push(JSON.stringify({ types: specifier }));
  };
  for (const { fileName, pos, end } of tree.referencedFiles) typesOf(/^\.{0,2}\//.test(fileName) ? fileName : `./${fileName}`, pos, end);
  for (const statement of tree.statements) {
    if (ts.isEmptyStatement(statement)) continue;
    if (ts.isModuleDeclaration(statement) && ts.isStringLiteral(statement.name) && ts.isExternalModule(tree)) typesOf(statement.name.text, statement.getStart(tree), statement.end);
    if (ts.isExportAssignment(statement)) {
      let expression = statement.expression;
      while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
      const binding = ts.isArrowFunction(expression) || ts.isFunctionExpression(expression) || ts.isClassExpression(expression)
        ? { declaration: ts.SyntaxKind[expression.kind], name: "name" in expression ? expression.name?.text : undefined }
        : expression.getText(tree);
      statements.push(JSON.stringify({ assignment: statement.isExportEquals ? "equals" : "default", binding }));
      moduleOnly = false;
      continue;
    }
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement) && !ts.isImportEqualsDeclaration(statement)) {
      moduleOnly = false;
      const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
      if (modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
        const names = ts.isVariableStatement(statement)
          ? statement.declarationList.declarations.flatMap((declaration) => bindingNames(declaration.name))
          : ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement) || ts.isModuleDeclaration(statement)
            ? [statement.name?.text ?? "default"] : [];
        statements.push(JSON.stringify({ declaration: ts.SyntaxKind[statement.kind], names, default: modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword) }));
      }
      continue;
    }
    statements.push(statement.getText(tree));
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier === undefined) {
      if (statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)) {
        for (const binding of statement.exportClause.elements) exported.push((binding.propertyName ?? binding.name).text);
      }
      continue;
    }
    const read = moduleStatement(statement, tree)!;
    if (read.kind === "import") for (const { local } of read.bindings) imported.add(local!);
    if (read.specifier === undefined) {
      unsupported = true;
      moduleOnly = false;
      continue;
    }
    const offset = statement.getStart(tree);
    pending.push({ file, line: tree.getLineAndCharacterOfPosition(offset).line + 1, offset, endLine: tree.getLineAndCharacterOfPosition(statement.end - 1).line + 1, specifier: read.specifier, kind: read.kind, typeOnly: read.typeOnly, ...(read.form === undefined ? {} : { form: read.form }), bindings: read.bindings });
  }
  if (moduleOnly && exported.some((name) => !imported.has(name))) {
    moduleOnly = false;
    unsupported = true;
  }
  const unproven = unprovenLoader(tree, imported);
  const visit = (node: ts.Node): void => {
    const call = ts.isCallExpression(node) ? node : undefined;
    const dynamic = call?.expression.kind === ts.SyntaxKind.ImportKeyword;
    const requireCall = call !== undefined && ts.isIdentifier(call.expression) && call.expression.text === "require";
    if (dynamic || requireCall || ts.isImportTypeNode(node)) {
      const form = dynamic ? "dynamic-import" : requireCall ? "require" : "type-query";
      const offset = node.getStart(tree);
      const line = tree.getLineAndCharacterOfPosition(offset).line + 1;
      const literal = call !== undefined ? call.arguments[0] : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined;
      const specifier = literal !== undefined && (ts.isStringLiteral(literal) || ts.isNoSubstitutionTemplateLiteral(literal)) ? literal.text : undefined;
      const endLine = tree.getLineAndCharacterOfPosition(node.end - 1).line + 1;
      const relativeRequire = requireCall && unproven === undefined && !loaderWritten && specifier !== undefined && (specifier.startsWith("./") || specifier.startsWith("../"));
      if (form !== "require" && specifier !== undefined) {
        const taken = takenExports(node as ts.CallExpression | ts.ImportTypeNode, source);
        pending.push({ file, line, endLine, offset, specifier, kind: "import", typeOnly: form === "type-query", form, bindings: [], ...(taken === undefined ? {} : { taken }) });
        statements.push(JSON.stringify({ reference: form, specifier }));
      } else if (relativeRequire) {
        pending.push({ file, line, endLine, offset, specifier, kind: "import", typeOnly: false, form: "require", bindings: [] });
        statements.push(JSON.stringify({ reference: "require", specifier }));
      } else {
        untraversed.push({ file, line, offset, form, ...(specifier === undefined ? {} : { endLine, specifier }), ...(requireCall && unproven !== undefined ? { target: { kind: "unresolved", reason: unproven } } : {}) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return { statements, moduleOnly, unsupported, pending, untraversed };
}

export function createModuleDependenciesReader(): ModuleDependenciesReader {
  return {
    async extract(sources, options): Promise<ModuleDependencies> {
      const facts = options?.facts;
      const selected = options?.files === undefined ? undefined : new Set(options.files);
      const held = new Map(sources.map((source) => [source.path, source]));
      const resolver = options?.listing === undefined ? moduleResolverOf(sources, { jsonModules: true }) : createModuleResolver(async (file) => held.get(file)?.content, manifestPackages(sources), { jsonModules: true, listing: options.listing });
      const loaderWritten = sources.some((source) => isTypeScriptFile(source.path) && replacesLoader(source.content, () => sourceTree(source, ts.ScriptTarget.Latest, ts.ScriptKind.TS)));
      const statementsSlot = loaderWritten ? `${STATEMENTS_SLOT}:loader-written` : STATEMENTS_SLOT;
      const syntaxOf = (source: SourceFile): FileSyntax => (facts === undefined ? readSyntax(source, loaderWritten) : facts.ofFile(statementsSlot, source, () => readSyntax(source, loaderWritten)));
      const files: ModuleSource[] = [];
      const pending: PendingDependency[] = [];
      const unread: { file: string; reason: "source-unreadable" | "no-extractor"; reaches?: readonly string[] }[] = [];
      const bounded: { entry: number; strings: readonly string[] }[] = [];
      const untraversed: UntraversedReference[] = [];

      for (const file of [...held.keys()].sort(compareText)) {
        if (!isTypeScriptFile(file) || (selected !== undefined && !selected.has(file))) continue;
        const syntax = syntaxOf(held.get(file)!);
        if ("strings" in syntax) {
          bounded.push({ entry: unread.length, strings: syntax.strings });
          unread.push({ file, reason: "source-unreadable" });
          continue;
        }
        pending.push(...syntax.pending);
        untraversed.push(...syntax.untraversed);
        files.push({ file, statements: syntax.statements, moduleOnly: syntax.moduleOnly });
        if (syntax.unsupported) unread.push({ file, reason: "no-extractor" });
      }

      const specifiers = new Map<string, Set<string>>();
      const wanted = (from: string, specifier: string): void => void specifiers.set(from, (specifiers.get(from) ?? new Set()).add(specifier));
      for (const { file, specifier } of pending) wanted(file, specifier);
      for (const { entry, strings } of bounded) for (const specifier of strings) wanted(unread[entry]!.file, specifier);
      for (const { file, specifier } of untraversed) if (specifier !== undefined) wanted(file, specifier);
      const resolutions = new Map<string, Resolved>();
      const resolveAll = async (from: string, asked: readonly string[]): Promise<Resolved[]> =>
        Promise.all(asked.map(async (specifier): Promise<Resolved> => {
          const result = await resolver.resolve(from, specifier);
          if ("file" in result) return { target: { kind: "repository", file: result.file } };
          if ("external" in result) return { target: { kind: "external", module: packageOf(specifier) ?? specifier } };
          return { target: { kind: "unresolved", reason: result.unresolved }, ...(result.namesNoFile === undefined ? {} : { namesNoFile: result.namesNoFile }), ...(result.stem === undefined ? {} : { stem: result.stem }) };
        }));
      let layout: string | undefined;
      const resolutionsOf = (from: string, asked: readonly string[]): Promise<Resolved[]> =>
        facts === undefined ? resolveAll(from, asked) : facts.ofInputs(RESOLUTIONS_SLOT, { layout: (layout ??= facts.fingerprint(layoutOf(sources, options?.listing))), from, specifiers: asked }, () => resolveAll(from, asked));
      await Promise.all([...specifiers].map(async ([from, set]) => {
        const asked = [...set].sort(compareText);
        const answers = await resolutionsOf(from, asked);
        for (const [index, specifier] of asked.entries()) resolutions.set(JSON.stringify([from, specifier]), answers[index]!);
      }));
      const resolved = (from: string, specifier: string): Resolved => resolutions.get(JSON.stringify([from, specifier]))!;
      const resolve = (from: string, specifier: string): ModuleTarget => resolved(from, specifier).target;
      const defaults = new Map<string, string | undefined>();
      const defaultOf = (file: string): string | undefined => {
        if (!defaults.has(file)) {
          const source = held.get(file);
          const read = (): string | null => (source === undefined ? null : defaultDeclarationName(sourceTree(source, ts.ScriptTarget.Latest, ts.ScriptKind.TS)) ?? null);
          defaults.set(file, (facts === undefined || source === undefined ? read() : facts.ofFile(DEFAULT_SLOT, source, read)) ?? undefined);
        }
        return defaults.get(file);
      };
      const exportOf = createExportLookup(
        async (file) => { const source = held.get(file); return source === undefined || !isTypeScriptFile(file) ? undefined : exportShape(sourceTree(source, ts.ScriptTarget.Latest, ts.ScriptKind.TS)); },
        async (from, specifier) => { const result = await resolver.resolve(from, specifier); return "file" in result ? result.file : undefined; },
        { anonymousDefault: true },
      );
      const takes = new Map(await Promise.all(pending.map(async ({ file, specifier, taken }, index): Promise<[number, readonly string[] | undefined]> => {
        const target = resolve(file, specifier);
        if (taken === undefined || target.kind !== "repository") return [index, undefined];
        const declared = await Promise.all(taken.map((name) => exportOf(target.file, name)));
        return [index, declared.every((declaration) => typeof declaration === "object") ? [...new Set(declared.map((declaration) => declaration.file))].sort(compareText) : undefined];
      })));
      const dependencies = pending.flatMap(({ taken: _taken, ...stated }, index): ModuleDependency[] => {
        const reached = takes.get(index);
        const dependency = reached === undefined ? stated : { ...stated, takes: reached };
        const { target, namesNoFile, stem } = resolved(dependency.file, dependency.specifier);
        if (dependency.form === "require" && target.kind !== "repository") {
          untraversed.push({ file: dependency.file, line: dependency.line, offset: dependency.offset ?? 0, form: "require", ...(dependency.endLine === undefined ? {} : { endLine: dependency.endLine }), specifier: dependency.specifier, target });
          return [];
        }
        if (namesNoFile !== undefined || stem !== undefined) return [{ ...dependency, target, ...(namesNoFile === undefined ? {} : { namesNoFile }), ...(stem === undefined ? {} : { stem }) }];
        if (target.kind !== "repository" || !dependency.bindings.some(({ imported }) => imported === "default")) return [{ ...dependency, target }];
        const exportedAs = defaultOf(target.file);
        return [{ ...dependency, target, bindings: dependency.bindings.map((binding) => binding.imported === "default" && exportedAs !== undefined ? { ...binding, exportedAs } : binding) }];
      });
      for (const { entry, strings } of bounded) {
        const from = unread[entry]!.file;
        unread[entry] = { ...unread[entry]!, reaches: [...new Set(strings.flatMap((specifier) => { const target = resolve(from, specifier); return target.kind === "repository" ? [target.file] : []; }))].sort(compareText) };
      }
      const traced = untraversed.map((reference): UntraversedReference => {
        if (reference.specifier === undefined) return reference;
        const { target: named, ...bound } = resolved(reference.file, reference.specifier);
        const target = reference.target ?? named;
        if (target.kind !== "unresolved" || target.reason === FOREIGN_REQUIRE) return { ...reference, target };
        return { ...reference, target, ...(named.kind === "repository" ? { stem: named.file } : named.kind === "external" ? { namesNoFile: true } : bound) };
      });
      const resources = new Set(dependencies.flatMap(({ target }) => target.kind === "repository" && target.file.endsWith(".json") ? [target.file] : []));
      for (const file of [...resources].sort(compareText)) files.push({ file, statements: [held.get(file)!.content], moduleOnly: true, resource: true });
      files.sort((left, right) => compareText(left.file, right.file));
      return { files, dependencies, unread, untraversed: traced };
    },
  };
}

/** Every input a specifier's resolution reads: which paths the snapshot holds, the contents of its JSON files (configurations and manifests), and the listing a `namesNoFile` proof scans. */
function layoutOf(sources: readonly SourceFile[], listing: readonly string[] | undefined): object {
  return {
    paths: sources.map(({ path }) => path).toSorted(compareText),
    json: sources.filter(({ path }) => path.endsWith(".json")).map(({ path, content }) => [path, content]).toSorted(([a], [b]) => compareText(a!, b!)),
    listing: listing === undefined ? null : listing.toSorted(compareText),
  };
}
