import ts from "typescript";
import { basesResolved, unbounded } from "./receiver-types.ts";
import { isStatic, unwrapped } from "./syntax.ts";

/** A declaration that supplies a member, where its name stands. */
export interface MemberPlace {
  file: string;
  /** 1-based. */
  line: number;
  name: string;
}

/** A value of the repository that may be the receiver of a member call, by the declaration of the member it supplies. */
interface Supplier {
  place: MemberPlace;
  /** Every member of the value's type; undefined for a value no type bounds where it is used. */
  members: ReadonlySet<string> | undefined;
  callable: boolean;
  /** The member holds a primitive, which no call runs. */
  primitive?: true;
  /** The class that declares the member, for a class a dependency-injection provider may supply for another token. */
  owner?: string;
}

/** What the sources of a snapshot supply, by member name, over every program that reads them. */
export interface SuppliedMembers {
  named(name: string): readonly Supplier[];
  /** Reads what `sources` supply, typed by `checker`; without one, their types are unknown and each supplies any value. */
  read(sources: readonly ts.SourceFile[], checker?: ts.TypeChecker): void;
  /** Reads a member something other than a TypeScript source gives an object no type bounds. */
  readUntyped(place: MemberPlace): void;
}

/** What running a call can run in the repository, and the library declaration that runs when it is none of it. */
export interface CallRuns {
  declarations: readonly MemberPlace[];
  outside?: ts.Declaration;
}

const PROVIDED_CLASS: readonly string[] = ["useClass", "useExisting"];
const PROVIDED_VALUE: readonly string[] = ["useValue", "useFactory"];
/** Members every function value has: requiring one excludes no function of the repository. */
const FUNCTION_MEMBERS: ReadonlySet<string> = new Set(["apply", "call", "bind", "toString", "length", "name", "prototype", "arguments", "caller"]);
/** Members of a function value that run the value itself. */
const RUNS_RECEIVER: readonly string[] = ["call", "apply", "bind"];
const PRIMITIVE = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike;

/** Whether every value of a type is a primitive, `null` or `undefined`, so none is a function. */
const isPrimitive = (type: ts.Type): boolean => (type.isUnion() ? type.types.every(isPrimitive) : (type.flags & (PRIMITIVE | ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)) !== 0);

/** A member's name without the symbol id a program gives a unique symbol or a private name, so two programs name it alike. */
const memberKey = ({ escapedName }: ts.Symbol): string => String(escapedName).replace(/^__@(.*)@\d+$/, "__@$1").replace(/^__#\d+@/, "__#");
const isCallable = (checker: ts.TypeChecker, type: ts.Type): boolean => checker.getSignaturesOfType(type, ts.SignatureKind.Call).length > 0;

/** `fileOf`: the repository path of a source, none for one outside it. */
export function createSuppliedMembers(fileOf: (source: ts.SourceFile) => string | undefined): SuppliedMembers {
  const byName = new Map<string, Supplier[]>();
  const provided = new Set<string>();
  const add = (supplier: Supplier): void => void byName.set(supplier.place.name, [...(byName.get(supplier.place.name) ?? []), supplier]);
  const keyOf = (node: ts.Node): string => `${fileOf(node.getSourceFile())}:${node.getStart()}`;
  return {
    named: (name) => (byName.get(name) ?? []).map((supplier) => (supplier.owner !== undefined && provided.has(supplier.owner) ? { ...supplier, members: undefined } : supplier)),
    readUntyped: (place) => add({ place, members: undefined, callable: true }),
    read(sources, checker) {
      const typed = (type: ts.Type | undefined): Pick<Supplier, "members" | "callable"> =>
        checker === undefined || type === undefined || unbounded(type) || !basesResolved(checker, type) ? { members: undefined, callable: true } : { members: new Set(checker.getPropertiesOfType(type).map(memberKey)), callable: isCallable(checker, type) };
      const supply = (name: ts.Node | undefined, value: Pick<Supplier, "members" | "callable">, owner?: string, held = name): void => {
        const place = name === undefined ? undefined : placeOfName(name, fileOf);
        const primitive = place !== undefined && checker !== undefined && isPrimitive(checker.getTypeAtLocation(held!));
        if (place !== undefined) add({ place, ...value, ...(primitive ? { primitive } : {}), ...(owner === undefined ? {} : { owner }) });
      };
      const visit = (node: ts.Node, provides: boolean): void => {
        if (ts.isClassLike(node)) {
          const owner = keyOf(node);
          const instance = typed(checker?.getTypeAtLocation(node));
          const symbol = node.name === undefined ? undefined : checker?.getSymbolAtLocation(node.name);
          const itself = typed(symbol === undefined ? undefined : checker?.getTypeOfSymbol(symbol));
          for (const member of node.members) {
            if (ts.isConstructorDeclaration(member)) for (const parameter of member.parameters) if (ts.isParameterPropertyDeclaration(parameter, member)) supply(parameter.name, instance, owner);
            if (((ts.isMethodDeclaration(member) || ts.isAccessor(member)) && member.body !== undefined) || (ts.isPropertyDeclaration(member) && member.initializer !== undefined)) {
              supply(member.name, isStatic(member) ? itself : instance, owner);
            }
          }
        }
        if (ts.isObjectLiteralExpression(node)) {
          const type = checker?.getTypeAtLocation(node);
          const literal = provides || isMerged(node) ? { members: undefined, callable: true } : typed(type);
          for (const property of node.properties) supply(property.name, literal);
          if (node.properties.some(ts.isSpreadAssignment)) for (const property of type === undefined ? [] : checker!.getPropertiesOfType(type)) for (const declaration of property.declarations ?? []) if (declaration.parent !== node) supply(ts.getNameOfDeclaration(declaration), literal);
        }
        if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left))) {
          supply(ts.isPropertyAccessExpression(node.left) ? node.left.name : node.left.argumentExpression, typed(checker?.getTypeAtLocation(node.left.expression)), undefined, node.left);
        }
        const key = ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) ? node.name.text : "";
        if (PROVIDED_CLASS.includes(key)) {
          const symbol = checker?.getSymbolAtLocation(unwrapped((node as ts.PropertyAssignment).initializer));
          const named = symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias ? checker!.getAliasedSymbol(symbol) : symbol;
          for (const declaration of named?.declarations ?? []) provided.add(keyOf(declaration));
        }
        ts.forEachChild(node, (child) => visit(child, provides || PROVIDED_VALUE.includes(key)));
      };
      for (const source of sources) visit(source, false);
    },
  };
}

/**
 * Reads, in one program, what each call may run. A value has every required member of its declared type, so a declaration
 * of the repository runs under a member call only when what supplies it (a class, an object literal, an object the member
 * is written on) has every required member of the receiver's type and is callable where that type is, or when it is itself
 * what the type declares the member by, as in an object a library assembles from a literal. What a literal spreads is
 * supplied by the literal too, and what `Object.assign` merges by any value. That is necessary for
 * assignability in every mode of the language and holds whatever type arguments are, so a declaration is left out only
 * where no typed value can bring it. A call of a library value whose type requires more than a function has is bounded alike.
 * A member the repository declares as a primitive is no function: where a call of it has a library's signature, the
 * library assembled the object it is called on (as a form's fields from its model), so the library's code runs.
 */
export function createCallRuns(checker: ts.TypeChecker, supplied: SuppliedMembers, isOutside: (file: ts.SourceFile) => boolean, fileOf: (source: ts.SourceFile) => string | undefined): (call: ts.CallExpression) => CallRuns | undefined {
  const requiredOf = (type: ts.Type): readonly ts.Symbol[] => checker.getPropertiesOfType(type).filter((property) => (property.flags & ts.SymbolFlags.Optional) === 0);
  const mayBring = ({ members, callable }: Supplier, required: readonly ts.Symbol[], called: boolean): boolean =>
    members === undefined || ((!called || callable) && required.every((property) => members.has(memberKey(property))));

  return (call) => {
    const callee = unwrapped(call.expression);
    const signature = checker.getResolvedSignature(call)?.declaration;
    const value = checker.getTypeAtLocation(callee);
    if (signature !== undefined && !ts.isJSDocSignature(signature) && isOutside(signature.getSourceFile()) && !unbounded(value)) {
      const required = requiredOf(value).filter((property) => !FUNCTION_MEMBERS.has(property.name));
      if (required.some((property) => supplied.named(property.name).every((supplier) => !mayBring(supplier, required, true)))) return { declarations: [], outside: signature };
    }
    if (!ts.isPropertyAccessExpression(callee) || RUNS_RECEIVER.includes(callee.name.text) || callee.expression.kind === ts.SyntaxKind.SuperKeyword) return undefined;
    const held = checker.getNonNullableType(checker.getTypeAtLocation(callee.expression));
    const receiver = checker.getApparentType(held);
    const named = checker.getSymbolAtLocation(callee.name)?.declarations ?? [];
    if (unbounded(receiver) || named.length === 0) return undefined;
    const required = requiredOf(receiver);
    const own = new Set(named.flatMap((declaration) => placeKey(placeOfName(ts.getNameOfDeclaration(declaration), fileOf)) ?? []));
    const suppliers = (held.flags & PRIMITIVE) !== 0 ? [] : supplied.named(callee.name.text).filter((supplier) => supplier.primitive !== true && (own.has(placeKey(supplier.place)!) || mayBring(supplier, required, isCallable(checker, receiver))));
    const declarations = [...new Map(suppliers.map(({ place }) => [placeKey(place)!, place])).values()];
    const written = named.filter((declaration) => !isOutside(declaration.getSourceFile()));
    if (written.length === 0) return { declarations, outside: named[0]! };
    const assembled = signature !== undefined && !ts.isJSDocSignature(signature) && isOutside(signature.getSourceFile()) && written.every((declaration) => isPrimitive(checker.getTypeAtLocation(declaration)));
    return assembled ? { declarations, outside: signature } : { declarations };
  };
}

/** Whether a literal is an argument of `Object.assign`, which gives its members to another object. */
function isMerged(node: ts.ObjectLiteralExpression): boolean {
  const call = node.parent;
  return ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "assign" && ts.isIdentifier(call.expression.expression) && call.expression.expression.text === "Object";
}

const placeKey = (place: MemberPlace | undefined): string | undefined => (place === undefined ? undefined : `${place.file}:${place.line}:${place.name}`);

function placeOfName(name: ts.Node | undefined, fileOf: (source: ts.SourceFile) => string | undefined): MemberPlace | undefined {
  const text = name === undefined ? undefined : ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression) ? name.expression.text : undefined;
  const source = name?.getSourceFile();
  const file = source === undefined ? undefined : fileOf(source);
  return text === undefined || file === undefined ? undefined : { file, line: source!.getLineAndCharacterOfPosition(name!.getStart(source)).line + 1, name: text };
}
