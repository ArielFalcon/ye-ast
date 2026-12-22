import ts from "typescript";
import { compareText } from "../../domain/shared/code-node.ts";
import type { DeclaredTrees } from "../../ports/declared-tree.port.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { ImportOrigins, MemberUse, MemberUses, ValueMemberSite } from "../../ports/import-origins.port.ts";
import { createConfinedHost, REPOSITORY_ROOT } from "./confined-compiler-host.ts";
import { sourceTree } from "./source-tree.ts";
import { projectsOf } from "./type-bindings.adapter.ts";

const NO_TREES: DeclaredTrees = { open: () => ({ entry: () => ({ kind: "absent" }), identity: () => undefined }) };
/** What reads a source no configuration of the repository owns. */
const UNOWNED: ts.CompilerOptions = { noEmit: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.Preserve, moduleResolution: ts.ModuleResolutionKind.Bundler, types: [], experimentalDecorators: true };

/** `ours` when the place names the member, `open` when the compiler types what it is read on as `any`, `other` when it binds something else. */
type Verdict = "ours" | "open" | "other";
type Named = ts.Identifier | ts.PrivateIdentifier | ts.StringLiteralLike;

/**
 * `ImportOrigins.memberUses` for TypeScript sources: the compiler binds every place that writes the member's name, over
 * the files that spell it and what they import, with the options of the configuration that owns each file and no installed
 * package. A place uses the member when the property it names is the member, or the one of a type the member's class or
 * interface extends or implements; a member of the same name in a type below is a use too, since it answers to the member.
 * An object literal uses the member of the type its context gives it.
 */
export function createTypeScriptMemberUses(sources: readonly SourceFile[]): NonNullable<ImportOrigins["memberUses"]> {
  return async (sites, signal) => {
    const contents = new Map(sources.map((source) => [source.path, source]));
    const declared = sites.map((site) => contents.has(site.file) && declaringName(sourceTree(contents.get(site.file)!, ts.ScriptTarget.ESNext), site) !== undefined);
    if (!declared.includes(true)) return sites.map(() => ({ kind: "unknown" }));
    const confined = createConfinedHost(sources, [], NO_TREES);
    const { groups, unowned } = projectsOf(sources, confined);
    const projects = [...groups, { options: UNOWNED, roots: new Set<string>(), owned: unowned.map(({ file }) => file) }];
    return sites.map((site, index): MemberUses => {
      if (!declared[index]) return { kind: "unknown" };
      const uses = new Map<string, MemberUse>();
      const open = new Map<string, MemberUse>();
      let found: Member | undefined;
      for (const { options, roots, owned } of projects) {
        signal?.throwIfAborted();
        const spelling = owned.filter((path) => contents.get(path)?.content.includes(site.name));
        if (spelling.length === 0) continue;
        const ambient = [...roots].filter((root) => /\.d\.[cm]?ts$/.test(root));
        const program = ts.createProgram({ rootNames: [...new Set([...spelling.map((path) => `${REPOSITORY_ROOT}/${path}`), ...ambient])].toSorted(compareText), options, host: confined.host });
        const member = memberAt(program, site);
        if (member === undefined) continue;
        found = member;
        for (const path of member.enclosed ? [site.file] : spelling) {
          const tree = program.getSourceFile(`${REPOSITORY_ROOT}/${path}`);
          if (tree === undefined) continue;
          for (const name of namesIn(tree, site.name)) {
            const verdict = verdictOn(name, member);
            if (verdict === "other") continue;
            const { line, character } = tree.getLineAndCharacterOfPosition(name.getStart(tree));
            (verdict === "ours" ? uses : open).set(`${path}:${line}:${character}`, { file: path, line: line + 1, column: character + 1, ...(givesValue(name) ? { writes: true as const } : {}), ...(isCalled(name) ? { called: true as const } : {}), ...throughField(name, verdict) });
          }
        }
      }
      return found === undefined ? { kind: "unknown" } : { kind: "uses", uses: [...uses.values()].toSorted(byPlace), open: [...open.values()].toSorted(byPlace), ...(found.enclosed ? { enclosed: true as const } : {}) };
    });
  };
}

const byPlace = (a: MemberUse, b: MemberUse): number => compareText(a.file, b.file) || a.line - b.line || a.column - b.column;

interface Member {
  checker: ts.TypeChecker;
  declarations: ReadonlySet<ts.Declaration>;
  /** The members of the types above that the member answers for: a read of one may read it. */
  above: ReadonlySet<ts.Declaration>;
  owner: ts.Symbol | undefined;
  /** A private member: only the code of its class may name it. */
  enclosed: boolean;
  /** Whether any object of the right shape is a value of the member's type. */
  structural: boolean;
}

/** The name of the member's declaration at the site's lines. */
function declaringName(tree: ts.SourceFile, { startLine, endLine, name }: ValueMemberSite): Named | undefined {
  return namesIn(tree, name).find((candidate) => {
    const line = tree.getLineAndCharacterOfPosition(candidate.getStart(tree)).line + 1;
    return startLine <= line && line <= endLine && declaredBy(candidate) !== undefined;
  });
}

function memberAt(program: ts.Program, site: ValueMemberSite): Member | undefined {
  const { name } = site;
  const tree = program.getSourceFile(`${REPOSITORY_ROOT}/${site.file}`);
  if (tree === undefined) return undefined;
  const checker = program.getTypeChecker();
  const declaring = declaringName(tree, site);
  const declaration = declaring === undefined ? undefined : declaredBy(declaring);
  if (declaration === undefined) return undefined;
  const symbol = ts.isParameter(declaration) ? checker.getSymbolsOfParameterPropertyDeclaration(declaration, name).find(({ flags }) => (flags & ts.SymbolFlags.Property) !== 0) : checker.getSymbolAtLocation(declaring!);
  const holder = ts.isParameter(declaration) ? declaration.parent.parent : declaration.parent;
  return {
    checker,
    declarations: new Set([declaration, ...symbol?.declarations ?? []]),
    above: new Set(membersAbove(checker, holder, name)),
    owner: ts.isClassLike(holder) || ts.isInterfaceDeclaration(holder) ? (holder.name === undefined ? undefined : checker.getSymbolAtLocation(holder.name)) : undefined,
    enclosed: ts.isPrivateIdentifier(declaring!) || (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Private) !== 0,
    structural: !ts.isClassLike(holder) && !ts.isEnumDeclaration(holder),
  };
}

/** The declaration of the member a name declares: a property of a class, an interface or a type literal, a parameter property, an accessor, an enum member. */
function declaredBy(name: Named): ts.PropertyDeclaration | ts.PropertySignature | ts.ParameterPropertyDeclaration | ts.EnumMember | ts.AccessorDeclaration | undefined {
  const { parent } = name;
  if ((ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent) || ts.isEnumMember(parent) || ts.isAccessor(parent)) && parent.name === name) return parent;
  return ts.isParameter(parent) && parent.name === name && ts.isParameterPropertyDeclaration(parent, parent.parent) ? parent : undefined;
}

function* heritageOf(holder: ts.Node): Generator<ts.ExpressionWithTypeArguments> {
  if (ts.isClassLike(holder) || ts.isInterfaceDeclaration(holder)) for (const clause of holder.heritageClauses ?? []) yield* clause.types;
}

function membersAbove(checker: ts.TypeChecker, holder: ts.Node, name: string): ts.Declaration[] {
  return [...heritageOf(holder)].flatMap((clause) => {
    const type = checker.getTypeAtLocation(clause);
    const declared = checker.getPropertyOfType(type, name)?.declarations ?? [];
    return [...declared, ...(type.symbol?.declarations ?? []).flatMap((above) => (above === holder ? [] : membersAbove(checker, above, name)))];
  });
}

function namesIn(tree: ts.SourceFile, name: string): Named[] {
  const found: Named[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === name) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

function verdictOn(name: Named, member: Member): Verdict {
  const { checker } = member;
  const { parent } = name;
  const names = (symbols: readonly (ts.Symbol | undefined)[], read = true): boolean => symbols.some((symbol) => symbol?.declarations?.some((declaration) => member.declarations.has(declaration) || (read && member.above.has(declaration))) === true);
  const onType = (type: ts.Type, read = true): Verdict => {
    if ((type.flags & ts.TypeFlags.Any) !== 0) return "open";
    const properties = (type.isUnion() ? type.types : [type]).map((part) => checker.getPropertyOfType(checker.getApparentType(part), name.text));
    if (names(properties, read)) return "ours";
    /** A pattern nothing gives a type is the shape it writes, whose properties nothing declares. */
    return properties.some((property) => property !== undefined && property.declarations === undefined) ? "open" : "other";
  };
  const declared = declaredBy(name);
  if (declared !== undefined) {
    if (member.declarations.has(declared)) return "other";
    const holder = ts.isParameter(declared) ? declared.parent.parent : declared.parent;
    return membersAbove(checker, holder, name.text).some((above) => member.declarations.has(above)) ? "ours" : "other";
  }
  if ((ts.isPropertyAccessExpression(parent) && parent.name === name) || (ts.isElementAccessExpression(parent) && parent.argumentExpression === name)) return onType(checker.getTypeAtLocation(parent.expression));
  if (ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent) && (parent.propertyName ?? parent.name) === name) return onType(checker.getTypeAtLocation(parent.parent));
  if ((ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) && parent.name === name) {
    const literal = parent.parent;
    const source = destructuredInto(literal);
    if (source !== undefined) {
      const property = ts.isIdentifier(name) ? checker.getPropertySymbolOfDestructuringAssignment(name) : undefined;
      if (property !== undefined) return names([property]) ? "ours" : "other";
      return source.value !== undefined && source.pattern === literal && (checker.getTypeAtLocation(source.value).flags & ts.TypeFlags.Any) === 0 ? "other" : "open";
    }
    const context = checker.getContextualType(literal);
    const verdict = context === undefined || (context.flags & ts.TypeFlags.Any) !== 0 ? "other" : onType(context, false);
    return verdict === "ours" || !member.structural || member.owner === undefined || context !== undefined && (context.flags & ts.TypeFlags.Any) === 0 ? verdict : checker.isTypeAssignableTo(checker.getTypeAtLocation(literal), checker.getDeclaredTypeOfSymbol(member.owner)) ? "open" : "other";
  }
  if (ts.isStringLiteralLike(name)) return ts.isLiteralTypeNode(parent) && ts.isIndexedAccessTypeNode(parent.parent) && parent.parent.indexType === parent ? onType(checker.getTypeFromTypeNode(parent.parent.objectType)) : "other";
  return names([checker.getSymbolAtLocation(name)]) ? "ours" : "other";
}

/** The whole target of the destructuring assignment an object literal is part of, and the one value it takes apart, absent in a loop; none for a literal that builds one. */
function destructuredInto(literal: ts.Node): { pattern: ts.Node; value?: ts.Expression } | undefined {
  let node = literal;
  while (ts.isPropertyAssignment(node.parent) || ts.isObjectLiteralExpression(node.parent) || ts.isArrayLiteralExpression(node.parent) || ts.isParenthesizedExpression(node.parent)) node = node.parent;
  const { parent } = node;
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.left === node) return { pattern: node, value: parent.right };
  return ts.isForOfStatement(parent) && parent.initializer === node ? { pattern: node } : undefined;
}

/** The expression a name is read as a member of, outside the parentheses and assertions around it; the name itself where it is read alone. */
function readAs(name: Named): ts.Node {
  const { parent } = name;
  let target: ts.Node = (ts.isPropertyAccessExpression(parent) && parent.name === name) || ts.isElementAccessExpression(parent) ? parent : name;
  while (ts.isParenthesizedExpression(target.parent) || ts.isNonNullExpression(target.parent)) target = target.parent;
  return target;
}

function isCalled(name: Named): boolean {
  const target = readAs(name);
  return ts.isCallExpression(target.parent) && target.parent.expression === target;
}

function throughField({ parent }: Named, verdict: Verdict): { through?: string } {
  const receiver = verdict === "open" && ts.isPropertyAccessExpression(parent) ? parent.expression : undefined;
  return receiver !== undefined && ts.isPropertyAccessExpression(receiver) && receiver.expression.kind === ts.SyntaxKind.ThisKeyword ? { through: receiver.name.text } : {};
}

function givesValue(name: Named): boolean {
  const { parent } = name;
  const declared = declaredBy(name);
  if (declared !== undefined) return "initializer" in declared && declared.initializer !== undefined;
  if ((ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) && parent.name === name) return destructuredInto(parent.parent) === undefined;
  const target = readAs(name);
  const { parent: around } = target;
  if (ts.isBinaryExpression(around)) return around.left === target && around.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && around.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  return ts.isDeleteExpression(around) || ((ts.isPrefixUnaryExpression(around) || ts.isPostfixUnaryExpression(around)) && (around.operator === ts.SyntaxKind.PlusPlusToken || around.operator === ts.SyntaxKind.MinusMinusToken));
}
