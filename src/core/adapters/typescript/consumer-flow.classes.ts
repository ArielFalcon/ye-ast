import ts from "typescript";
import type { Program, Unit } from "./consumer-flow.index.ts";
import { COMPONENTS, isModule, type ComponentRow } from "./consumer-flow.callees.ts";
import { constantValue, declaredType, declaringScope, localVariable, namedFunction, propertyNameText, type NamedFunction } from "./consumer-flow.syntax.ts";
import { angularCoreExport, injectedClass } from "./angular-injection.ts";
import { HOLDER_ROWS } from "./consumer-flow.holders.ts";
import { extendedInSight, handedOnNames, openNames } from "./class-extensions.ts";
import { constructorParameters, hasModifier, isStatic, thisClass, typeName, unwrapped } from "./syntax.ts";

/** A class of the snapshot with the unit that declares it. */
export interface ClassRef {
  unit: Unit;
  cls: ts.ClassDeclaration;
}

/** The class a name denotes in `unit`: one it declares, or one it imports from a file of the snapshot. */
export function classNamed(program: Program, unit: Unit, name: string): ClassRef | undefined {
  const local = unit.classes.get(name);
  if (local !== undefined) return { unit, cls: local };
  if (!unit.imports.has(name)) return undefined;
  const origin = program.index.origin(unit.file, name);
  if (origin === undefined || origin === "external") return undefined;
  const owner = program.index.units.get(origin.file);
  const cls = owner?.classes.get(origin.name);
  return owner === undefined || cls === undefined ? undefined : { unit: owner, cls };
}

/** The class a class extends, when its clause names a class of the snapshot. */
export function baseOf(program: Program, ref: ClassRef): ClassRef | undefined {
  const clause = ref.cls.heritageClauses?.find((candidate) => candidate.token === ts.SyntaxKind.ExtendsKeyword);
  const base = clause?.types[0]?.expression;
  return base !== undefined && ts.isIdentifier(base) ? classNamed(program, ref.unit, base.text) : undefined;
}

/** The class and the bases above it that resolve, nearest first, each once. */
export function lineage(program: Program, ref: ClassRef): ClassRef[] {
  const found: ClassRef[] = [];
  for (let current: ClassRef | undefined = ref; current !== undefined && !found.some((held) => held.cls === current!.cls); current = baseOf(program, current)) found.push(current);
  return found;
}

/** A key read from `Symbol` (`[Symbol.iterator]`) is a symbol, which no string name ever equals. */
function keyedBySymbol(name: ts.PropertyName): boolean {
  if (!ts.isComputedPropertyName(name)) return false;
  const key = unwrapped(name.expression);
  return ts.isPropertyAccessExpression(key) && ts.isIdentifier(key.expression) && key.expression.text === "Symbol";
}

/**
 * The declaration that may be the member `name` denotes. Names are the language's: `render`, `'render'` and `['render']`
 * are one; a name computed from anything else may denote any, so it is the declaration. An overloaded method is its
 * implementation. Static members live on the constructor: `statics` selects the side, and a member of the other side
 * never answers.
 */
export function memberDeclaration(cls: ts.ClassLikeDeclaration, name: string, statics?: boolean): ts.ClassElement | ts.ParameterDeclaration | undefined {
  const named = cls.members.filter((member) => member.name !== undefined && (statics === undefined || isStatic(member) === statics));
  const written = named.filter((member) => propertyNameText(member.name!) === name);
  return (
    named.find((member) => propertyNameText(member.name!) === undefined && !keyedBySymbol(member.name!)) ??
    written.find((member) => !ts.isMethodDeclaration(member) || member.body !== undefined) ??
    written[0] ??
    (statics !== true && ts.isClassDeclaration(cls) ? constructorParameters(cls).find((parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === name) : undefined)
  );
}

/** The method a class declares under `name` on its instances: a method, or a property initialized with a function. */
export function methodDeclared(cls: ts.ClassLikeDeclaration, name: string): NamedFunction | undefined {
  const member = memberDeclaration(cls, name, false);
  if (member === undefined || ts.isParameter(member) || member.name === undefined || propertyNameText(member.name) !== name) return undefined;
  const fn = ts.isMethodDeclaration(member) ? member : ts.isPropertyDeclaration(member) && member.initializer !== undefined && (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer)) ? member.initializer : undefined;
  return fn === undefined ? undefined : namedFunction(fn);
}

/** A function that is a method of a declared class: one it declares, or a property of it initialized with the function. */
export interface ClassMethod {
  owner: ts.ClassDeclaration;
  name: string;
  /** Its declaration has no body, so it runs nothing itself. */
  abstract: boolean;
}

/** The method of a class a function is; undefined for a function no class declares, which no class can declare again. */
export function classMethodOf({ node, name }: NamedFunction): ClassMethod | undefined {
  const member = ts.isMethodDeclaration(node) ? node : node.parent;
  if (!ts.isClassElement(member) || !ts.isClassDeclaration(member.parent)) return undefined;
  return { owner: member.parent, name, abstract: ts.isMethodDeclaration(node) && hasModifier(node, ts.SyntaxKind.AbstractKeyword) };
}

/** Whether an instance may run another declaration of a method than the class's own: a class below declares its name again, or one the snapshot does not name may. */
export function mayBeOverridden(program: Program, { owner, name }: ClassMethod): boolean {
  return familyOf(program, owner).some(({ cls }) => (cls !== owner && memberDeclaration(cls, name, false) !== undefined) || !extendedInSight(cls, open(program), program.importable));
}

const FAMILIES = new WeakMap<Program, ReadonlyMap<ts.ClassDeclaration, readonly ClassRef[]>>();

/** A class and the classes of the snapshot below it. */
function familyOf(program: Program, cls: ts.ClassDeclaration): readonly ClassRef[] {
  const held = FAMILIES.get(program) ?? familiesOf(program);
  FAMILIES.set(program, held);
  return held.get(cls) ?? [];
}

function familiesOf(program: Program): ReadonlyMap<ts.ClassDeclaration, readonly ClassRef[]> {
  const families = new Map<ts.ClassDeclaration, ClassRef[]>();
  for (const unit of program.index.units.values()) for (const cls of unit.classes.values()) {
    for (const above of lineage(program, { unit, cls })) families.set(above.cls, [...(families.get(above.cls) ?? []), { unit, cls }]);
  }
  return families;
}

/**
 * The functions a call of a method on an instance can run: the declaration the call names, unless it is abstract, and
 * each one a class below declares under its name. An abstract declaration no class of the snapshot implements stands alone.
 */
export function implementationsOf(program: Program, file: string, named: NamedFunction): { file: string; named: NamedFunction }[] {
  const method = classMethodOf(named);
  if (method === undefined) return [{ file, named }];
  const below = familyOf(program, method.owner).flatMap(({ unit, cls }) => {
    const redeclared = cls === method.owner ? undefined : methodDeclared(cls, method.name);
    return redeclared === undefined || classMethodOf(redeclared)?.abstract === true ? [] : [{ file: unit.file, named: redeclared }];
  });
  return method.abstract && below.length > 0 ? below : [{ file, named }, ...below];
}

/** The declared instance a member access reads, using the same receiver proof for local and cross-file flow. */
export function memberReceiver(program: Program, unit: Unit, access: ts.PropertyAccessExpression): ClassRef | undefined {
  const receiver = unwrapped(access.expression);
  if (receiver.kind !== ts.SyntaxKind.ThisKeyword) return injectedInstance(program, unit, receiver);
  const cls = thisClass(access);
  const declared = cls?.name === undefined ? undefined : unit.classes.get(cls.name.text);
  return declared !== undefined && declared === cls ? { unit, cls: declared } : undefined;
}

/**
 * The class of the instance `receiver` denotes when the framework injects it: a field initialized by `inject(X)`, a
 * parameter property of a decorated class, or a local `const x = inject(X)`. A declared type alone is no provenance.
 */
export function injectedInstance(program: Program, unit: Unit, receiver: ts.Expression): ClassRef | undefined {
  const name = injectedName(unit, receiver);
  return name === undefined ? undefined : classNamed(program, unit, name);
}

/** The name `unit` gives the class of the instance `receiver` denotes when the framework injects it. */
function injectedName(unit: Unit, receiver: ts.Expression): string | undefined {
  const bare = unwrapped(receiver);
  if (ts.isPropertyAccessExpression(bare) && bare.expression.kind === ts.SyntaxKind.ThisKeyword) return injectedField(unit, thisClass(bare), bare.name.text);
  return ts.isIdentifier(bare) ? injectedLocal(unit, bare) : undefined;
}

/** Whether `receiver` names the field or the constant that a signal made by Angular's own factory was written to; a name for another holder's signal is not its owner. */
export function holdsSignal(program: Program, unit: Unit, receiver: ts.Expression): boolean {
  const holder = unwrapped(receiver);
  const made = (value: ts.Expression | undefined, where: Unit): boolean => {
    const call = value === undefined ? undefined : unwrapped(value);
    const factory = call !== undefined && ts.isCallExpression(call) ? angularCoreExport(call.expression, where) : undefined;
    return factory !== undefined && HOLDER_ROWS.some(({ name, writable }) => writable === true && name === factory);
  };
  if (ts.isIdentifier(holder)) return made(constantValue(holder), unit);
  const instance = ts.isPropertyAccessExpression(holder) ? memberReceiver(program, unit, holder) : undefined;
  if (instance === undefined || !ts.isPropertyAccessExpression(holder)) return false;
  for (const { unit: where, cls } of lineage(program, instance)) {
    const member = memberDeclaration(cls, holder.name.text, false);
    if (member !== undefined) return ts.isPropertyDeclaration(member) && made(member.initializer, where);
  }
  return false;
}

/** The component of the snapshot that a call of an injected library service creates, and the row that says how the caller reaches its instance. */
export function createdComponent(program: Program, unit: Unit, call: ts.CallExpression): { component: ClassRef; row: ComponentRow } | undefined {
  const callee = unwrapped(call.expression);
  const created = call.arguments[0];
  if (!ts.isPropertyAccessExpression(callee) || created === undefined || !ts.isIdentifier(created) || declaringScope(created) !== unit.tree) return undefined;
  const service = injectedName(unit, callee.expression);
  const imported = service === undefined ? undefined : unit.imports.get(service);
  const row = COMPONENTS.find((candidate) => candidate.method === callee.name.text && candidate.service === imported?.imported && isModule(imported.module, candidate.module));
  const component = row === undefined ? undefined : classNamed(program, unit, created.text);
  return row === undefined || component === undefined ? undefined : { component, row };
}

function injectedField(unit: Unit, cls: ts.ClassLikeDeclaration | undefined, field: string): string | undefined {
  if (cls === undefined) return undefined;
  const property = cls.members.find((member): member is ts.PropertyDeclaration => ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name) && member.name.text === field);
  if (property !== undefined) return property.initializer === undefined ? undefined : injectedClass(property.initializer, unit);
  if (!ts.isClassDeclaration(cls) || !(ts.getDecorators(cls)?.length ?? 0)) return undefined;
  const parameter = constructorParameters(cls).find((candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === field && ts.isParameterPropertyDeclaration(candidate, candidate.parent));
  return parameter?.type === undefined ? undefined : typeName(parameter.type);
}

function injectedLocal(unit: Unit, identifier: ts.Identifier): string | undefined {
  const initializer = localVariable(identifier)?.initializer;
  return initializer === undefined ? undefined : injectedClass(initializer, unit);
}

/** The decorators of `@angular/core` that only let the framework build an instance: every other one binds the members of the class to a template, a host or a hook. */
const INJECTABLE_DECORATORS: ReadonlySet<string> = new Set(["Injectable", "Service"]);

function onlyInjectable(unit: Unit, { expression }: ts.Decorator): boolean {
  const name = angularCoreExport(ts.isCallExpression(expression) ? expression.expression : expression, unit);
  return name !== undefined && INJECTABLE_DECORATORS.has(name);
}

/**
 * Whether only a written call runs a method. The member carries no decorator, and for its class and each class below it,
 * whose instances run it too: no code reads it by a computed key, no decorator does more than make it injectable, no type above it is one of a library,
 * whose code would call the members it declares, and it is never handed to code that could build and drive an instance of
 * it. A class is handed on by any value use but the ones that only obtain or register an instance: `inject(X)`,
 * `X.member`, `instanceof X` and an element of a `providers` list.
 */
export function runsWhereWritten(program: Program, ref: ClassRef, name: string): boolean {
  const member = memberDeclaration(ref.cls, name);
  const decorated = member !== undefined && ts.canHaveDecorators(member) && (ts.getDecorators(member)?.length ?? 0) > 0;
  return !decorated && !keyedClasses(program).has(ref.cls) && familyOf(program, ref.cls).every(({ unit, cls }) =>
    cls.name !== undefined && !handedOn(program).has(cls.name.text) && (ts.getDecorators(cls) ?? []).every((decorator) => onlyInjectable(unit, decorator)) && ownHierarchy(program, unit, cls, new Set()));
}

/** Whether every type above a declaration is one the snapshot declares. */
function ownHierarchy(program: Program, unit: Unit, declaration: ts.ClassDeclaration | ts.InterfaceDeclaration, seen: Set<ts.Node>): boolean {
  if (seen.has(declaration)) return true;
  seen.add(declaration);
  return (declaration.heritageClauses ?? []).flatMap(({ types }) => [...types]).every(({ expression }) => {
    if (!ts.isIdentifier(expression)) return false;
    const origin = unit.imports.has(expression.text) ? program.index.origin(unit.file, expression.text) : { file: unit.file, name: expression.text };
    const owner = origin === undefined || origin === "external" ? undefined : program.index.units.get(origin.file);
    const above = owner?.tree.statements.find((statement): statement is ts.ClassDeclaration | ts.InterfaceDeclaration => (ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement)) && statement.name?.text === (origin as { name: string }).name);
    return owner !== undefined && above !== undefined && ownHierarchy(program, owner, above, seen);
  });
}

const KEYED = new WeakMap<Program, ReadonlySet<ts.ClassDeclaration>>();

/** The classes a member of which some code reads by a key that is no literal, through `this`, an injected instance or a name declared of the class: those above and below that class too, whose members its instances hold. */
function keyedClasses(program: Program): ReadonlySet<ts.ClassDeclaration> {
  const held = KEYED.get(program);
  if (held !== undefined) return held;
  const keyed = new Set<ts.ClassDeclaration>();
  const visit = (unit: Unit, node: ts.Node): void => {
    if (ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(node.argumentExpression) && !ts.isNumericLiteral(node.argumentExpression)) {
      const ref = instanceClass(program, unit, unwrapped(node.expression));
      for (const { cls } of ref === undefined ? [] : [...lineage(program, ref), ...familyOf(program, ref.cls)]) keyed.add(cls);
    }
    node.forEachChild((child) => visit(unit, child));
  };
  for (const unit of program.index.units.values()) visit(unit, unit.tree);
  KEYED.set(program, keyed);
  return keyed;
}

/** The class of the instance an expression denotes: `this`, one the framework injects, or a name or a field declared of the class. */
function instanceClass(program: Program, unit: Unit, receiver: ts.Expression): ClassRef | undefined {
  if (receiver.kind === ts.SyntaxKind.ThisKeyword) {
    const cls = thisClass(receiver);
    return cls !== undefined && ts.isClassDeclaration(cls) ? { unit, cls } : undefined;
  }
  const injected = injectedInstance(program, unit, receiver);
  if (injected !== undefined) return injected;
  const field = ts.isPropertyAccessExpression(receiver) && receiver.expression.kind === ts.SyntaxKind.ThisKeyword ? thisClass(receiver)?.members.find((member) => ts.isPropertyDeclaration(member) && propertyNameText(member.name) === receiver.name.text) : undefined;
  const type = ts.isIdentifier(receiver) ? declaredType(receiver) : field !== undefined && ts.isPropertyDeclaration(field) ? field.type : undefined;
  const name = type === undefined ? undefined : typeName(type);
  return name === undefined ? undefined : classNamed(program, unit, name);
}

const OPEN = new WeakMap<Program, ReadonlySet<string>>();

function open(program: Program): ReadonlySet<string> {
  const held = OPEN.get(program) ?? openNames(program.index.units.values());
  OPEN.set(program, held);
  return held;
}

const HANDED_ON = new WeakMap<Program, ReadonlySet<string>>();

function handedOn(program: Program): ReadonlySet<string> {
  const held = HANDED_ON.get(program) ?? handedOnNames(program.index.units.values());
  HANDED_ON.set(program, held);
  return held;
}
