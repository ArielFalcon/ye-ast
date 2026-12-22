import ts from "typescript";
import type { SymbolRef } from "../../domain/relations/relation.ts";
import type { DeclaredMember, MemberPlace, MemberPlaces, TemplateRead } from "../../ports/type-bindings.port.ts";

type Named = ts.Identifier | ts.PrivateIdentifier | ts.StringLiteralLike;
type DeclaringNode = ts.PropertyDeclaration | ts.PropertySignature | ts.ParameterPropertyDeclaration | ts.EnumMember | ts.AccessorDeclaration | ts.MethodDeclaration | ts.MethodSignature;

/** What a place names: the declarations its receiver's type gives it, or nothing the compiler can say (`open`). `exact`: it gives a value of that very type. */
type Denoted = { of: readonly ts.Declaration[]; exact?: true } | "open" | undefined;

/** One owned source of a program: the statements it wrote itself, and what its components' templates name, each as the class would write it. */
export interface OwnedSource {
  tree: ts.SourceFile;
  own: readonly ts.Statement[];
  templates: readonly { component: SymbolRef; read: TemplateRead; node: ts.CallExpression }[];
}

export interface MemberPlacesReading {
  /** `loaded`: every source of the repository the program of `sources` holds. */
  read(checker: ts.TypeChecker, sources: readonly OwnedSource[], loaded: readonly ts.SourceFile[]): void;
  /** A place of a template no class could write. */
  untyped(component: SymbolRef, read: TemplateRead): void;
  all(): MemberPlaces;
}

/**
 * Every declaration of a member and every place that names one, as the compiler binds each. `fileOf` names a source of
 * the repository by its path. The places a class calls or passes a method at belong to the call binder, so of a method
 * only the places of the templates are read.
 */
export function createMemberPlaces(fileOf: (file: ts.SourceFile) => string | undefined): MemberPlacesReading {
  const members = new Map<string, Omit<DeclaredMember, "same" | "above"> & { same: readonly string[]; above: readonly string[] }>();
  const places = new Map<string, Omit<MemberPlace, "of" | "mayBe"> & { of?: readonly string[]; mayBe?: readonly string[] }>();
  const keyOf = (declaration: ts.Declaration): string | undefined => {
    const file = isMember(declaration) ? fileOf(declaration.getSourceFile()) : undefined;
    return file === undefined ? undefined : `${file}\0${declaration.pos}`;
  };
  const keysOf = (declarations: readonly ts.Declaration[]): string[] => [...new Set(declarations.flatMap((declaration) => keyOf(declaration) ?? []))];
  const at = (tree: ts.SourceFile, node: ts.Node): { file: string; line: number; column: number } => {
    const { line, character } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
    return { file: fileOf(tree)!, line: line + 1, column: character + 1 };
  };
  const hold = (place: Omit<MemberPlace, "of" | "mayBe">, denoted: Denoted, mayBe: readonly ts.Declaration[] = []): void => {
    if (denoted === undefined && mayBe.length === 0) return;
    const of = typeof denoted === "object" ? keysOf(denoted.of) : undefined;
    const candidates = keysOf(mayBe);
    if (of?.length === 0 || (denoted === undefined && candidates.length === 0)) return;
    places.set(`${place.file}\0${place.line}\0${place.column}\0${place.component?.path ?? ""}\0${place.component?.symbol ?? ""}`, { ...place, ...(of === undefined ? {} : { of }), ...(typeof denoted === "object" && denoted.exact === true ? { exact: true as const } : {}), ...(denoted === undefined ? { mayBe: candidates } : {}) });
  };

  return {
    read(checker, sources, loaded) {
      const shapes = shapesOf(checker, loaded);
      for (const { tree, own, templates } of sources) {
        const visit = (node: ts.Node): void => {
          if (isName(node)) {
            const declaration = declaredBy(node);
            if (declaration !== undefined) {
              const symbol = ts.isParameter(declaration) ? checker.getSymbolsOfParameterPropertyDeclaration(declaration, node.text).find(({ flags }) => (flags & ts.SymbolFlags.Property) !== 0) : checker.getSymbolAtLocation(node);
              const enclosed = ts.isPrivateIdentifier(node) || (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Private) !== 0;
              members.set(keyOf(declaration)!, { ...at(tree, node), name: node.text, same: keysOf(symbol?.declarations ?? []), above: keysOf(membersAbove(checker, holderOf(declaration), node.text)), ...(enclosed ? { enclosed } : {}), ...(givesValue(node) ? { writes: true as const } : {}) });
            } else {
              const denoted = denotedAt(checker, node);
              if (typeof denoted !== "object" || !denoted.of.every(isMethod)) hold({ ...at(tree, node), name: node.text, ...usedAs(node), ...(denoted === "open" ? throughField(node) : {}) }, denoted, denoted === undefined ? shapes.members(node) : []);
            }
          }
          ts.forEachChild(node, visit);
        };
        for (const statement of own) visit(statement);
        for (const { component, read, node } of templates) {
          const name = nameRead(node.expression);
          const { written: _written, ...place } = read;
          const denoted = name === undefined ? "open" : denotedAt(checker, name);
          hold({ ...place, component, ...(denoted === "open" && name !== undefined ? throughField(name) : {}) }, denoted);
        }
      }
    },
    untyped(component, { written: _written, ...place }) {
      hold({ ...place, component }, "open");
    },
    all() {
      const keys = [...members.keys()];
      const indexes = new Map(keys.map((key, index) => [key, index]));
      const indexed = (of: readonly string[]): number[] => of.flatMap((key) => indexes.get(key) ?? []);
      return {
        members: [...members.values()].map((member) => ({ ...member, same: indexed(member.same), above: indexed(member.above) })),
        places: [...places.values()].flatMap(({ of, mayBe, ...place }): MemberPlace[] => {
          const named = of === undefined ? undefined : indexed(of);
          const candidates = mayBe === undefined ? undefined : indexed(mayBe);
          return named?.length === 0 || candidates?.length === 0 ? [] : [{ ...place, ...(named === undefined ? {} : { of: named }), ...(candidates === undefined ? {} : { mayBe: candidates }) }];
        }),
      };
    },
  };
}

function isName(node: ts.Node): node is Named {
  return ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node);
}

function isMethod(declaration: ts.Declaration): boolean {
  return ts.isMethodDeclaration(declaration) || ts.isMethodSignature(declaration);
}

function isMember(declaration: ts.Declaration): declaration is DeclaringNode {
  return isMethod(declaration) || ts.isPropertyDeclaration(declaration) || ts.isPropertySignature(declaration) || ts.isEnumMember(declaration) || ts.isAccessor(declaration) || (ts.isParameter(declaration) && ts.isParameterPropertyDeclaration(declaration, declaration.parent));
}

/** The declaration of the member a name declares. */
function declaredBy(name: Named): DeclaringNode | undefined {
  const { parent } = name;
  return isMember(parent as ts.Declaration) && (parent as DeclaringNode).name === name ? (parent as DeclaringNode) : undefined;
}

function holderOf(declaration: DeclaringNode): ts.Node {
  return ts.isParameter(declaration) ? declaration.parent.parent : declaration.parent;
}

function membersAbove(checker: ts.TypeChecker, holder: ts.Node, name: string): ts.Declaration[] {
  const clauses = ts.isClassLike(holder) || ts.isInterfaceDeclaration(holder) ? (holder.heritageClauses ?? []).flatMap(({ types }) => types) : [];
  return clauses.flatMap((clause) => {
    const type = checker.getTypeAtLocation(clause);
    const declared = checker.getPropertyOfType(type, name)?.declarations ?? [];
    return [...declared, ...(type.symbol?.declarations ?? []).flatMap((above) => (above === holder ? [] : membersAbove(checker, above, name)))];
  });
}

/** What a name that declares nothing names, where it stands as the name of a member; `undefined` where it is proven to name no member. */
function denotedAt(checker: ts.TypeChecker, name: Named): Denoted {
  const { parent } = name;
  const onType = (type: ts.Type): Denoted => {
    if (isUntyped(type)) return "open";
    const properties = (type.isUnion() ? type.types : [type]).flatMap((part) => checker.getPropertyOfType(checker.getApparentType(part), name.text) ?? []);
    /** A pattern nothing gives a type is the shape it writes, whose properties nothing declares. */
    if (properties.some(({ declarations }) => declarations === undefined)) return "open";
    return { of: properties.flatMap(({ declarations = [] }) => declarations) };
  };
  if ((ts.isPropertyAccessExpression(parent) && parent.name === name) || (ts.isElementAccessExpression(parent) && parent.argumentExpression === name)) return onType(checker.getTypeAtLocation(parent.expression));
  if (ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent) && (parent.propertyName ?? parent.name) === name) return onType(checker.getTypeAtLocation(parent.parent));
  if (isLiteralKey(parent, name)) {
    const literal = parent.parent;
    const source = destructuredInto(literal);
    if (source !== undefined) {
      const property = ts.isIdentifier(name) ? checker.getPropertySymbolOfDestructuringAssignment(name) : undefined;
      if (property !== undefined) return { of: property.declarations ?? [] };
      return source.value !== undefined && source.pattern === literal && !isUntyped(checker.getTypeAtLocation(source.value)) ? undefined : "open";
    }
    const context = contextOf(checker, literal);
    const given = context === undefined ? undefined : onType(context);
    return typeof given === "object" ? { ...given, exact: true } : given;
  }
  if (ts.isStringLiteralLike(name)) return ts.isLiteralTypeNode(parent) && ts.isIndexedAccessTypeNode(parent.parent) && parent.parent.indexType === parent ? onType(checker.getTypeFromTypeNode(parent.parent.objectType)) : undefined;
  return { of: checker.getSymbolAtLocation(name)?.declarations ?? [] };
}

const isUntyped = (type: ts.Type): boolean => (type.flags & ts.TypeFlags.Any) !== 0;

function isLiteralKey(parent: ts.Node, name: Named): parent is (ts.PropertyAssignment | ts.ShorthandPropertyAssignment) & { parent: ts.ObjectLiteralExpression } {
  return (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) && parent.name === name;
}

/** The type the place of an object literal gives it, when it gives one. */
function contextOf(checker: ts.TypeChecker, literal: ts.ObjectLiteralExpression): ts.Type | undefined {
  const context = checker.getContextualType(literal);
  return context === undefined || isUntyped(context) ? undefined : context;
}

/** For the key of an object no type is given: the members of that name of the interfaces and type literals the object would fit, since any object of the right shape is a value of theirs. */
function shapesOf(checker: ts.TypeChecker, trees: readonly ts.SourceFile[]): { members(name: Named): readonly ts.Declaration[] } {
  let declared: Map<string, ts.PropertySignature[]> | undefined;
  const shapes = (): Map<string, ts.PropertySignature[]> => {
    if (declared !== undefined) return declared;
    const found: ts.PropertySignature[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isPropertySignature(node)) found.push(node);
      ts.forEachChild(node, visit);
    };
    for (const tree of trees) visit(tree);
    return (declared = Map.groupBy(found, ({ name }) => (isName(name) ? name.text : "")));
  };
  const typeOf = (holder: ts.Node): ts.Type | undefined => (ts.isInterfaceDeclaration(holder) ? checker.getTypeAtLocation(holder) : ts.isTypeLiteralNode(holder) ? checker.getTypeFromTypeNode(holder) : undefined);
  const fits = new Map<ts.Node, Map<ts.Node, boolean>>();
  return {
    members(name) {
      const { parent } = name;
      if (!isLiteralKey(parent, name) || destructuredInto(parent.parent) !== undefined || contextOf(checker, parent.parent) !== undefined) return [];
      const known = fits.get(parent.parent) ?? new Map<ts.Node, boolean>();
      fits.set(parent.parent, known);
      return (shapes().get(name.text) ?? []).filter(({ parent: holder }) => {
        let fitting = known.get(holder);
        const type = fitting === undefined ? typeOf(holder) : undefined;
        if (fitting === undefined) known.set(holder, (fitting = type !== undefined && checker.isTypeAssignableTo(checker.getTypeAtLocation(parent.parent), type)));
        return fitting;
      });
    },
  };
}

/** The whole target of the destructuring assignment an object literal is part of, and the one value it takes apart, absent in a loop; none for a literal that builds one. */
function destructuredInto(literal: ts.Node): { pattern: ts.Node; value?: ts.Expression } | undefined {
  let node = literal;
  while (ts.isPropertyAssignment(node.parent) || ts.isObjectLiteralExpression(node.parent) || ts.isArrayLiteralExpression(node.parent) || ts.isParenthesizedExpression(node.parent)) node = node.parent;
  const { parent } = node;
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.left === node) return { pattern: node, value: parent.right };
  return ts.isForOfStatement(parent) && parent.initializer === node ? { pattern: node } : undefined;
}

/** The name an expression reads as a member. */
function nameRead(expression: ts.Expression): Named | undefined {
  if (ts.isPropertyAccessExpression(expression) && isName(expression.name)) return expression.name;
  return ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression) ? expression.argumentExpression : undefined;
}

function throughField({ parent }: Named): { through?: string } {
  const receiver = ts.isPropertyAccessExpression(parent) ? parent.expression : undefined;
  return receiver !== undefined && ts.isPropertyAccessExpression(receiver) && receiver.expression.kind === ts.SyntaxKind.ThisKeyword ? { through: receiver.name.text } : {};
}

function usedAs(name: Named): { writes?: true; called?: true } {
  const target = readAs(name);
  return { ...(givesValue(name) ? { writes: true as const } : {}), ...(ts.isCallExpression(target.parent) && target.parent.expression === target ? { called: true as const } : {}) };
}

/** The expression a name is read as a member of, outside the parentheses and assertions around it; the name itself where it is read alone. */
function readAs(name: Named): ts.Node {
  const { parent } = name;
  let target: ts.Node = (ts.isPropertyAccessExpression(parent) && parent.name === name) || ts.isElementAccessExpression(parent) ? parent : name;
  while (ts.isParenthesizedExpression(target.parent) || ts.isNonNullExpression(target.parent)) target = target.parent;
  return target;
}

function givesValue(name: Named): boolean {
  const { parent } = name;
  const declared = declaredBy(name);
  if (declared !== undefined) return "initializer" in declared && declared.initializer !== undefined;
  if (isLiteralKey(parent, name)) return destructuredInto(parent.parent) === undefined;
  const target = readAs(name);
  const { parent: around } = target;
  if (ts.isBinaryExpression(around)) return around.left === target && around.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && around.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  return ts.isDeleteExpression(around) || ((ts.isPrefixUnaryExpression(around) || ts.isPostfixUnaryExpression(around)) && (around.operator === ts.SyntaxKind.PlusPlusToken || around.operator === ts.SyntaxKind.MinusMinusToken));
}
