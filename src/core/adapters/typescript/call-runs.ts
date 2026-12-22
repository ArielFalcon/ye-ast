import ts from "typescript";
import { writesIn } from "./member-writes.ts";
import { basesResolved, unbounded } from "./receiver-types.ts";
import { isStatic, unwrapped } from "./syntax.ts";

/** A declaration that supplies a member, where its name stands. */
export interface MemberPlace {
  file: string;
  /** 1-based. */
  line: number;
  name: string;
}

/** What a type says of its values, readable from any program: the members a value has, those it must have, and whether it can be called. */
interface Shape {
  has(member: string): boolean;
  requires: readonly string[];
  states: readonly string[];
  callable: boolean;
}

/** A value of the repository that may be the receiver of a member call, by the declaration of the member it supplies. */
interface Supplier {
  place: MemberPlace;
  /** What the value's type says; undefined for a value no type bounds where it is used. */
  shape: Shape | undefined;
  /** The member is written on an object whose type is `shape`, so any value that can be that object has it. */
  written?: true;
  /** The member holds plain data, which no call runs. */
  data?: true;
  /** The class that declares the member, for a class a dependency-injection provider may supply for another token. */
  owner?: string;
}

/** What the sources of a snapshot supply, by member name, over every program that reads them. */
export interface SuppliedMembers {
  named(name: string): readonly Supplier[];
  /** Whether the sources write a member no type names on an object that may be a value of `shape`. */
  rewritten(shape: Shape): boolean;
  /** Reads what `sources` supply, typed by `checker`; without one, their types are unknown and each supplies any value. */
  read(sources: readonly ts.SourceFile[], checker?: ts.TypeChecker): void;
  /** Reads a member something other than a TypeScript source gives an object no type bounds. */
  readUntyped(place: MemberPlace): void;
}

/** What running a call runs, where a proof states it, and what else it may run. */
export interface CallRuns {
  /** The declarations of the repository a value of the receiver's type can bring, as far as the sources show them: what an open call may run, never a proof. */
  candidates: readonly MemberPlace[];
  /** The declaration with a body that the receiver's own type states, when nothing else supplies or writes the member. */
  step?: MemberPlace;
  /** The library declaration that runs, when the library itself holds the code and the repository supplies none. */
  outside?: ts.Declaration;
  /** The declarations of the repository a value a call runs is read through, the one the call names first, the one that has the library make it last. */
  through?: readonly HolderPlace[];
  /** `through` is of the value whose member is called, stated when what makes it was handed a function: the call runs the library's member, and that function when the library decides. */
  ofReceiver?: true;
}

/** A declaration that holds a library's value; `hands` when a function of the repository may be in what the value is made of. */
export interface HolderPlace extends MemberPlace {
  hands?: true;
}

const PROVIDED_CLASS: readonly string[] = ["useClass", "useExisting"];
const PROVIDED_VALUE: readonly string[] = ["useValue", "useFactory"];
/** Members of a function value that run the value itself. */
const RUNS_RECEIVER: readonly string[] = ["call", "apply", "bind"];
const PRIMITIVE = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike;

/** Whether no value of a type is a function: a primitive, `null`, `undefined`, or an object whose type states members and no call. */
const isData = (checker: ts.TypeChecker, type: ts.Type): boolean => {
  if (type.isUnion()) return type.types.every((each) => isData(checker, each));
  if ((type.flags & (PRIMITIVE | ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)) !== 0) return true;
  return (type.flags & ts.TypeFlags.Object) !== 0 && (checker.getPropertiesOfType(type).length > 0 || checker.getIndexInfosOfType(type).length > 0) && checker.getPropertyOfType(type, "apply") === undefined;
};

/** A member's name without the symbol id a program gives a unique symbol or a private name, so two programs name it alike. */
const memberKey = ({ escapedName }: ts.Symbol): string => String(escapedName).replace(/^__@(.*)@\d+$/, "__@$1").replace(/^__#\d+@/, "__#");

/** What `type` says of its values; undefined when it, or a class above it, bounds none of them. Every object has the members the language gives all of them, a function those of any function. */
function shapeOf(checker: ts.TypeChecker, type: ts.Type | undefined): Shape | undefined {
  const apparent = type === undefined ? undefined : checker.getApparentType(checker.getNonNullableType(type));
  if (apparent === undefined || unbounded(apparent) || !basesResolved(checker, apparent)) return undefined;
  const properties = checker.getPropertiesOfType(apparent);
  /** Types whose join no value can have, as two private members of one name, say nothing of the object that has both. */
  if (apparent.isIntersection() && properties.length === 0) return undefined;
  const states = properties.map(memberKey);
  const own = new Set(states);
  return {
    has: (member) => own.has(member) || checker.getPropertyOfType(apparent, member) !== undefined,
    requires: properties.filter((property) => (property.flags & ts.SymbolFlags.Optional) === 0).map(memberKey),
    states,
    callable: checker.getSignaturesOfType(apparent, ts.SignatureKind.Call).length > 0,
  };
}

/** The members a key expression names, by its literal or its type: none for a number, which names no method, and undefined where neither states them. */
function keysAt(key: ts.Expression, checker: ts.TypeChecker | undefined): readonly string[] | undefined {
  const expression = unwrapped(key);
  if (ts.isStringLiteralLike(expression) || ts.isNumericLiteral(expression)) return [expression.text];
  const type = checker?.getTypeAtLocation(expression);
  if (type === undefined) return undefined;
  const names = (type.isUnion() ? type.types : [type]).map((each) => (each.isStringLiteral() || each.isNumberLiteral() ? String(each.value) : (each.flags & ts.TypeFlags.NumberLike) !== 0 ? "" : (each.flags & ts.TypeFlags.UniqueESSymbol) !== 0 ? memberKey(each as ts.UniqueESSymbolType as unknown as ts.Symbol) : undefined));
  return names.every((name) => name !== undefined) ? names.filter((name) => name !== "") : undefined;
}

/** The members that may hold a function among those objects bring under the keys their types state; undefined where one's type states none. */
function membersOf(objects: readonly ts.Expression[], checker: ts.TypeChecker | undefined): readonly string[] | undefined {
  const types = objects.map((object) => (checker === undefined ? undefined : checker.getApparentType(checker.getNonNullableType(checker.getTypeAtLocation(object)))));
  return types.every((type) => type !== undefined && !unbounded(type) && checker!.getIndexInfosOfType(type).length === 0 && checker!.getPropertiesOfType(type).length > 0) ? types.flatMap((type) => checker!.getPropertiesOfType(type!).filter((property) => !isData(checker!, checker!.getTypeOfSymbol(property))).map(memberKey)) : undefined;
}

const namesOf = (name: ts.PropertyName | ts.BindingName, checker: ts.TypeChecker | undefined): readonly string[] | undefined =>
  ts.isComputedPropertyName(name) ? keysAt(name.expression, checker) : ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name) ? [] : [name.text];

/** Whether a value of type `value` can stand where `held` is the declared type: necessary for assignability in every mode of the language, whatever type arguments are. */
const fits = (value: Shape | undefined, held: Shape): boolean => value === undefined || ((!held.callable || value.callable) && held.requires.every((member) => value.has(member)));

/** Whether one object can be a value of both types. A type that states no member says nothing of the objects under it. */
const mayBeOne = (written: Shape, receiver: Shape): boolean => written.states.some((member) => receiver.has(member)) && (fits(written, receiver) || fits(receiver, written));

/** `fileOf`: the repository path of a source, none for one outside it. */
export function createSuppliedMembers(fileOf: (source: ts.SourceFile) => string | undefined): SuppliedMembers {
  const byName = new Map<string, Supplier[]>();
  const provided = new Set<string>();
  const open: Shape[] = [];
  const add = (supplier: Supplier): void => void byName.set(supplier.place.name, [...(byName.get(supplier.place.name) ?? []), supplier]);
  const keyOf = (node: ts.Node): string => `${fileOf(node.getSourceFile())}:${node.getStart()}`;
  return {
    named: (name) => (byName.get(name) ?? []).map((supplier) => (supplier.owner !== undefined && provided.has(supplier.owner) ? { ...supplier, shape: undefined } : supplier)),
    rewritten: (shape) => open.some((written) => mayBeOne(written, shape)),
    readUntyped: (place) => add({ place, shape: undefined }),
    read(sources, checker) {
      const typeAt = (node: ts.Node): ts.Type | undefined => checker?.getTypeAtLocation(node);
      const shaped = (type: ts.Type | undefined): Shape | undefined => (checker === undefined ? undefined : shapeOf(checker, type));
      /** `names`: undefined where the source states none, so any member may be the one; `held`: what the program types as the member's value. */
      const supply = (names: readonly string[] | undefined, at: ts.Node, shape: Shape | undefined, more: Pick<Supplier, "owner" | "written"> = {}, held: ts.Node | "unstated" = at): void => {
        if (names === undefined) return void (shape === undefined ? undefined : open.push(shape));
        const data = checker !== undefined && held !== "unstated" && isData(checker, checker.getTypeAtLocation(held));
        for (const name of names) add({ place: placeAt(at, name, fileOf)!, shape, ...more, ...(data ? { data } : {}) });
      };
      /** The members of `type` that `node` takes from another declaration, which its own value supplies too. */
      const supplyTaken = (node: ts.Node, type: ts.Type | undefined, shape: Shape | undefined, taken: (declaration: ts.Declaration) => boolean, owner?: string): void => {
        for (const property of type === undefined ? [] : checker!.getPropertiesOfType(type)) for (const declaration of property.declarations ?? []) {
          const name = ts.getNameOfDeclaration(declaration);
          if (declaration.parent !== node && name !== undefined && fileOf(declaration.getSourceFile()) !== undefined && taken(declaration)) supply(namesOf(name as ts.PropertyName, checker), name, shape, owner === undefined ? {} : { owner });
        }
      };
      const visit = (node: ts.Node, provides: boolean): void => {
        if (ts.isClassLike(node)) {
          const owner = keyOf(node);
          const type = typeAt(node);
          const instance = shaped(type);
          const symbol = node.name === undefined ? undefined : checker?.getSymbolAtLocation(node.name);
          const itself = shaped(symbol === undefined ? undefined : checker?.getTypeOfSymbol(symbol));
          for (const member of node.members) {
            const shape = isStatic(member) ? itself : instance;
            if (ts.isConstructorDeclaration(member)) for (const parameter of member.parameters) if (ts.isParameterPropertyDeclaration(parameter, member)) supply(namesOf(parameter.name, checker), parameter.name, instance, { owner });
            if (holdsValue(member)) supply(namesOf(member.name, checker), member.name, shape, { owner });
            /** Whoever reads a decorated field writes it: the framework the decorator tells of it. */
            if (ts.isPropertyDeclaration(member) && ts.getDecorators(member) !== undefined) supply(namesOf(member.name, checker), member.name, shape, { written: true });
          }
          if (node.heritageClauses !== undefined) supplyTaken(node, type, instance, holdsValue, owner);
        }
        if (ts.isObjectLiteralExpression(node)) {
          const type = typeAt(node);
          const shape = provides ? undefined : shaped(type);
          for (const property of node.properties) if (!ts.isSpreadAssignment(property)) supply(namesOf(property.name, checker), property.name, shape);
          if (node.properties.some(ts.isSpreadAssignment)) supplyTaken(node, type, shape, () => true);
        }
        const key = ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) ? node.name.text : "";
        if (PROVIDED_CLASS.includes(key)) {
          const symbol = checker?.getSymbolAtLocation(unwrapped((node as ts.PropertyAssignment).initializer));
          const named = symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias ? checker!.getAliasedSymbol(symbol) : symbol;
          for (const declaration of named?.declarations ?? []) provided.add(keyOf(declaration));
        }
        ts.forEachChild(node, (child) => visit(child, provides || PROVIDED_VALUE.includes(key)));
      };
      for (const source of sources) {
        visit(source, false);
        for (const { expression, value, members, from } of writesIn(source)) {
          const target = unwrapped(expression);
          if (members !== undefined) {
            /** The object `Object.assign` writes is the one it returns, under the types it joins. */
            const object = from !== undefined && "keysOf" in from && ts.isCallExpression(expression.parent) ? expression.parent : target;
            supply(from === undefined ? undefined : "key" in from ? keysAt(from.key, checker) : membersOf(from.keysOf, checker), expression, shaped(typeAt(object)) ?? shaped(typeAt(target)), { written: true }, "unstated");
          } else if (ts.isPropertyAccessExpression(target)) supply([target.name.text], target.name, shaped(typeAt(unwrapped(target.expression))), { written: true }, value ?? target);
          else if (ts.isElementAccessExpression(target)) supply(keysAt(target.argumentExpression, checker), target.argumentExpression, shaped(typeAt(unwrapped(target.expression))), { written: true }, value ?? target);
        }
      }
    },
  };
}

/** Whether a member of a class or an object is declared with what it holds. */
function holdsValue(declaration: ts.Declaration): declaration is ts.MethodDeclaration | ts.AccessorDeclaration | ts.PropertyDeclaration {
  return ((ts.isMethodDeclaration(declaration) || ts.isAccessor(declaration)) && declaration.body !== undefined) || (ts.isPropertyDeclaration(declaration) && declaration.initializer !== undefined);
}

/** The compiler's program as a proof reads it. */
export interface CallRunsProgram {
  checker: ts.TypeChecker;
  /** Whether a file is a declared package's or the language's own library. */
  isOutside(file: ts.SourceFile): boolean;
  /** Whether a file is one of the language's own libraries. */
  isLanguage(file: ts.SourceFile): boolean;
  /** The repository path of a source, none for one outside it. */
  fileOf(source: ts.SourceFile): string | undefined;
}

/**
 * Reads, in one program, what each call runs. A step and a library's code are each stated on what proves them, never on
 * the absence of another candidate:
 *
 * - a step at the one declaration with a body that the receiver's own type (a class or a literal of the repository) states
 *   for the member, when no other value can have that type (`isOnlyMadeBy`) and nothing the sources show supplies that
 *   member to one or writes it;
 * - a library's code when the member is declared as code (`isCode`), when only that library can make a value of the type
 *   (`isBranded`), or when the value called is one the library makes (`madeOutside`), while the repository supplies none.
 *
 * Everything else is open, with the declarations it may run as candidates. A supplier is left out of them only where its
 * type lacks a member the receiver's requires, which no mode of the language assigns.
 */
export function createCallRuns({ checker, isOutside, isLanguage, fileOf }: CallRunsProgram, supplied: SuppliedMembers): (call: ts.CallExpression) => CallRuns | undefined {
  const outside = (declaration: ts.Declaration): boolean => isOutside(declaration.getSourceFile());
  const constituentsOf = (type: ts.Type): readonly ts.Type[] => (type.isUnion() ? type.types : [type]);
  const symbolAt = (name: ts.Node): ts.Symbol | undefined => {
    const symbol = checker.getSymbolAtLocation(name);
    return symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  };
  /** Whether a member is declared where the library holds its code: a function, or a member of a class or of an interface a value of the same name constructs or is. */
  const isCode = (declaration: ts.Declaration): boolean => {
    const holder = declaration.parent;
    return ts.isClassLike(holder) || ts.isFunctionDeclaration(declaration) || (ts.isInterfaceDeclaration(holder) && isConstructed(checker.getSymbolAtLocation(holder.name)));
  };
  /** Whether a type's values are built by the value of its own name: it is a class, or an interface that value constructs or is. */
  const isConstructed = (symbol: ts.Symbol | undefined): boolean => {
    if (symbol === undefined || (symbol.flags & ts.SymbolFlags.Value) === 0) return false;
    if ((symbol.flags & ts.SymbolFlags.Class) !== 0) return true;
    const value = checker.getTypeOfSymbol(symbol);
    const prototype = checker.getPropertyOfType(value, "prototype");
    return value.symbol === symbol || [...value.getConstructSignatures().map((signature) => signature.getReturnType()), ...(prototype === undefined ? [] : [checker.getTypeOfSymbol(prototype)])].some((made) => made.symbol === symbol);
  };
  /** The members of a type that only what declares them can give a value: private ones of a class, and those under a symbol a package declares. */
  const brandsOf = (type: ts.Type, declared: (declaration: ts.Declaration) => boolean): readonly string[] =>
    checker.getPropertiesOfType(type).filter((property) => (property.flags & ts.SymbolFlags.Optional) === 0 && (property.declarations ?? []).some((declaration) => {
      if (!declared(declaration)) return false;
      const name = ts.getNameOfDeclaration(declaration);
      if ((ts.getCombinedModifierFlags(declaration) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0 || (name !== undefined && ts.isPrivateIdentifier(name))) return true;
      if (name === undefined || !ts.isComputedPropertyName(name)) return false;
      const key = checker.getTypeAtLocation(name.expression);
      return (key.flags & ts.TypeFlags.UniqueESSymbol) !== 0 && key.symbol.declarations?.every((declared) => outside(declared) && !isLanguage(declared.getSourceFile())) === true;
    })).map(memberKey);
  const isBuilt = (type: ts.Type): boolean => constituentsOf(type).every(({ symbol }) => symbol?.declarations?.every(outside) === true && isConstructed(symbol));
  const isBranded = (type: ts.Type): boolean => constituentsOf(type).every((each) => brandsOf(each, outside).length > 0);
  /** Whether a library states a type of its own at `node`; a bare type parameter is what it was given, which it hands back. */
  const isOwnType = (node: ts.TypeNode | undefined): boolean => {
    if (node === undefined) return false;
    if (ts.isParenthesizedTypeNode(node)) return isOwnType(node.type);
    if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) return node.types.every(isOwnType);
    return (checker.getTypeFromTypeNode(node).flags & ts.TypeFlags.TypeParameter) === 0;
  };
  const isWritten = (receiver: ts.Type, member: string): boolean => {
    const shape = shapeOf(checker, receiver);
    return shape === undefined || supplied.rewritten(shape) || supplied.named(member).some((supplier) => supplier.written === true && supplier.data !== true && (supplier.shape === undefined || mayBeOne(supplier.shape, shape)));
  };
  /** Whether a type states no function at any depth: its values are data. */
  const isPlain = (type: ts.Type, seen: ReadonlySet<ts.Type> = new Set()): boolean => {
    if (seen.has(type) || (type.flags & (PRIMITIVE | ts.TypeFlags.Null | ts.TypeFlags.Undefined)) !== 0) return true;
    const next = new Set([...seen, type]);
    if (type.isUnion()) return type.types.every((each) => isPlain(each, next));
    if (checker.isArrayType(type) || checker.isTupleType(type)) return checker.getTypeArguments(type as ts.TypeReference).every((each) => isPlain(each, next));
    return (type.flags & ts.TypeFlags.Object) !== 0 && isData(checker, type) && checker.getPropertiesOfType(type).every((property) => isPlain(checker.getTypeOfSymbol(property), next)) && checker.getIndexInfosOfType(type).every((index) => isPlain(index.type, next));
  };
  /** Whether no function of the repository can be in a value: data, what a library declares, or what a library makes of nothing else. */
  const holdsNone = (expression: ts.Expression, seen: ReadonlySet<ts.Node>): boolean => {
    const value = unwrapped(expression);
    if (ts.isArrayLiteralExpression(value)) return value.elements.every((element) => !ts.isSpreadElement(element) && holdsNone(element, seen));
    if (ts.isObjectLiteralExpression(value)) return value.properties.every((property) => ts.isPropertyAssignment(property) && holdsNone(property.initializer, seen));
    if (isPlain(checker.getTypeAtLocation(value)) || (ts.isIdentifier(value) && symbolAt(value)?.declarations?.every(outside) === true)) return true;
    const through = madeOutside(value, seen);
    return through !== undefined && through.every(({ hands }) => hands === undefined) && !isHanded(value, seen);
  };
  /** Whether a function of the repository may be in what a call or construction makes a library's value of: an argument, the value whose method it calls, or what the function of the repository it calls returns. */
  const isHanded = (expression: ts.Expression, seen: ReadonlySet<ts.Node>): boolean => {
    const maker = unwrapped(expression);
    if (!ts.isCallExpression(maker) && !ts.isNewExpression(maker)) return false;
    if (!(maker.arguments ?? []).every((given) => holdsNone(given, seen))) return true;
    const declaration = checker.getResolvedSignature(maker)?.declaration;
    if (declaration !== undefined && !ts.isJSDocSignature(declaration) && !outside(declaration)) {
      const returned = "body" in declaration && !seen.has(declaration) ? returnedBy(declaration) : undefined;
      return returned !== undefined && !holdsNone(returned, new Set([...seen, declaration]));
    }
    const callee = unwrapped(maker.expression);
    return ts.isPropertyAccessExpression(callee) && (isHanded(callee.expression, seen) || madeOutside(callee.expression, seen)?.some(({ hands }) => hands === true) === true);
  };

  /**
   * The declarations a value a library makes is read through, and none for a value no reading proves to be one: the result
   * of its call or construction, a member its code declares, or an argument it hands a function, each under a type of its
   * own. A declaration of the repository is read through what it is initialized with while nothing writes it, and a
   * function of the repository through the one value it returns. What an accessor returned is its reader's.
   */
  const madeOutside = (expression: ts.Expression, seen: ReadonlySet<ts.Node> = new Set()): readonly HolderPlace[] | undefined => {
    const value = unwrapped(expression);
    if (ts.isCallExpression(value) || ts.isNewExpression(value)) {
      const declaration = checker.getResolvedSignature(value)?.declaration;
      if (declaration === undefined || ts.isJSDocSignature(declaration)) return undefined;
      if (!outside(declaration)) return seen.has(declaration) || !("body" in declaration) || ts.isConstructorDeclaration(declaration) ? undefined : throughReturn(declaration, new Set([...seen, declaration]));
      return ts.isConstructorDeclaration(declaration) || ts.isConstructSignatureDeclaration(declaration) || isOwnType(declaration.type) ? [] : undefined;
    }
    if (ts.isIdentifier(value)) return throughSymbol(symbolAt(value), checker.getTypeAtLocation(value), undefined, seen);
    return ts.isPropertyAccessExpression(value) ? throughSymbol(symbolAt(value.name), checker.getTypeAtLocation(value), value.expression, seen) : undefined;
  };
  /** Whether reading an expression runs an accessor of the repository, which the library's code alone does not state. */
  const readsAccessor = (expression: ts.Expression): boolean => {
    const value = unwrapped(expression);
    return ts.isPropertyAccessExpression(value) && ((symbolAt(value.name)?.declarations ?? []).some((declaration) => ts.isAccessor(declaration) && !outside(declaration)) || readsAccessor(value.expression));
  };
  const throughReturn = (declaration: { body?: ts.ConciseBody | undefined }, seen: ReadonlySet<ts.Node>): readonly HolderPlace[] | undefined => {
    const returned = returnedBy(declaration);
    return returned === undefined ? undefined : madeOutside(returned, seen);
  };
  /** The one value a function returns. */
  const returnedBy = ({ body }: { body?: ts.ConciseBody | undefined }): ts.Expression | undefined => {
    if (body === undefined || !ts.isBlock(body)) return body;
    const returned = body.statements.at(-1);
    return body.statements.length === 1 && ts.isReturnStatement(returned!) ? returned.expression : undefined;
  };
  /** `seenAs`: the type the program gives the value where it reads it; `holder`: the object the member is read of, an expression or the pattern that takes it apart. */
  const throughSymbol = (symbol: ts.Symbol | undefined, seenAs: ts.Type, holder: ts.Expression | ts.BindingPattern | undefined, seen: ReadonlySet<ts.Node>): readonly HolderPlace[] | undefined => {
    const declarations = (symbol?.declarations ?? []).filter((each) => !ts.isInterfaceDeclaration(each) && !ts.isModuleDeclaration(each));
    const [declaration, ...others] = declarations;
    if (declaration === undefined || seen.has(declaration)) return undefined;
    const next = new Set([...seen, declaration]);
    /** Whether a library makes the object the member is read of. */
    const isMade = (): boolean => holder !== undefined && (isBranded(checker.getApparentType(checker.getTypeAtLocation(holder))) || (ts.isObjectBindingPattern(holder) || ts.isArrayBindingPattern(holder) ? madeByPattern(holder, next) : madeOutside(holder, next)) !== undefined);
    if (declarations.every(outside)) return declarations.every((each) => "type" in each && isOwnType(each.type as ts.TypeNode | undefined)) && (holder === undefined || declarations.every(isCode) || isMade()) ? [] : undefined;
    if (others.length > 0) return undefined;
    if (ts.isBindingElement(declaration)) return throughElement(declaration, next);
    if (ts.isParameter(declaration)) return givenOutside(declaration) ? [] : undefined;
    if (ts.isAccessor(declaration) || (!ts.isVariableDeclaration(declaration) && !ts.isClassElement(declaration) && !ts.isTypeElement(declaration) && !ts.isObjectLiteralElement(declaration))) return undefined;
    /** A member the repository states as plain data and the program calls is one the library that made the object put there. */
    if (!ts.isVariableDeclaration(declaration) && isData(checker, checker.getTypeAtLocation(declaration)) && !isData(checker, seenAs)) return isMade() ? [] : undefined;
    const name = ts.getNameOfDeclaration(declaration);
    const place = name === undefined ? undefined : placeAt(name, symbol!.name, fileOf);
    if (place === undefined || (!ts.isVariableDeclaration(declaration) && isWritten(checker.getTypeAtLocation(declaration.parent), symbol!.name))) return undefined;
    const initializer = ts.isVariableDeclaration(declaration) ? ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0 ? declaration.initializer : undefined)
      : (ts.isPropertyDeclaration(declaration) && ts.getDecorators(declaration) === undefined) || ts.isPropertyAssignment(declaration) ? declaration.initializer : undefined;
    const rest = ts.isShorthandPropertyAssignment(declaration) ? throughSymbol(checker.getShorthandAssignmentValueSymbol(declaration), seenAs, undefined, next) : initializer === undefined ? undefined : madeOutside(initializer, next);
    if (rest === undefined) return undefined;
    return [{ ...place, ...(initializer !== undefined && isHanded(initializer, next) ? { hands: true as const } : {}) }, ...rest];
  };
  const throughElement = (element: ts.BindingElement, seen: ReadonlySet<ts.Node>): readonly HolderPlace[] | undefined => {
    const name = element.propertyName ?? element.name;
    if (element.dotDotDotToken !== undefined || element.initializer !== undefined || !ts.isObjectBindingPattern(element.parent) || !ts.isIdentifier(name)) return undefined;
    return throughSymbol(checker.getPropertyOfType(checker.getTypeAtLocation(element.parent), name.text), checker.getTypeAtLocation(element), element.parent, seen);
  };
  const madeByPattern = (pattern: ts.BindingPattern, seen: ReadonlySet<ts.Node>): readonly HolderPlace[] | undefined => {
    const holder = pattern.parent;
    if (ts.isBindingElement(holder)) return throughElement(holder, seen);
    return ts.isParameter(holder) ? (givenOutside(holder) ? [] : undefined) : holder.initializer === undefined ? undefined : madeOutside(holder.initializer, seen);
  };
  const typeOfMember = (type: ts.Type | undefined, name: string): ts.Type | undefined => {
    const member = type === undefined ? undefined : checker.getPropertyOfType(type, name);
    return member === undefined ? undefined : checker.getNonNullableType(checker.getTypeOfSymbol(member));
  };
  /** Whether a library hands the parameter its value: the function is an argument of its call, and the call's signature states the parameter's type. */
  const givenOutside = (parameter: ts.ParameterDeclaration): boolean => {
    const taker = parameter.parent;
    if (parameter.initializer !== undefined) return false;
    const expected = ts.isArrowFunction(taker) || ts.isFunctionExpression(taker) ? checker.getContextualType(taker)
      : ts.isMethodDeclaration(taker) && ts.isObjectLiteralExpression(taker.parent) && ts.isIdentifier(taker.name) ? typeOfMember(checker.getContextualType(taker.parent), taker.name.text) : undefined;
    const signature = expected?.getCallSignatures()[0]?.declaration;
    if (signature === undefined || ts.isJSDocSignature(signature) || !outside(signature)) return false;
    const given = signature.parameters.filter(({ name }) => !ts.isIdentifier(name) || name.text !== "this")[taker.parameters.indexOf(parameter)];
    return given !== undefined && isOwnType(given.type);
  };

  /** Whether a type is the one that declares `holder`'s members: the class or literal itself, one below it, or one a library joins it with. */
  const declares = (type: ts.Type, holder: ts.Node, seen: ReadonlySet<ts.Type> = new Set()): boolean =>
    !seen.has(type) && (type.isUnion() ? type.types.every((each) => declares(each, holder, seen)) : type.isIntersection() ? type.types.some((each) => declares(each, holder, seen))
      : type.symbol?.declarations?.includes(holder as ts.Declaration) === true || (type.isClassOrInterface() || ((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0 ? checker.getBaseTypes((type as ts.TypeReference).target ?? type) : []).some((above) => declares(above, holder, new Set([...seen, type]))));

  /**
   * Whether no value but one of its own class or literal can be at `expression`, though a type admits any value of its
   * shape: the type has a private member, the expression is `this`, or it reads what constructs the value or writes it out.
   */
  const isOnlyMadeBy = (expression: ts.Expression, type: ts.Type, seen: ReadonlySet<ts.Node> = new Set()): boolean => {
    const value = unwrapped(expression);
    if (value.kind === ts.SyntaxKind.ThisKeyword || ts.isObjectLiteralExpression(value) || ts.isNewExpression(value) || constituentsOf(type).every((each) => brandsOf(each, () => true).length > 0)) return true;
    /** A library's call hands back, joined with its own members or not, what it was given. */
    if (ts.isCallExpression(value)) return checker.getResolvedSignature(value)?.declaration !== undefined && outside(checker.getResolvedSignature(value)!.declaration!) && value.arguments.some((given) => isOnlyMadeBy(given, checker.getTypeAtLocation(given), seen));
    const [declaration, ...others] = symbolAt(ts.isPropertyAccessExpression(value) ? value.name : value)?.declarations ?? [];
    if (declaration === undefined || others.length > 0 || seen.has(declaration)) return false;
    const isFixed = ts.isVariableDeclaration(declaration) ? (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0 : (ts.isPropertyDeclaration(declaration) || ts.isPropertyAssignment(declaration)) && !isWritten(checker.getTypeAtLocation(declaration.parent), (declaration.name as ts.Identifier).text);
    const initializer = isFixed ? (declaration as ts.VariableDeclaration | ts.PropertyDeclaration | ts.PropertyAssignment).initializer : undefined;
    return initializer !== undefined && isOnlyMadeBy(initializer, checker.getTypeAtLocation(initializer), new Set([...seen, declaration]));
  };

  const read = (call: ts.CallExpression): CallRuns | undefined => {
    const callee = unwrapped(call.expression);
    const signature = checker.getResolvedSignature(call)?.declaration;
    const value = checker.getTypeAtLocation(callee);
    const chosen = signature !== undefined && !ts.isJSDocSignature(signature) ? signature : undefined;
    const callsOutside = chosen !== undefined && outside(chosen);
    if (callsOutside && ts.isIdentifier(callee) && symbolAt(callee)?.declarations?.every(outside) === true) return { candidates: [], outside: chosen };
    if (callsOutside && !unbounded(value) && !ts.isCallExpression(callee)) {
      const shape = shapeOf(checker, value);
      const isUnique = isBranded(value);
      const filled = isUnique && constituentsOf(value).flatMap((each) => brandsOf(each, outside)).some((brand) => supplied.named(brand).some((supplier) => shape === undefined || fits(supplier.shape, shape)));
      const through = filled ? undefined : madeOutside(callee);
      /** A type any function fits is the library's where a declaration of the repository is read to the call that makes it. */
      if (through !== undefined && (isUnique || through.length > 0)) return { candidates: [], outside: chosen, ...(through.length === 0 ? {} : { through }) };
    }
    if (!ts.isPropertyAccessExpression(callee) || RUNS_RECEIVER.includes(callee.name.text) || callee.expression.kind === ts.SyntaxKind.SuperKeyword) return undefined;
    const held = checker.getNonNullableType(checker.getTypeAtLocation(callee.expression));
    const receiver = checker.getApparentType(held);
    const symbol = symbolAt(callee.name);
    const named = symbol?.declarations ?? [];
    const shape = unbounded(receiver) ? undefined : shapeOf(checker, receiver);
    if (shape === undefined || symbol === undefined || named.length === 0) return undefined;
    const isOwn = (place: MemberPlace): boolean => named.some((declaration) => placeKey(placeOfDeclaration(declaration, fileOf)) === placeKey(place));
    const suppliers = (held.flags & PRIMITIVE) !== 0 ? [] : supplied.named(callee.name.text).filter((supplier) => supplier.data !== true && (supplier.written === true ? supplier.shape === undefined || mayBeOne(supplier.shape, shape) : isOwn(supplier.place) || fits(supplier.shape, shape)));
    const candidates = [...new Map(suppliers.map(({ place }) => [placeKey(place)!, place])).values()];
    const isRewritten = supplied.rewritten(shape) || suppliers.some(({ written }) => written === true);
    const made = (held.flags & PRIMITIVE) !== 0 || candidates.length > 0 ? undefined : madeOutside(callee.expression);
    const handed = made?.some(({ hands }) => hands === true) === true ? { through: made, ofReceiver: true as const } : {};
    if (named.every(outside)) {
      const isProven = candidates.length === 0 && !supplied.rewritten(shape) && ((held.flags & PRIMITIVE) !== 0 || named.every(isCode) || isBuilt(receiver) || isBranded(receiver) || made !== undefined);
      return isProven ? { candidates, outside: named[0]!, ...handed } : { candidates };
    }
    if (callsOutside && candidates.length === 0 && named.every((declaration) => isData(checker, checker.getTypeAtLocation(declaration)))) return isBranded(receiver) || made !== undefined ? { candidates, outside: chosen, ...handed } : { candidates };
    const [body, ...others] = named.filter((declaration) => ts.isPropertyAssignment(declaration) || ts.isShorthandPropertyAssignment(declaration) || holdsValue(declaration));
    const place = body === undefined || others.length > 0 || named.some((declaration) => declaration.parent !== body.parent) ? undefined : placeOfDeclaration(body, fileOf);
    const isOnly = place !== undefined && !isRewritten && candidates.every((candidate) => placeKey(candidate) === placeKey(place)) && (isBranded(receiver) || (declares(receiver, body!.parent) && isOnlyMadeBy(callee.expression, receiver)));
    return isOnly ? { candidates, step: place } : { candidates };
  };
  return (call) => {
    const runs = read(call);
    return runs?.outside !== undefined && readsAccessor(call.expression) ? { candidates: runs.candidates } : runs;
  };
}

const placeKey = (place: MemberPlace | undefined): string | undefined => (place === undefined ? undefined : `${place.file}:${place.line}:${place.name}`);

function placeAt(node: ts.Node, name: string, fileOf: (source: ts.SourceFile) => string | undefined): MemberPlace | undefined {
  const source = node.getSourceFile();
  const file = fileOf(source);
  return file === undefined ? undefined : { file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, name };
}

function placeOfDeclaration(declaration: ts.Declaration, fileOf: (source: ts.SourceFile) => string | undefined): MemberPlace | undefined {
  const name = ts.getNameOfDeclaration(declaration);
  const text = name === undefined ? undefined : ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression) ? name.expression.text : undefined;
  return text === undefined ? undefined : placeAt(name!, text, fileOf);
}
