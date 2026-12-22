import type { Node } from "web-tree-sitter";
import type { LibraryMember, LibraryReading, LibrarySignatures, LibraryType } from "../../ports/library-signatures.port.ts";
import { typeVariableAround, variableInScope, type VariableInScope } from "../tree-sitter/java-declared-variables.ts";
import { statedType } from "../tree-sitter/java-receiver-bindings.ts";
import { enclosingBody, fieldsOf } from "../tree-sitter/java-function-value-calls.ts";
import { COMMENT_NODES, resolve, supertypesOf, TYPE_NAMES } from "./java-declared-types.ts";
import type { GeneratedMember } from "./java-generated-members.ts";
import { inheritedMembers, type InheritedMembers } from "./java-inherited-members.ts";
import { integerLiteralValue } from "./java-literals.ts";
import { arrayOf, isAtMost, selectOverload, typeStatedFor, unboxedOf } from "./java-overloads.ts";
import { JAVA_BOXES, JAVA_PRIMITIVES, type ExpressionTyping, type JavaExpressionType, type JavaPrimitive, type JavaType, type JavaTypeCause, type LibraryJavaType, type RepositoryJavaType, type Subtyping, type TypeArgument } from "./java-expression-types.types.ts";
import { classHead, parseTypeText, typeParameterName, type TypeText, type Wildcard } from "./java-library-type-text.ts";
import { functionalMember } from "./java-library-members.ts";
import { enclosingType, thisType } from "./java-project.ts";
import { PLATFORM_TYPE_NAMES } from "./java-platform-type-names.ts";
import { dimensionsOf, modifierWords, OBJECT_METHODS, supertypeClauses, type JavaFile, type JavaProject, type MethodDecl, type TypeDecl } from "./java-symbols.ts";

export { JAVA_PRIMITIVES, JAVA_TYPE_CAUSES } from "./java-expression-types.types.ts";
export type { ExpressionTyping, JavaExpressionType, JavaPrimitive, JavaType, JavaTypeCause, LibraryJavaType, RepositoryJavaType, Subtyping, TypeArgument } from "./java-expression-types.types.ts";

export interface ExpressionTypingSources {
  project: JavaProject;
  /** The library signatures the host declared; absent when none was. */
  libraries?: LibraryReading;
  /** The type and every repository type above it, or `undefined` when one of its supertypes is not a repository type. */
  ancestors(type: TypeDecl): readonly TypeDecl[] | undefined;
  /** The type and every repository type above it, whatever else its supertypes include. */
  above(type: TypeDecl): readonly TypeDecl[];
  /** The member a repository call names, as the receiver reading selects it; absent for a reader that selects none. */
  selected?(invocation: Node, file: JavaFile): { method: MethodDecl } | { generated: GeneratedMember } | undefined;
  /**
   * Reads as the sources show it what only a declaration they do not hold could change: a type name a supertype outside
   * the repository may redefine, and a field one may hide. Such a type says what a receiver is stated to hold and proves
   * nothing, so no reader binds a call by it.
   */
  shown?: true;
}

/** A member of a library type a call of one name may select, with the type variables in scope at it. */
export interface LibraryCandidate {
  member: LibraryMember;
  environment: Environment;
}

/** The node kinds of the tables that type an expression, which a reader finds a use with. */
export const EXPRESSION_KINDS: string[] = [
  "identifier",
  "this",
  "super",
  "field_access",
  "method_invocation",
  "object_creation_expression",
  "cast_expression",
  "parenthesized_expression",
  "ternary_expression",
  "decimal_integer_literal",
  "hex_integer_literal",
  "octal_integer_literal",
  "binary_integer_literal",
  "decimal_floating_point_literal",
  "hex_floating_point_literal",
  "true",
  "false",
  "character_literal",
  "string_literal",
  "null_literal",
  "array_access",
  "array_creation_expression",
  "class_literal",
  "binary_expression",
  "unary_expression",
  "instanceof_expression",
  "assignment_expression",
  "update_expression",
  "lambda_expression",
  "method_reference",
  "switch_expression",
];

type Environment = ReadonlyMap<string, JavaType | undefined>;

const OBJECT = "java.lang.Object";
const QUALIFIED = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;
const PACKAGE_SEGMENT = /^[a-z]/;
const SIMPLE_NAME = /^[A-Za-z_$][\w$]*$/;
const NUMBER_LITERALS: ReadonlySet<string> = new Set(["integral_type", "floating_point_type", "boolean_type"]);
const INTEGER_LITERALS: ReadonlySet<string> = new Set(["decimal_integer_literal", "hex_integer_literal", "octal_integer_literal", "binary_integer_literal"]);
const FLOATING_LITERALS: ReadonlySet<string> = new Set(["decimal_floating_point_literal", "hex_floating_point_literal"]);
const BOOLEAN_OPERATORS: ReadonlySet<string> = new Set(["&&", "||", "==", "!=", "<", ">", "<=", ">="]);
const ARITHMETIC_OPERATORS: ReadonlySet<string> = new Set(["+", "-", "*", "/", "%", "<<", ">>", ">>>", "&", "|", "^"]);
const RECORD_KINDS: ReadonlySet<string> = new Set(["record_declaration"]);
/** Types nothing extends: a record and an enum (JLS 8.9, 8.10). */
const FINAL_KINDS: ReadonlySet<string> = new Set([...RECORD_KINDS, "enum_declaration"]);
/** Library types nothing extends, for a read whose signatures do not hold them. */
const FINAL_LIBRARY_TYPES: ReadonlySet<string> = new Set([...Object.values(JAVA_BOXES), "java.lang.String"]);
/** The values an int constant is narrowed to in a conditional (JLS 15.25.2). */
const NARROW_RANGES: Partial<Record<JavaPrimitive, readonly [number, number]>> = { byte: [-128, 127], short: [-32768, 32767], char: [0, 65535] };
/** The fields of a form that hold the expressions its type is read from. */
const OPERAND_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["method_invocation", ["object"]], ["field_access", ["object"]], ["array_access", ["array"]], ["assignment_expression", ["left"]],
  ["binary_expression", ["left", "right"]], ["unary_expression", ["operand"]], ["ternary_expression", ["consequence", "alternative"]],
]);
/** Forms that are no constant expression, whatever they hold (JLS 15.29). */
const NEVER_CONSTANT: ReadonlySet<string> = new Set(["method_invocation", "array_access", "assignment_expression", "update_expression"]);

const unknown = (cause: JavaTypeCause): JavaType => ({ kind: "unknown", cause });

function signaturesOf(sources: ExpressionTypingSources, file: JavaFile): LibrarySignatures | undefined {
  return sources.libraries?.of(file.path);
}

function libraryOf(sources: ExpressionTypingSources, fqn: string, file: JavaFile): LibraryJavaType {
  return { kind: "library", fqn, basis: signaturesOf(sources, file)?.typeOf(fqn) === undefined ? "named" : "declared-jdk" };
}

function agreed(types: readonly JavaType[]): JavaType | undefined {
  const [first] = types;
  if (first === undefined) return undefined;
  if (types.every((type) => keyOf(type) === keyOf(first))) return types.find(isAtMost) ?? first;
  const raw = first.kind === "library" && types.every((type) => type.kind === "library" && type.fqn === first.fqn);
  return raw ? { kind: "library", fqn: first.fqn, basis: first.basis } : undefined;
}

function keyOf(type: JavaType | undefined): string {
  if (type === undefined) return "?";
  switch (type.kind) {
    case "repository":
      return `#${type.type.file.path}:${type.type.fqn}${type.args === undefined ? "" : `<${type.args.map(keyOf).join(",")}>`}`;
    case "library":
      return `${type.fqn}${type.args === undefined ? "" : `<${type.args.map(keyOf).join(",")}>`}`;
    case "primitive":
      return `p:${type.name}`;
    case "array":
      return `${keyOf(type.element)}[]`;
    case "null":
      return "null";
    case "unknown":
      return `?:${type.cause}`;
  }
}

function dimensionCount(node: Node | undefined): number {
  return node === undefined ? 0 : (node.text.match(/\[\]/g) ?? []).length;
}

/** The type a written type node states, read once per typing. */
function writtenTypeOf(sources: ExpressionTypingSources, type: Node, file: JavaFile): JavaType {
  const { written } = fileReadingOf(sources, file);
  let stated = written.get(type.id);
  if (stated === undefined) written.set(type.id, (stated = readWrittenType(sources, type, file)));
  return stated;
}

/** The type a written type node states, its type arguments read once per declared type parameter. */
function readWrittenType(sources: ExpressionTypingSources, type: Node, file: JavaFile): JavaType {
  if (NUMBER_LITERALS.has(type.type)) {
    const name = type.text;
    return (JAVA_PRIMITIVES as readonly string[]).includes(name) ? { kind: "primitive", name: name as JavaPrimitive } : unknown("type-unresolved");
  }
  if (type.type === "array_type") {
    const element = type.namedChildren.find((child) => child !== null && child.type !== "dimensions");
    if (element === undefined) return unknown("type-unresolved");
    const dimensions = type.namedChildren.find((child) => child !== null && child.type === "dimensions");
    let result = writtenTypeOf(sources, element, file);
    for (let count = dimensionCount(dimensions); count > 0; count--) result = { kind: "array", element: result };
    return result;
  }
  if (!TYPE_NAMES.has(type.type) && type.type !== "identifier" && type.type !== "field_access") return unknown("type-unresolved");
  const written = (type.type === "generic_type" ? type.namedChildren[0] : type)?.text.replace(/\s+/g, "") ?? "";
  if (written === "var") return unknown("declaration-untyped");
  const [head = ""] = written.split(".");
  const variable = typeVariableAround(type, head);
  if (variable !== undefined) return isInOwnBound(variable, type) ? unknown("recursive") : boundTypeOf(sources, variable, file);
  const resolved = resolve(type, file, sources.project, enclosingType(type, file, sources.project), type, true);
  if (resolved?.kind === "repository") {
    if (resolved.type === undefined) return unknown("type-unresolved");
    const args = writtenArguments(sources, type, resolved.type.typeVariables.size, file);
    return { kind: "repository", type: resolved.type, ...(args === undefined ? {} : { args }) };
  }
  const named = resolved === undefined ? namedType(treeOf(type), file, sources) : undefined;
  if (named !== undefined) {
    const args = writtenArguments(sources, type, named.typeVariables.size, file);
    return { kind: "repository", type: named, ...(args === undefined ? {} : { args }) };
  }
  const fqn = resolved !== undefined ? resolved.fqn : unimportedLibraryName(type, familyOf(written), restOf(written), file, sources);
  if (fqn === undefined) return unknown("type-unresolved");
  const variables = signaturesOf(sources, file)?.typeOf(fqn)?.typeParameters.length;
  const args = writtenArguments(sources, type, variables, file);
  return { ...libraryOf(sources, fqn, file), ...(args === undefined ? {} : { args }) };
}

/** A written name's first segment. */
function familyOf(written: string): string {
  return written.split(".")[0] ?? "";
}

/** A written name's segments after its first. */
function restOf(written: string): string[] {
  return written.split(".").slice(1);
}

/**
 * The library type a simple name resolves to when the strict reading leaves it unsettled and no single-type import
 * binds it (ADR-0064): the one package whose declared JDK holds it, else the platform package the name's identity
 * settles (`JavaProject.typeIdentity`), which a supertype outside the repository withholds.
 */
function unimportedLibraryName(type: Node, head: string, rest: readonly string[], file: JavaFile, sources: ExpressionTypingSources): string | undefined {
  const scope = { file, type: enclosingType(type, file, sources.project), at: type };
  const origin = sources.project.importedTypeSources(head, scope);
  if (origin === undefined) return libraryClassOf(type, file, sources);
  if ("type" in origin) return undefined;
  if ("imported" in origin) return [origin.imported, ...rest].join(".");
  const named = [...new Set(origin.containers)].map((container) => [container, head, ...rest].join("."));
  const held = named.filter((fqn) => signaturesOf(sources, file)?.typeOf(fqn) !== undefined);
  if (held.length > 0) return held.length === 1 ? held[0] : undefined;
  const identity = sources.project.typeIdentity(head, scope);
  return origin.containers.some((container) => `${container}.${head}` === identity) ? [identity, ...rest].join(".") : undefined;
}

/** The type node a written name states, whatever its generic wrapper. */
function treeOf(type: Node): Node {
  return (type.type === "generic_type" ? type.namedChildren[0] : type) ?? type;
}

/** The type arguments a written type states, one per declared type parameter; `undefined` for none, a diamond and a count that differs. */
function writtenArguments(sources: ExpressionTypingSources, type: Node, expected: number | undefined, file: JavaFile): readonly TypeArgument[] | undefined {
  if (type.type !== "generic_type") return undefined;
  const stated = type.namedChildren.find((child) => child !== null && child.type === "type_arguments")?.namedChildren ?? undefined;
  if (stated === undefined || stated.length === 0) return undefined;
  if (expected !== undefined && stated.length !== expected) return undefined;
  return stated.map((argument) => argument === null || argument.type === "wildcard" ? undefined : writtenTypeOf(sources, argument, file));
}

/** A type variable's answer: its one bound, marked `bound` and `atMost`, or `type-variable`. */
function boundTypeOf(sources: ExpressionTypingSources, parameter: Node, file: JavaFile): JavaType {
  const bounds = parameter.namedChildren.find((child) => child !== null && child.type === "type_bound")?.namedChildren ?? [];
  if (bounds.length !== 1) return unknown("type-variable");
  const bound = atMostOf(writtenTypeOf(sources, bounds[0]!, file), signaturesOf(sources, file));
  return bound.kind === "repository" || bound.kind === "library" ? { ...bound, bound: true } : bound;
}

/** Whether `written` stands in the bound of a type parameter that the bound of `variable` names, itself or through others: `T extends Comparable<T>`. */
function isInOwnBound(variable: Node, written: Node): boolean {
  let holder: Node | null = written;
  while (holder !== null && holder.type !== "type_bound") holder = holder.parent;
  const parameter = holder?.parent;
  if (parameter == null) return false;
  const reached = new Map([[variable.id, variable]]);
  for (const [id, current] of reached) {
    if (id === parameter.id) return true;
    for (const name of current.namedChildren.find((child) => child?.type === "type_bound")?.descendantsOfType("type_identifier") ?? []) {
      const named = name === null ? undefined : typeVariableAround(name);
      if (named !== undefined) reached.set(named.id, named);
    }
  }
  return false;
}

function isFinalLibraryType(fqn: string, signatures: LibrarySignatures | undefined): boolean {
  const held = signatures?.typeOf(fqn);
  return held === undefined ? FINAL_LIBRARY_TYPES.has(fqn) : held.final === true;
}

/** The type as one the static type may be below, but for a class nothing extends. */
function atMostOf(type: JavaType, signatures: LibrarySignatures | undefined): JavaType {
  if (type.kind === "array") return { kind: "array", element: atMostOf(type.element, signatures) };
  if (type.kind === "library") return isFinalLibraryType(type.fqn, signatures) ? type : { ...type, atMost: true };
  return type.kind !== "repository" || FINAL_KINDS.has(type.type.node.type) || modifierWords(type.type.node).includes("final") ? type : { ...type, atMost: true };
}

/** A type written where the value is read: its type variables are in scope there, so each one's bound alone decides what it is below (JLS 4.10.2). */
function inScope(type: JavaType): JavaType {
  if (type.kind === "array") return { kind: "array", element: inScope(type.element) };
  if (type.kind !== "repository" && type.kind !== "library") return type;
  const { atMost, ...scoped } = type;
  return { ...scoped, ...(type.args === undefined ? {} : { args: type.args.map((argument) => argument === undefined ? undefined : inScope(argument)) }) };
}

/**
 * The type a member of `owner` writes with what the receiver states for each type variable of `owner` in it, at any depth
 * of its type arguments (JLS 4.5.2); none where the receiver states nothing it names. A variable the receiver leaves open
 * keeps the reading its declaration has.
 */
function statedTypeOf(sources: ExpressionTypingSources, written: Node, owner: TypeDecl, receiver: RepositoryJavaType): JavaType | undefined {
  const stated = typeStatedFor(written, owner, receiver, createExpressionTyping(sources));
  if (stated !== undefined) return stated;
  if (written.type === "array_type") {
    const element = written.childForFieldName("element");
    const type = element === null ? undefined : statedTypeOf(sources, element, owner, receiver);
    return type === undefined ? undefined : arrayOf(type, dimensionsOf(written));
  }
  if (written.type !== "generic_type") return undefined;
  const declared = writtenTypeOf(sources, written, owner.file);
  if ((declared.kind !== "repository" && declared.kind !== "library") || declared.args === undefined) return undefined;
  const nodes = written.namedChildren.find((child) => child?.type === "type_arguments")?.namedChildren ?? [];
  return { ...declared, args: declared.args.map((argument, index) => (nodes[index] == null ? undefined : statedTypeOf(sources, nodes[index], owner, receiver)) ?? argument) };
}

/** The type a member of `owner` writes, as a value of the receiver's type has it; none where it is a type variable nothing states. */
function memberTypeOf(sources: ExpressionTypingSources, written: Node, owner: TypeDecl, receiver: RepositoryJavaType | undefined): JavaType | undefined {
  const stated = receiver === undefined ? undefined : statedTypeOf(sources, written, owner, receiver);
  return stated ?? (typeVariableAround(written) !== undefined ? undefined : writtenTypeOf(sources, written, owner.file));
}

function receiverTypeOf(sources: ExpressionTypingSources, object: Node, file: JavaFile): JavaExpressionType {
  const type = typeOfOf(sources, object, file);
  return type.kind !== "array" && isAtMost(type) ? unknown("type-variable") : type;
}

/**
 * The library class a written type or a name denotes, when the declared JDK holds it: a qualified name, a single-type
 * import, `java.lang` or an on-demand import. A name no declaration of the repository binds is assumed not to be
 * redefined by a supertype outside the repository (ADR-0064), and an on-demand name is the one type exactly one package
 * offers (ADR-0062 decision 1). Any other name is not read.
 */
export function libraryClassOf(type: Node, file: JavaFile, sources: ExpressionTypingSources): string | undefined {
  if (!TYPE_NAMES.has(type.type) && type.type !== "identifier") return undefined;
  const signatures = signaturesOf(sources, file);
  if (signatures === undefined) return undefined;
  const written = (type.type === "generic_type" ? type.namedChildren[0] : type)?.text.replace(/\s+/g, "") ?? "";
  if (!QUALIFIED.test(written)) return undefined;
  const [head = "", ...rest] = written.split(".");
  if (head === "var" || typeVariableAround(type, head) !== undefined) return undefined;
  const scope = enclosingType(type, file, sources.project);
  if (PACKAGE_SEGMENT.test(head)) {
    const resolved = resolve(type, file, sources.project, scope, type, true);
    return resolved === undefined || resolved.kind === "repository" || signatures.typeOf(resolved.fqn) === undefined ? undefined : resolved.fqn;
  }
  const origin = sources.project.importedTypeSources(head, { file, type: scope, at: type });
  if (origin === undefined || "type" in origin) return undefined;
  const named = "imported" in origin ? [[origin.imported, ...rest].join(".")] : [...new Set(origin.containers)].map((container) => [container, head, ...rest].join("."));
  const held = named.filter((fqn) => signatures.typeOf(fqn) !== undefined);
  return held.length === 1 ? held[0] : undefined;
}

/**
 * The repository type a written name denotes where the resolver of a whole name settles none: its first name's, then a
 * member type each name after it adds, inherited ones included (JLS 8.5). The first is the one the scoping proves, or a
 * single-type import binds, which a supertype outside the repository is assumed not to redefine (ADR-0064 decision 1); in
 * a `shown` reading, the one the sources show.
 */
function namedType(type: Node, file: JavaFile, sources: ExpressionTypingSources): TypeDecl | undefined {
  const { project } = sources;
  const [head = "", ...members] = type.text.replace(/\s+/g, "").split(".");
  if (!SIMPLE_NAME.test(head) || typeVariableAround(type, head) !== undefined) return undefined;
  const scope = { file, type: enclosingType(type, file, project), at: type };
  const placed = (found: ReturnType<JavaProject["bindName"]>): TypeDecl | undefined => (typeof found === "object" && !("local" in found) ? found : undefined);
  const origin = project.importedTypeSources(head, scope);
  let named = placed(project.bindName(head, scope, "strict")) ?? (origin !== undefined && "type" in origin ? origin.type : sources.shown === true ? placed(project.bindName(head, scope, "lenient")) : undefined);
  if (named === undefined && sources.shown === true) return placed(project.lookupType(type.text.replace(/\s+/g, ""), { file, type: scope.type }));
  for (const member of members) named = named === undefined ? undefined : memberTypeNamed(named, member, sources);
  return named;
}

/** The member type of the name a type declares or inherits, by the scoping of its own body. */
function memberTypeNamed(type: TypeDecl, name: string, sources: ExpressionTypingSources): TypeDecl | undefined {
  const bound = sources.project.bindName(name, { file: type.file, type }, sources.shown === true ? "lenient" : "strict");
  return typeof bound === "object" && !("local" in bound) && bound.outer !== undefined && sources.above(type).includes(bound.outer) ? bound : undefined;
}

export function argumentsOf(invocation: Node): Node[] {
  return (invocation.childForFieldName("arguments")?.namedChildren ?? []).filter((child): child is Node => child !== null && !COMMENT_NODES.has(child.type));
}

/**
 * Every member named `name` that a call with these arguments may select in the class and the types above it (JLS
 * 15.12.2.1): fixed arity, or variable arity from one argument fewer than the parameters. A class is inherited through
 * its superclasses and interfaces, an interface's static members only by the interface itself (JLS 8.4.8, 9.4.1), and a
 * class name selects static members only. The type variables of each declaring type are substituted from the receiver's
 * type arguments through the supertypes' (JLS 4.5.2), and a member's own from its arguments when a parameter is
 * exactly that variable. `undefined` when a type of the closure is not held.
 */
export function libraryCandidates(receiver: LibraryJavaType, typeName: boolean, name: string, args: readonly Node[], file: JavaFile, sources: ExpressionTypingSources): readonly LibraryCandidate[] | undefined {
  const closure = libraryTypes(receiver, file, sources);
  if (closure === undefined) return undefined;
  return closure.flatMap(({ fqn, type, environment }) => {
    const inherited = fqn !== receiver.fqn && (type.kind === "interface" || type.kind === "annotation");
    return type.members.filter((member) => {
      const applies = member.parameters.length === args.length || (member.varargs && args.length >= member.parameters.length - 1);
      return member.name === name && applies && (member.static || !typeName) && !(member.static && inherited);
    }).map((member) => ({ member, environment: withMemberVariables(member, environment, args, file, sources) }));
  });
}

function libraryTypes(receiver: LibraryJavaType, file: JavaFile, sources: ExpressionTypingSources): { fqn: string; type: LibraryType; environment: Environment }[] | undefined {
  const signatures = signaturesOf(sources, file);
  if (signatures === undefined) return undefined;
  const found: { fqn: string; type: LibraryType; environment: Environment }[] = [];
  const seen = new Set<string>();
  const pending = [{ fqn: receiver.fqn, environment: environmentOf(receiver.fqn, receiver.args, signatures) }, { fqn: OBJECT, environment: new Map<string, JavaType | undefined>() }];
  for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
    const key = `${next.fqn}|${[...next.environment].map(([variable, bound]) => `${variable}=${keyOf(bound)}`).join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const type = signatures.typeOf(next.fqn);
    if (type === undefined) return undefined;
    found.push({ ...next, type });
    for (const supertype of type.supertypes) {
      const parsed = parseTypeText(supertype);
      if (parsed.kind !== "class") return undefined;
      pending.push({ fqn: parsed.name, environment: environmentOf(parsed.name, parsed.args.map((argument) => receiverFromText(argument, next.environment, sources, file)), signatures) });
    }
  }
  return found;
}

/** The type variables of a type bound to the arguments a use of it states; every one unknown unless there is one argument per variable. */
function environmentOf(fqn: string, args: readonly TypeArgument[] | undefined, signatures: LibrarySignatures): Environment {
  const names = (signatures.typeOf(fqn)?.typeParameters ?? []).map(typeParameterName);
  return new Map(names.map((variable, index) => [variable, args?.length === names.length ? args[index] : undefined]));
}

/** A member's own type variables, each the type of the arguments passed as a parameter of exactly that variable, a primitive's its wrapper (JLS 18.2.2), and unknown where those disagree or there is none. */
function withMemberVariables(member: LibraryMember, environment: Environment, args: readonly Node[], file: JavaFile, sources: ExpressionTypingSources): Environment {
  const own = new Set(member.typeParameters.map(typeParameterName));
  const inferred = new Map<string, JavaType | undefined>();
  const conflicting = new Set<string>();
  member.parameters.forEach((parameter, index) => {
    const parsed = parseTypeText(parameter);
    const argument = args[index];
    if (parsed.kind !== "variable" || !own.has(parsed.name) || argument === undefined || (member.varargs && index === member.parameters.length - 1)) return;
    const typed = typeOfOf(sources, argument, file);
    const passed = typed.kind === "primitive" ? libraryOf(sources, JAVA_BOXES[typed.name], file) : typed;
    const stated = passed.kind === "type-name" || passed.kind === "unknown" ? undefined : passed;
    if (!inferred.has(parsed.name)) inferred.set(parsed.name, stated);
    else if (keyOf(inferred.get(parsed.name)) !== keyOf(stated)) conflicting.add(parsed.name);
  });
  const merged = new Map(environment);
  for (const variable of own) merged.set(variable, conflicting.has(variable) ? undefined : inferred.get(variable));
  return merged;
}

function receiverFromText(text: TypeText | Wildcard, environment: Environment, sources: ExpressionTypingSources, file: JavaFile): JavaType | undefined {
  if (text.kind === "wildcard" || text.kind === "other") return undefined;
  if (text.kind === "variable") return environment.get(text.name);
  const args = text.args.length === 0 ? undefined : text.args.map((argument) => receiverFromText(argument, environment, sources, file));
  return { ...libraryOf(sources, text.name, file), ...(args === undefined ? {} : { args }) };
}

function fieldTypeFromText(text: string, environment: Environment, sources: ExpressionTypingSources, file: JavaFile): JavaType | undefined {
  if (text.endsWith("[]")) {
    const element = fieldTypeFromText(text.slice(0, -2), environment, sources, file);
    return element === undefined ? undefined : { kind: "array", element };
  }
  if ((JAVA_PRIMITIVES as readonly string[]).includes(text)) return { kind: "primitive", name: text as JavaPrimitive };
  return receiverFromText(parseTypeText(text), environment, sources, file);
}

/** A written return type and the type that declares the member. */
interface WrittenReturn {
  type: Node;
  owner: TypeDecl;
}

/**
 * The return types of the methods of the name and arity of a repository type and the types above it, and of the
 * accessor a record states for a component no method of its name replaces; `undefined` when a supertype is outside the
 * repository, a method of the name is variable-arity, or none is declared.
 */
function declared(type: TypeDecl, name: string, invocation: Node, file: JavaFile, sources: ExpressionTypingSources): WrittenReturn[] | undefined {
  const above = sources.ancestors(type);
  if (above === undefined) return undefined;
  const count = argumentsOf(invocation).length;
  const named = above.flatMap((ancestor) => ancestor.methods).filter((method) => method.name === name);
  if (named.some((method) => method.parameterTypes.length !== count && (method.node.childForFieldName("parameters")?.namedChildren ?? []).some((parameter) => parameter?.type === "spread_parameter"))) return undefined;
  const selected = named.filter((method) => method.parameterTypes.length === count);
  if (selected.length > 0) {
    const selection = selectOverload(selected, invocation, file, createExpressionTyping(sources));
    if (selection.kind === "none") return undefined;
    const returns = selection.methods.map((method) => ({ type: method.node.childForFieldName("type"), owner: method.owner }));
    return returns.every((entry): entry is WrittenReturn => entry.type !== null) ? returns : undefined;
  }
  const component = type.node.type === "record_declaration" && count === 0 && named.length === 0 ? componentOf(type, name) : undefined;
  return component === undefined ? undefined : [{ type: component, owner: type }];
}

/** A call without a receiver: the return types of the innermost enclosing type that has a member of the name (JLS 15.12.1). */
function unqualified(invocation: Node, name: string, file: JavaFile, sources: ExpressionTypingSources): WrittenReturn[] | undefined {
  for (let type = thisType(invocation, file, sources.project); type !== undefined; type = type.outer) {
    const above = sources.ancestors(type);
    if (above === undefined) return undefined;
    if (above.some((ancestor) => ancestor.methods.some((method) => method.name === name))) return declared(type, name, invocation, file, sources);
  }
  return undefined;
}

/** `a.m(..)` and `m(..)`: the type of the one value every candidate declaration of the name and arity returns. */
function chainOf(sources: ExpressionTypingSources, invocation: Node, file: JavaFile): JavaType {
  const name = invocation.childForFieldName("name")?.text;
  const object = invocation.childForFieldName("object");
  const args = argumentsOf(invocation);
  if (name === undefined) return unknown("member-unsettled");
  if (name === "toString" && args.length === 0) return libraryOf(sources, "java.lang.String", file);
  if (name === "hashCode" && args.length === 0) return { kind: "primitive", name: "int" };
  if (name === "equals" && args.length === 1) return { kind: "primitive", name: "boolean" };
  if (OBJECT_METHODS.has(name)) return unknown("member-unsettled");
  const receiver = object === null || object.type === "this" ? undefined : receiverTypeOf(sources, object, file);
  const around = receiver === undefined ? thisType(invocation, file, sources.project) : undefined;
  const holder: RepositoryJavaType | undefined = receiver?.kind === "repository" ? receiver : around === undefined ? undefined : { kind: "repository", type: around };
  const selected = sources.selected?.(invocation, file);
  if (selected !== undefined) {
    if ("method" in selected) {
      const type = selected.method.node.childForFieldName("type");
      return type === null ? unknown("member-unsettled") : memberTypeOf(sources, type, selected.method.owner, holder) ?? unknown("type-variable");
    }
    const made = selected.generated;
    if (made.kind === "accessor" && made.type !== undefined) {
      const owner = enclosingType(made.type, made.file, sources.project);
      return (owner === undefined ? undefined : memberTypeOf(sources, made.type, owner, holder)) ?? writtenTypeOf(sources, made.type, made.file);
    }
    if (made.kind === "built") return { kind: "repository", type: made.of };
    return unknown("member-unsettled");
  }
  if (receiver?.kind === "unknown") return receiver;
  const library = receiver?.kind === "library" ? receiver : receiver?.kind === "type-name" && receiver.names.kind === "library" ? receiver.names : undefined;
  if (library !== undefined) {
    if (library.basis === "named") return unknown("signatures-absent");
    const candidates = libraryCandidates(library, receiver?.kind === "type-name", name, args, file, sources);
    if (candidates === undefined) return unknown("signatures-absent");
    if (candidates.length === 0) return unknown("member-unsettled");
    const returns = candidates.map(({ member, environment }) => receiverFromText(parseTypeText(member.returns), environment, sources, file));
    if (returns.some((returned) => returned === undefined)) {
      const variable = candidates.some(({ member }) => parseTypeText(member.returns).kind === "variable");
      return unknown(variable ? "inference-needed" : "member-unsettled");
    }
    return agreed(returns as JavaType[]) ?? unknown("member-unsettled");
  }
  const returns =
    receiver?.kind === "repository"
      ? declared(receiver.type, name, invocation, file, sources)
      : receiver?.kind === "type-name" && receiver.names.kind === "repository"
        ? declared(receiver.names.type, name, invocation, file, sources)
        : object === null || object.type === "this"
          ? unqualified(invocation, name, file, sources)
          : undefined;
  if (returns === undefined) return unknown("member-unsettled");
  return agreed(returns.map(({ type, owner }) => memberTypeOf(sources, type, owner, holder) ?? unknown("type-variable"))) ?? unknown("member-unsettled");
}

/** The local variable the name denotes at its use, read once per typing: one in scope there, or the one whose own initializer holds it. */
function declarationOf(sources: ExpressionTypingSources, identifier: Node, file: JavaFile): VariableInScope {
  const { declarations } = fileReadingOf(sources, file);
  if (declarations.has(identifier.id)) return declarations.get(identifier.id);
  let found = variableInScope(identifier.text, identifier, { stopAtType: true });
  for (let parent = identifier.parent; found === undefined && parent !== null && parent.type !== "block"; parent = parent.parent) {
    if (parent.type === "variable_declarator" && parent.childForFieldName("name")?.text === identifier.text) found = { declaration: parent };
  }
  declarations.set(identifier.id, found);
  return found;
}

/** A variable the name denotes at its use, by the declarations whose scope holds the use; the class a bare name that no variable can denote names. */
function variableOrTypeName(sources: ExpressionTypingSources, identifier: Node, file: JavaFile): JavaExpressionType {
  const found = declarationOf(sources, identifier, file);
  if (found !== undefined) return "declaration" in found ? variableTypeOf(sources, found.declaration, file) : unknown("name-unbound");
  const field = fieldReceiver(sources, identifier, identifier.text, file);
  if (field !== undefined) return field;
  if (sources.shown !== true && declaresFieldAround(sources, identifier, file)) return unknown("member-unsettled");
  const type = writtenTypeOf(sources, identifier, file);
  return type.kind === "repository" || type.kind === "library" ? { kind: "type-name", names: type } : unknown("name-unbound");
}

/** Whether a type around the use, or a repository type above it, declares a field of the name. Fields a supertype outside the repository declares are not read (ADR-0064). */
function declaresFieldAround(sources: ExpressionTypingSources, identifier: Node, file: JavaFile): boolean {
  const first = thisType(identifier, file, sources.project);
  if (first === undefined) return true;
  for (let type: TypeDecl | undefined = first; type !== undefined; type = type.outer) if (sources.above(type).some((ancestor) => declaredField(ancestor, identifier.text) !== undefined)) return true;
  return false;
}

/**
 * What the innermost body around the use binds the name to: a field its class declares or inherits, else a variable of the
 * member an anonymous or a local class is written in (JLS 6.4.1).
 */
function fieldReceiver(sources: ExpressionTypingSources, at: Node, name: string | undefined, file: JavaFile): JavaType | undefined {
  if (name === undefined) return undefined;
  for (let body = enclosingBody(at); body !== undefined; body = enclosingBody(body)) {
    const field = fieldOfBody(sources, body, name, file);
    if (field === "unsettled") return undefined;
    if (field !== undefined) return field;
    const captured = variableInScope(name, body, { stopAtType: true });
    if (captured !== undefined) return "declaration" in captured ? variableTypeOf(sources, captured.declaration, file) : unknown("name-unbound");
  }
  return undefined;
}

/**
 * The field a type body's class declares or inherits under the name. `unsettled` where a supertype the sources do not
 * declare may hide it, or where the class is an anonymous or a local one, which only a `shown` reading reads.
 */
function fieldOfBody(sources: ExpressionTypingSources, body: Node, name: string, file: JavaFile): JavaType | "unsettled" | undefined {
  const holder = body.parent;
  const type = holder === null ? undefined : sources.project.typesOf(file).find(({ node }) => node.id === holder.id);
  if (type !== undefined) return fieldOn(sources, { kind: "repository", type }, name) ?? (sources.shown !== true && sources.ancestors(type) === undefined ? "unsettled" : undefined);
  if (holder === null || sources.shown !== true) return "unsettled";
  const own = fieldsOf(body).find((field) => field.childForFieldName("name")?.text === name);
  if (own !== undefined) {
    const written = writtenFieldType(own);
    return written === "untyped" ? unknown("declaration-untyped") : inScope(writtenTypeOf(sources, written, file));
  }
  for (const written of supertypesOf(holder)) {
    const above = writtenTypeOf(sources, written, file);
    const field = above.kind === "repository" ? fieldOn(sources, above, name) : undefined;
    if (field !== undefined) return field;
  }
  return undefined;
}

function fieldOn(sources: ExpressionTypingSources, receiver: RepositoryJavaType, name: string): JavaType | undefined {
  const fieldType = (owner: TypeDecl, node: Node | "untyped"): JavaType => {
    if (node === "untyped") return unknown("member-unsettled");
    return memberTypeOf(sources, node, owner, receiver) ?? (owner === receiver.type && owner.typeVariables.has(node.text) ? unknown("type-variable") : writtenTypeOf(sources, node, owner.file));
  };
  for (const owner of sources.project.classChain(receiver.type)) {
    const field = declaredField(owner, name);
    if (field !== undefined) return fieldType(owner, field);
  }
  const above = sources.ancestors(receiver.type);
  if (above === undefined) return undefined;
  const fields = above.filter((type) => type.kind === "interface").flatMap((owner) => {
    const node = declaredField(owner, name);
    return node === undefined ? [] : [{ owner, node }];
  });
  return fields.length === 1 ? fieldType(fields[0]!.owner, fields[0]!.node) : undefined;
}

/** The written type of a record's component of the name. */
function componentOf(type: TypeDecl, name: string): Node | undefined {
  const components = type.node.childForFieldName("parameters")?.namedChildren ?? [];
  return components.find((component) => component?.childForFieldName("name")?.text === name)?.childForFieldName("type") ?? undefined;
}

/** The declarators of the fields of the name in a type's body. */
function declaratorsOf(type: TypeDecl, name: string): Node[] {
  const body = type.node.childForFieldName("body");
  return body === null ? [] : fieldsOf(body).filter((field) => field.childForFieldName("name")?.text === name);
}

/** The written type of the field or record component a type declares under the name; `untyped` for a declaration that states none. */
function declaredField(type: TypeDecl, name: string): Node | "untyped" | undefined {
  const component = componentOf(type, name);
  if (component !== undefined) return component;
  if ((type.node.childForFieldName("parameters")?.namedChildren ?? []).some((candidate) => candidate?.childForFieldName("name")?.text === name)) return "untyped";
  const [field] = declaratorsOf(type, name);
  return field === undefined ? undefined : writtenFieldType(field);
}

function writtenFieldType(field: Node): Node | "untyped" {
  const written = field.parent?.childForFieldName("type");
  return written === null || written === undefined || field.childForFieldName("dimensions") !== null ? "untyped" : written;
}

function withoutExact(type: JavaExpressionType): JavaType {
  if (type.kind === "type-name") return unknown("declaration-untyped");
  if (type.kind !== "repository" && type.kind !== "library") return type;
  const { exact, ...declared } = type;
  return declared;
}

type LambdaTarget =
  | { kind: "written"; type: LibraryJavaType }
  | { kind: "signature"; type: LibraryJavaType; environment: Environment; text: Extract<TypeText, { kind: "class" }> }
  | "inference-needed" | "signatures-absent" | "incompatible";

function lambdaTargetFromText(text: string, environment: Environment, sources: ExpressionTypingSources, file: JavaFile): LambdaTarget {
  const parsed = parseTypeText(text);
  if (parsed.kind === "variable") return "inference-needed";
  if (parsed.kind !== "class") return "incompatible";
  return { kind: "signature", type: libraryOf(sources, parsed.name, file), environment, text: parsed };
}

function lambdaTargetFromWritten(node: Node, file: JavaFile, sources: ExpressionTypingSources): LambdaTarget {
  if (typeVariableAround(node, treeOf(node).text) !== undefined) return "inference-needed";
  const type = writtenTypeOf(sources, node, file);
  if (type.kind === "unknown") return "inference-needed";
  if (type.kind !== "library") return type.kind === "repository" ? "inference-needed" : "incompatible";
  const declaration = signaturesOf(sources, file)?.typeOf(type.fqn);
  if (declaration === undefined) return "signatures-absent";
  const written = node.type === "generic_type" ? node.namedChildren.find((child) => child?.type === "type_arguments")?.namedChildren : undefined;
  if (written === undefined || written.length !== declaration.typeParameters.length) return { kind: "written", type };
  const args = written.map((arg, index) => {
    if (arg === null) return undefined;
    if (arg.type !== "wildcard") return writtenTypeOf(sources, arg, file);
    const bound = arg.namedChildren.find((child) => child !== null && (TYPE_NAMES.has(child.type) || child.type === "array_type"));
    if (bound === undefined || (!/^\?\s*super\b/.test(arg.text) && (declaration.typeParameters[index] !== typeParameterName(declaration.typeParameters[index]!) || !/^\?\s*extends\b/.test(arg.text)))) return undefined;
    return writtenTypeOf(sources, bound, file);
  });
  return { kind: "written", type: { ...type, args } };
}

function lambdaParameterTarget(target: LambdaTarget, index: number, count: number, file: JavaFile, sources: ExpressionTypingSources): JavaType | "incompatible" {
  if (typeof target === "string") return target === "incompatible" ? target : unknown(target);
  const signatures = signaturesOf(sources, file);
  const declaration = signatures?.typeOf(target.type.fqn);
  if (signatures === undefined || declaration === undefined) return unknown("signatures-absent");
  if (declaration.kind !== "interface") return "incompatible";
  const member = functionalMember(target.type.fqn, signatures);
  if (member === "not-functional") return "incompatible";
  if (member === "signatures-absent") return unknown("signatures-absent");
  if (member === undefined) return unknown("inference-needed");
  if (member.parameters.length !== count) return "incompatible";
  let args = target.type.args;
  if (target.kind === "signature") {
    args = target.text.args.length === declaration.typeParameters.length ? target.text.args.map((arg, position) => {
      if (arg.kind !== "wildcard") return receiverFromText(arg, target.environment, sources, file);
      if (arg.bound === undefined || (arg.bound.variance === "extends" && declaration.typeParameters[position] !== typeParameterName(declaration.typeParameters[position]!))) return undefined;
      return receiverFromText(arg.bound.type, target.environment, sources, file);
    }) : undefined;
  }
  const environment = environmentOf(target.type.fqn, args, signatures);
  const result = fieldTypeFromText(member.parameters[index]!, environment, sources, file);
  return result !== undefined && settledArguments(result) ? result : unknown("inference-needed");
}

function settledArguments(type: JavaType): boolean {
  if (type.kind === "unknown") return false;
  if (type.kind === "array") return settledArguments(type.element);
  return (type.kind !== "library" && type.kind !== "repository") || type.args === undefined || type.args.every((arg) => arg !== undefined && settledArguments(arg));
}

function lambdaParameterType(sources: ExpressionTypingSources, parameter: Node, file: JavaFile): JavaType {
  const holder = parameter.parent;
  const lambda = holder?.type === "lambda_expression" ? holder : holder?.parent;
  if (lambda?.type !== "lambda_expression") return unknown("inference-needed");
  const parameters = lambda.childForFieldName("parameters");
  if (parameters === null) return unknown("inference-needed");
  const all = parameters.type === "identifier" ? [parameters] : parameters.namedChildren.filter((child): child is Node => child !== null && !COMMENT_NODES.has(child.type));
  const index = all.findIndex((child) => child.id === parameter.id);
  if (index < 0) return unknown("inference-needed");
  let context = lambda;
  while (context.parent?.type === "parenthesized_expression") context = context.parent;
  const parent = context.parent;
  let targets: LambdaTarget[];
  if (parent?.type === "variable_declarator" && parent.childForFieldName("value")?.id === context.id) {
    const type = statedType(parent);
    targets = type === undefined || type.text === "var" ? ["inference-needed"] : [lambdaTargetFromWritten(type, file, sources)];
  } else if (parent?.type === "cast_expression" && parent.childForFieldName("value")?.id === context.id) {
    const types = parent.childrenForFieldName("type");
    targets = types.length === 1 ? [lambdaTargetFromWritten(types[0]!, file, sources)] : ["inference-needed"];
  } else if (parent?.type === "argument_list" && parent.parent?.type === "method_invocation") {
    const invocation = parent.parent;
    const args = argumentsOf(invocation);
    const position = args.findIndex((arg) => arg.id === context.id);
    const object = invocation.childForFieldName("object");
    const name = invocation.childForFieldName("name")?.text;
    if (position < 0 || name === undefined) return unknown("inference-needed");
    const receiver = object === null ? thisType(invocation, file, sources.project) : undefined;
    const typed = object === null ? (receiver === undefined ? unknown("name-unbound") : { kind: "repository" as const, type: receiver }) : receiverTypeOf(sources, object, file);
    const value = typed.kind === "type-name" ? typed.names : typed;
    if (value.kind === "library") {
      const candidates = libraryCandidates(value, typed.kind === "type-name", name, args, file, sources);
      if (candidates === undefined) return unknown("signatures-absent");
      targets = candidates.map(({ member, environment }) => {
        const parameterIndex = member.varargs ? Math.min(position, member.parameters.length - 1) : position;
        let text = member.parameters[parameterIndex];
        if (text === undefined) return "incompatible";
        if (member.varargs && parameterIndex === member.parameters.length - 1 && text.endsWith("[]")) text = text.slice(0, -2);
        return lambdaTargetFromText(text, environment, sources, file);
      });
    } else if (value.kind === "repository") {
      const ancestors = sources.ancestors(value.type);
      if (ancestors === undefined) return unknown("inference-needed");
      targets = ancestors.flatMap((owner) => owner.methods.filter((method) => method.name === name).flatMap((method) => {
        const params = method.node.childForFieldName("parameters")?.namedChildren.filter((child): child is Node => child !== null && !COMMENT_NODES.has(child.type)) ?? [];
        const varargs = params.at(-1)?.type === "spread_parameter";
        if (params.length !== args.length && !(varargs && args.length >= params.length - 1)) return [];
        const param = params[varargs ? Math.min(position, params.length - 1) : position];
        const type = param?.childForFieldName("type") ?? param?.namedChildren.find((child) => child !== null && TYPE_NAMES.has(child.type));
        return [type == null ? "inference-needed" : lambdaTargetFromWritten(type, owner.file, sources)];
      }));
    } else return unknown(value.kind === "unknown" && value.cause === "signatures-absent" ? "signatures-absent" : "inference-needed");
  } else return unknown("inference-needed");
  const types = targets.map((target) => lambdaParameterTarget(target, index, all.length, file, sources)).filter((type): type is JavaType => type !== "incompatible");
  if (types.some((type) => type.kind === "unknown")) return types.every((type) => type.kind === "unknown" && type.cause === "signatures-absent") ? unknown("signatures-absent") : unknown("inference-needed");
  const first = types[0];
  return first !== undefined && types.every((type) => identical(first, type)) ? types.find(isAtMost) ?? first : unknown("inference-needed");
}

/**
 * A variable's type, read once per typing. One whose initializer reads it is `recursive`, the answer the inner read gets
 * too, so no expression around the two depends on which of them a reader asked first.
 */
function variableTypeOf(sources: ExpressionTypingSources, declaration: Node, file: JavaFile): JavaType {
  const { variables } = fileReadingOf(sources, file);
  const known = variables.get(declaration.id);
  if (known === undefined) {
    variables.set(declaration.id, "reading");
    const type = readVariableType(sources, declaration, file);
    if (variables.get(declaration.id) === "reading") variables.set(declaration.id, type);
  } else if (known === "reading") variables.set(declaration.id, unknown("recursive"));
  return variables.get(declaration.id) as JavaType;
}

function readVariableType(sources: ExpressionTypingSources, declaration: Node, file: JavaFile): JavaType {
  if (declaration.type === "identifier") return lambdaParameterType(sources, declaration, file);
  if (declaration.type === "catch_formal_parameter") {
    const types = declaration.namedChildren.find((child) => child?.type === "catch_type")?.namedChildren ?? [];
    return types.length === 1 ? inScope(writtenTypeOf(sources, types[0]!, file)) : unknown("union-type");
  }
  if (declaration.type === "spread_parameter") {
    const type = declaration.namedChildren.find((child) => child !== null && TYPE_NAMES.has(child.type));
    return type === undefined ? unknown("declaration-untyped") : { kind: "array", element: inScope(writtenTypeOf(sources, type, file)) };
  }
  const type = statedType(declaration);
  if (type === undefined) return unknown("declaration-untyped");
  if (type.text === "var") {
    const value = declaration.childForFieldName("value");
    if (value === null) return unknown("declaration-untyped");
    const typed = typeOfOf(sources, value, file);
    if (declaration.type === "enhanced_for_statement") {
      if (typed.kind === "array") return typed.element;
      const iterable = typed.kind === "library" ? libraryTypes(typed, file, sources)?.find(({ fqn }) => fqn === "java.lang.Iterable") : undefined;
      const parameter = iterable?.type.typeParameters[0];
      return parameter === undefined ? unknown("declaration-untyped") : iterable!.environment.get(typeParameterName(parameter)) ?? unknown("declaration-untyped");
    }
    return withoutExact(typed);
  }
  let result = inScope(writtenTypeOf(sources, type, file));
  const dimensions = declaration.childForFieldName("dimensions");
  for (let count = dimensionCount(dimensions ?? undefined); count > 0; count--) result = { kind: "array", element: result };
  return result;
}

/** What a typing has read of one file, by node. */
interface FileReading {
  types: Map<number, JavaExpressionType>;
  /** The expressions whose operands are read, or being read. */
  opened: Set<number>;
  /** The types the type nodes state. */
  written: Map<number, JavaType>;
  /** The types of the variables; `reading` while an initializer is typed. */
  variables: Map<number, JavaType | "reading">;
  /** The local variables the names denote. */
  declarations: Map<number, VariableInScope>;
}

/** What a typing has read, for the life of its sources: a derivation that records its reads holds its own (ADR-0116). */
interface TypingReading {
  members: InheritedMembers;
  files: Map<JavaFile, FileReading>;
}

const readings = new WeakMap<ExpressionTypingSources, TypingReading>();

function readingOf(sources: ExpressionTypingSources): TypingReading {
  let reading = readings.get(sources);
  if (reading === undefined) readings.set(sources, (reading = { members: inheritedMembers(sources.project), files: new Map() }));
  return reading;
}

function fileReadingOf(sources: ExpressionTypingSources, file: JavaFile): FileReading {
  const { files } = readingOf(sources);
  let reading = files.get(file);
  if (reading === undefined) files.set(file, (reading = { types: new Map(), opened: new Set(), written: new Map(), variables: new Map(), declarations: new Map() }));
  return reading;
}

/**
 * An expression's type, read once per typing. What it is read from is read before it, innermost first, so no depth of
 * operands, receivers, arguments or variables is a depth of calls. One asked again while its operands are read, which
 * only a variable its own initializer reads does, is read at once, and `variableTypeOf` ends the cycle.
 */
function typeOfOf(sources: ExpressionTypingSources, expression: Node, file: JavaFile): JavaExpressionType {
  const { types, opened } = fileReadingOf(sources, file);
  const pending = [expression];
  for (let next = pending.at(-1); next !== undefined && !types.has(expression.id); next = pending.at(-1)) {
    if (!opened.has(next.id)) {
      opened.add(next.id);
      pending.push(...operandsOf(sources, next, file).filter(({ id }) => !opened.has(id)));
    } else {
      pending.pop();
      types.set(next.id, readType(sources, next, file));
    }
  }
  return types.get(expression.id)!;
}

/** The expressions a type is read from: the operands of the form, a call's receiver and arguments, and the initializer of a `var`. */
function operandsOf(sources: ExpressionTypingSources, expression: Node, file: JavaFile): Node[] {
  if (expression.type === "identifier") {
    const found = declarationOf(sources, expression, file);
    const value = found === undefined || !("declaration" in found) || statedType(found.declaration)?.text !== "var" ? null : found.declaration.childForFieldName("value");
    return value === null ? [] : [value];
  }
  if (expression.type === "parenthesized_expression" || expression.type === "update_expression") return expression.namedChildren.slice(0, 1).filter((child) => child !== null);
  const operands = (OPERAND_FIELDS.get(expression.type) ?? []).flatMap((field) => expression.childForFieldName(field) ?? []);
  return expression.type === "method_invocation" ? [...operands, ...argumentsOf(expression)] : operands;
}

function readType(sources: ExpressionTypingSources, expression: Node, file: JavaFile): JavaExpressionType {
  switch (expression.type) {
    case "parenthesized_expression": {
      const inner = expression.namedChildren[0];
      return inner == null ? unknown("form-not-read") : typeOfOf(sources, inner, file);
    }
    case "null_literal":
      return { kind: "null" };
    case "cast_expression": {
      const types = expression.childrenForFieldName("type");
      return types.length === 1 ? inScope(writtenTypeOf(sources, types[0]!, file)) : unknown("union-type");
    }
    case "object_creation_expression": {
      const type = expression.childForFieldName("type");
      if (type === null || expression.namedChildren.some((child) => child?.type === "class_body") || expression.childForFieldName("object") !== null) return unknown("form-not-read");
      const made = inScope(writtenTypeOf(sources, type, file));
      return made.kind === "repository" || made.kind === "library" ? { ...made, exact: true } : made;
    }
    case "identifier":
      return variableOrTypeName(sources, expression, file);
    case "this": {
      const type = thisType(expression, file, sources.project);
      return type === undefined ? unknown("name-unbound") : { kind: "repository", type };
    }
    case "field_access": {
      const object = expression.childForFieldName("object");
      const name = expression.childForFieldName("field")?.text;
      if (object === null || name === undefined) return unknown("member-unsettled");
      const receiver = receiverTypeOf(sources, object, file);
      if (receiver.kind === "repository") return fieldOn(sources, receiver, name) ?? unknown("member-unsettled");
      if (object.type === "this" && sources.shown === true) {
        const body = enclosingBody(expression);
        const field = body === undefined ? undefined : fieldOfBody(sources, body, name, file);
        return field === undefined || field === "unsettled" ? unknown("member-unsettled") : field;
      }
      if (receiver.kind === "array" && name === "length") return { kind: "primitive", name: "int" };
      if (receiver.kind === "type-name" && receiver.names.kind === "repository") {
        const type = receiver.names.type;
        if (type.node.type === "enum_declaration" && (type.node.childForFieldName("body")?.namedChildren ?? []).some((child) => child?.type === "enum_constant" && child.childForFieldName("name")?.text === name)) return { kind: "repository", type };
        if (name === "this") return { kind: "repository", type };
        const field = fieldOn(sources, receiver.names, name);
        const member = field === undefined && sources.above(type).every((owner) => declaredField(owner, name) === undefined) ? memberTypeNamed(type, name, sources) : undefined;
        return field ?? (member === undefined ? unknown("member-unsettled") : { kind: "type-name", names: { kind: "repository", type: member } });
      }
      if (receiver.kind === "type-name" && receiver.names.kind === "library") {
        const signatures = signaturesOf(sources, file);
        const fields = signatures?.typeOf(receiver.names.fqn)?.fields?.filter((candidate) => candidate.name === name) ?? [];
        if (fields.length > 1) return unknown("member-unsettled");
        const field = fields[0];
        if (field?.static === true && signatures !== undefined) {
          const parsed = parseTypeText(field.type);
          return fieldTypeFromText(field.type, environmentOf(receiver.names.fqn, receiver.names.args, signatures), sources, file) ?? unknown(parsed.kind === "variable" ? "inference-needed" : "member-unsettled");
        }
      }
      const type = writtenTypeOf(sources, expression, file);
      if (type.kind === "repository") return { kind: "type-name", names: type };
      if (type.kind === "library") {
        const pieces = type.fqn.split(".");
        const name = pieces.pop();
        const knownType = [...file.singleImports.values()].includes(type.fqn) || signaturesOf(sources, file)?.typeOf(type.fqn) !== undefined || (name !== undefined && PLATFORM_TYPE_NAMES.get(pieces.join("."))?.has(name) === true);
        if (knownType) return { kind: "type-name", names: type };
      }
      return receiver.kind === "unknown" ? receiver : unknown("signatures-absent");
    }
    case "ternary_expression": {
      const left = expression.childForFieldName("consequence");
      const right = expression.childForFieldName("alternative");
      if (left === null || right === null) return unknown("union-type");
      const a = valueType(typeOfOf(sources, left, file));
      const b = valueType(typeOfOf(sources, right, file));
      if (identical(a, b)) return withoutExact(isAtMost(a) ? b : a);
      const [first, second] = [unboxedOf(a), unboxedOf(b)];
      if (first !== undefined && second !== undefined) return conditionalOfPrimitives(sources, [{ node: left, type: a, primitive: first }, { node: right, type: b, primitive: second }], file);
      if (a.kind === "null" && isReference(b)) return withoutExact(b);
      if (b.kind === "null" && isReference(a)) return withoutExact(a);
      if (createExpressionTyping(sources).isSubtype(a, b, file) === "yes") return withoutExact(b);
      if (createExpressionTyping(sources).isSubtype(b, a, file) === "yes") return withoutExact(a);
      return unknown("union-type");
    }
    case "array_access": {
      const array = expression.childForFieldName("array");
      const type = array === null ? undefined : typeOfOf(sources, array, file);
      return type?.kind === "array" ? type.element : unknown("form-not-read");
    }
    case "array_creation_expression": {
      const type = expression.childForFieldName("type");
      if (type === null) return unknown("type-unresolved");
      let result = writtenTypeOf(sources, type, file);
      const dimensions = expression.namedChildren.reduce((count, child) => count + (child?.type === "dimensions_expr" ? 1 : child?.type === "dimensions" ? dimensionCount(child) : 0), 0);
      for (let count = dimensions; count > 0; count--) result = { kind: "array", element: result };
      return result;
    }
    case "string_literal": return libraryOf(sources, "java.lang.String", file);
    case "class_literal": return libraryOf(sources, "java.lang.Class", file);
    case "character_literal": return { kind: "primitive", name: "char" };
    case "true": case "false": case "instanceof_expression": return { kind: "primitive", name: "boolean" };
    case "assignment_expression": case "update_expression": {
      const operand = expression.childForFieldName("left") ?? expression.namedChildren[0];
      return operand == null ? unknown("form-not-read") : typeOfOf(sources, operand, file);
    }
    case "binary_expression": {
      const operator = expression.childForFieldName("operator")?.text ?? "";
      if (BOOLEAN_OPERATORS.has(operator)) return { kind: "primitive", name: "boolean" };
      const left = expression.childForFieldName("left"); const right = expression.childForFieldName("right");
      if (left === null || right === null) return unknown("form-not-read");
      const a = valueType(typeOfOf(sources, left, file)); const b = valueType(typeOfOf(sources, right, file));
      if (operator === "+" && [a, b].some((type) => type.kind === "library" && type.fqn === "java.lang.String")) return libraryOf(sources, "java.lang.String", file);
      if (!ARITHMETIC_OPERATORS.has(operator)) return unknown("form-not-read");
      return promoted(a, b, operator.includes("<") || operator.includes(">")) ?? unknown("form-not-read");
    }
    case "unary_expression": {
      const operator = expression.childForFieldName("operator")?.text;
      if (operator === "!") return { kind: "primitive", name: "boolean" };
      const operand = expression.childForFieldName("operand");
      const typed = operand === null ? undefined : typeOfOf(sources, operand, file);
      return typed === undefined ? unknown("form-not-read") : promoted(valueType(typed), { kind: "primitive", name: "int" }) ?? unknown("form-not-read");
    }
    case "lambda_expression": case "method_reference": return unknown("inference-needed");
    case "method_invocation":
      return chainOf(sources, expression, file);
    default:
      if (INTEGER_LITERALS.has(expression.type)) return { kind: "primitive", name: /[lL]$/.test(expression.text) ? "long" : "int" };
      if (FLOATING_LITERALS.has(expression.type)) return { kind: "primitive", name: /[fF]$/.test(expression.text) ? "float" : "double" };
      return unknown("form-not-read");
  }
}

/** An arm of a conditional whose type is a primitive or its wrapper. */
interface PrimitiveArm {
  node: Node;
  type: JavaType;
  primitive: JavaPrimitive;
}

/**
 * The type of a conditional whose arms are two different types, each a primitive or a wrapper (JLS 15.25.1, 15.25.2).
 * Unknown where the rule rests on what is not read: whether an int is a constant, and, for a wrapper a call returns or a
 * conditional has, whether a type variable of the method called makes the conditional a reference one, as one a wrapper
 * bounds does.
 */
function conditionalOfPrimitives(sources: ExpressionTypingSources, arms: readonly [PrimitiveArm, PrimitiveArm], file: JavaFile): JavaType {
  if (arms.some(({ node, type }) => type.kind === "library" && (type.bound === true || ["method_invocation", "ternary_expression"].includes(unwrapped(node).type)))) return unknown("union-type");
  const [first, second] = arms;
  if (first.primitive === second.primitive) return { kind: "primitive", name: first.primitive };
  const names = [first.primitive, second.primitive];
  if (names.includes("byte") && names.includes("short")) return { kind: "primitive", name: "short" };
  for (const [narrow, other] of [[first, second], [second, first]] as const) {
    const range = NARROW_RANGES[narrow.primitive];
    if (range === undefined || other.type.kind !== "primitive" || other.primitive !== "int") continue;
    const constant = constantOf(sources, other.node, file);
    if (constant === "unread") return unknown("union-type");
    if (constant !== "none" && range[0] <= constant && constant <= range[1]) return { kind: "primitive", name: narrow.primitive };
  }
  return promoted({ kind: "primitive", name: first.primitive }, { kind: "primitive", name: second.primitive }) ?? unknown("union-type");
}

function unwrapped(expression: Node): Node {
  let inner = expression;
  while (inner.type === "parenthesized_expression" && inner.namedChildren[0] != null) inner = inner.namedChildren[0];
  return inner;
}

/** The value of an int constant expression (JLS 15.29); `none` for one that is no constant, `unread` where a constant name or an operator leaves the value open. */
function constantOf(sources: ExpressionTypingSources, written: Node, file: JavaFile): bigint | "none" | "unread" {
  const signs: string[] = [];
  let expression = unwrapped(written);
  for (let operand = expression.childForFieldName("operand"); expression.type === "unary_expression" && operand !== null; operand = expression.childForFieldName("operand")) {
    signs.push(expression.childForFieldName("operator")?.text ?? "");
    expression = unwrapped(operand);
  }
  const literal = INTEGER_LITERALS.has(expression.type) ? integerLiteralValue(expression.text) : undefined;
  if (literal?.type === "int") return signs.reduceRight((value, sign) => (sign === "-" ? -value : sign === "~" ? ~value : value), literal.value);
  const pending = [expression];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (isNoConstant(sources, next, file)) return "none";
    if (next.type !== "field_access") for (const child of next.namedChildren) if (child !== null) pending.push(child);
  }
  return "unread";
}

/** Whether a form is no constant expression whatever its operands are: a call, an array element, an assignment, a field read on a value, or a variable that is no constant. */
function isNoConstant(sources: ExpressionTypingSources, expression: Node, file: JavaFile): boolean {
  if (expression.type === "identifier") return !mayBeConstant(sources, expression, file);
  if (expression.type !== "field_access") return NEVER_CONSTANT.has(expression.type);
  const object = expression.childForFieldName("object");
  const receiver = object === null ? "unknown" : typeOfOf(sources, object, file).kind;
  return receiver !== "type-name" && receiver !== "unknown";
}

/** Whether a simple name may denote a constant variable: a final one with an initializer (JLS 4.12.4). */
function mayBeConstant(sources: ExpressionTypingSources, name: Node, file: JavaFile): boolean {
  const isConstant = (declaration: Node): boolean => {
    const holder = declaration.parent;
    return declaration.type === "variable_declarator" && declaration.childForFieldName("value") !== null && holder !== null && (holder.type === "constant_declaration" || modifierWords(holder).includes("final"));
  };
  const local = declarationOf(sources, name, file);
  if (local !== undefined) return !("declaration" in local) || isConstant(local.declaration);
  const fields: Node[] = [];
  for (let type = thisType(name, file, sources.project); type !== undefined; type = type.outer) fields.push(...sources.above(type).flatMap((owner) => declaratorsOf(owner, name.text)));
  return fields.length === 0 || fields.some(isConstant);
}

function valueType(type: JavaExpressionType): JavaType {
  return type.kind === "type-name" ? unknown("form-not-read") : type;
}

function promoted(a: JavaType, b: JavaType, shift = false): JavaType | undefined {
  if (a.kind !== "primitive" || b.kind !== "primitive" || a.name === "boolean" || b.name === "boolean") return undefined;
  const names = shift ? [a.name] : [a.name, b.name];
  const name = (["double", "float", "long"] as const).find((type) => names.includes(type)) ?? "int";
  return { kind: "primitive", name };
}

function isReference(type: JavaType): boolean {
  return type.kind === "repository" || type.kind === "library" || type.kind === "array";
}

function identical(first: JavaType, second: JavaType): boolean {
  if (first.kind === "primitive" && second.kind === "primitive") return first.name === second.name;
  if (first.kind === "repository" && second.kind === "repository") return first.type === second.type && identicalArguments(first.args, second.args);
  if (first.kind === "library" && second.kind === "library") return first.fqn === second.fqn && identicalArguments(first.args, second.args);
  if (first.kind === "array" && second.kind === "array") return identical(first.element, second.element);
  return first.kind === "null" && second.kind === "null";
}

function identicalArguments(first: readonly TypeArgument[] | undefined, second: readonly TypeArgument[] | undefined): boolean {
  if (first === undefined || second === undefined) return first === second;
  return first.length === second.length && first.every((argument, index) => {
    const other = second[index];
    return argument !== undefined && other !== undefined && identical(argument, other);
  });
}

/** The types of the declared closure of a library type; `undefined` when one of them is not held. */
export function libraryClosure(fqn: string, signatures: LibrarySignatures | undefined): ReadonlySet<string> | undefined {
  if (signatures === undefined) return undefined;
  const closure = new Set<string>();
  const pending = [fqn];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    if (closure.has(current)) continue;
    closure.add(current);
    const type = signatures.typeOf(current);
    if (type === undefined) return undefined;
    for (const supertype of type.supertypes) {
      const head = classHead(supertype);
      if (head === undefined) return undefined;
      pending.push(head);
    }
  }
  return closure;
}

export function createExpressionTyping(sources: ExpressionTypingSources): ExpressionTyping {
  const typeOf = (expression: Node, file: JavaFile): JavaExpressionType => typeOfOf(sources, expression, file);
  const writtenType = (type: Node, file: JavaFile): JavaType => writtenTypeOf(sources, type, file);
  const variableType = (declaration: Node, file: JavaFile): JavaType => variableTypeOf(sources, declaration, file);
  const isSubtype = (type: JavaType, of: JavaType, file: JavaFile): Subtyping => {
    if (type.kind === "unknown" || of.kind === "unknown") return "undecided";
    if (identical(type, of)) return "yes";
    if ((type.kind === "repository" || type.kind === "library") && (of.kind === "repository" || of.kind === "library") && of.args !== undefined) return "undecided";
    if (type.kind === "null") return of.kind === "primitive" ? "no" : "yes";
    if (of.kind === "library" && of.fqn === OBJECT && isReference(type)) return "yes";
    if (type.kind === "repository" && of.kind === "repository") {
      if (sources.above(type.type).includes(of.type)) return "yes";
      return sources.ancestors(type.type) === undefined ? "undecided" : "no";
    }
    if (type.kind === "repository" && of.kind === "library") {
      let undecided = false;
      for (const owner of sources.above(type.type)) {
        for (const clause of supertypeClauses(owner)) {
          const scope = enclosingType(clause.node, owner.file, sources.project);
          const found = resolve(clause.node, owner.file, sources.project, scope, clause.node, true);
          if (found === undefined || found.kind === "repository") continue;
          if (found.fqn === of.fqn) return "yes";
          const closure = libraryClosure(found.fqn, signaturesOf(sources, owner.file));
          if (closure === undefined) undecided = true;
          else if (closure.has(of.fqn)) return "yes";
        }
      }
      if (undecided) return "undecided";
      if (sources.ancestors(type.type) !== undefined && type.type.kind !== "other" && !RECORD_KINDS.has(type.type.node.type)) return "no";
      return "undecided";
    }
    if (type.kind === "library" && of.kind === "repository") {
      if (type.basis === "named") return "undecided";
      const closure = libraryClosure(type.fqn, signaturesOf(sources, file));
      return closure === undefined ? "undecided" : "no";
    }
    if (type.kind === "library" && of.kind === "library") {
      if (type.basis === "named") return "undecided";
      const closure = libraryClosure(type.fqn, signaturesOf(sources, file));
      if (closure === undefined) return "undecided";
      return closure.has(of.fqn) ? "yes" : "no";
    }
    if (type.kind === "array" && of.kind === "array") {
      if (type.element.kind === "primitive" || of.element.kind === "primitive") return identical(type.element, of.element) ? "yes" : "no";
      return isSubtype(type.element, of.element, file);
    }
    if (type.kind === "array") {
      if (of.kind === "library" && (of.fqn === "java.lang.Cloneable" || of.fqn === "java.io.Serializable")) return "yes";
      return "no";
    }
    if (type.kind === "primitive" || of.kind === "primitive") return "no";
    return "undecided";
  };
  return { typeOf, receiverTypeOf: (object, file) => receiverTypeOf(sources, object, file), writtenType, variableType, isSubtype, members: readingOf(sources).members };
}
