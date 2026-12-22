import type { InheritedMembers } from "./java-inherited-members.ts";
import type { Node } from "web-tree-sitter";
import type { LibraryBasis } from "../../ports/library-signatures.port.ts";
import type { JavaFile, TypeDecl } from "./java-symbols.ts";

/** Why an expression has no proven type. Closed: a new cause is added here and nowhere else. */
export const JAVA_TYPE_CAUSES = [
  "form-not-read",
  "name-unbound",
  "declaration-untyped",
  "type-unresolved",
  "type-variable",
  "member-unsettled",
  "signatures-absent",
  "inference-needed",
  "union-type",
  "recursive",
] as const;
export type JavaTypeCause = (typeof JAVA_TYPE_CAUSES)[number];

export const JAVA_PRIMITIVES = ["boolean", "byte", "char", "short", "int", "long", "float", "double"] as const;
export type JavaPrimitive = (typeof JAVA_PRIMITIVES)[number];

/** The wrapper class of each primitive type (JLS 5.1.7). */
export const JAVA_BOXES: Readonly<Record<JavaPrimitive, string>> = { boolean: "java.lang.Boolean", byte: "java.lang.Byte", short: "java.lang.Short", char: "java.lang.Character", int: "java.lang.Integer", long: "java.lang.Long", float: "java.lang.Float", double: "java.lang.Double" };

/** A type argument: settled, or `undefined` where the sources or the signatures do not settle it. */
export type TypeArgument = JavaType | undefined;

/**
 * `bound`: a type variable's one bound stands for it. `atMost`: the static type is this one or one below it the reading
 * does not settle, as for a type variable that is not in scope where the value is read. `exact`: the value is an instance
 * of exactly this class.
 */
export interface RepositoryJavaType {
  kind: "repository";
  type: TypeDecl;
  args?: readonly TypeArgument[];
  bound?: true;
  atMost?: true;
  exact?: true;
}

/** `basis`: `declared-jdk` when the declared signatures hold the type, `named` when only its qualified name is proven. `bound`, `atMost` and `exact` as for a repository type. */
export interface LibraryJavaType {
  kind: "library";
  fqn: string;
  basis: LibraryBasis["basis"] | "named";
  args?: readonly TypeArgument[];
  bound?: true;
  atMost?: true;
  exact?: true;
}

export type JavaType =
  | RepositoryJavaType
  | LibraryJavaType
  | { kind: "primitive"; name: JavaPrimitive }
  | { kind: "array"; element: JavaType }
  | { kind: "null" }
  | { kind: "unknown"; cause: JavaTypeCause };

/** What an expression is: a value of a type, or the name of a type (the qualifier of a static member). */
export type JavaExpressionType = JavaType | { kind: "type-name"; names: RepositoryJavaType | LibraryJavaType };

export type Subtyping = "yes" | "no" | "undecided";

export interface ExpressionTyping {
  typeOf(expression: Node, file: JavaFile): JavaExpressionType;
  /**
   * The type whose members a call, a field access or a method reference on the value names; unknown where the static type
   * may be below the one read, since a type there may declare the member again, overload it or inherit another (JLS 8.3, 15.12.2).
   */
  receiverTypeOf(object: Node, file: JavaFile): JavaExpressionType;
  /** The type a written type node states (`type_identifier`, `scoped_type_identifier`, `generic_type`, `array_type`, a primitive keyword). */
  writtenType(type: Node, file: JavaFile): JavaType;
  /** The type of the variable a declaration node of `variableInScope` declares. */
  variableType(declaration: Node, file: JavaFile): JavaType;
  isSubtype(type: JavaType, of: JavaType, file: JavaFile): Subtyping;
  /** The members the types of the project inherit, read once for the typing's life. */
  members: InheritedMembers;
}

