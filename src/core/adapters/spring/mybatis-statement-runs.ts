import type { Node } from "web-tree-sitter";
import { ancestorsOf, belowOf } from "./java-advice.ts";
import { resolve, supertypesOf } from "./java-declared-types.ts";
import { JAVA_BOXES, type JavaPrimitive } from "./java-expression-types.types.ts";
import type { Hierarchy } from "./java-hierarchy-types.ts";
import { descendants, memberNodes, typeNameOf } from "./java-members.ts";
import { annotationsOf, modifierWords, platformTypeName, type JavaFile, type JavaProject, type MethodDecl, type TypeDecl } from "./java-symbols.ts";
import { annotationTypeOf, mapperDeclarations, statementsOf, type MapperStatements } from "./mybatis-mappers.ts";

const HANDLER_PACKAGE = "org.apache.ibatis.type.";
const MAPPED_TYPES = "org.apache.ibatis.type.MappedTypes";
const NO_ARGS_CONSTRUCTOR = "lombok.NoArgsConstructor";
/** Platform classes MyBatis binds as one column value through a handler of its own. */
const VALUES: ReadonlySet<string> = new Set([
  "java.lang.String", ...Object.values(JAVA_BOXES), "java.math.BigDecimal", "java.math.BigInteger", "java.util.UUID", "java.util.Date", "java.sql.Date", "java.sql.Time", "java.sql.Timestamp",
  ...["Instant", "LocalDate", "LocalDateTime", "LocalTime", "OffsetDateTime", "OffsetTime", "ZonedDateTime", "Year", "YearMonth"].map((name) => `java.time.${name}`),
]);
const CONTAINERS: ReadonlySet<string> = new Set(["java.util.Collection", "java.util.List", "java.util.Optional", "java.util.Set"]);
const COLLECTION_NAME = /(?:Collection|Deque|List|Queue|Set|Stack|Vector)$/;
const PARAMETERS: ReadonlySet<string> = new Set(["formal_parameter", "spread_parameter"]);
const CALLS: ReadonlySet<string> = new Set(["method_invocation", "object_creation_expression"]);

/** A type a handler is registered for: a repository type or a qualified name; `any` when the sources do not settle it apart from the values of a statement. */
type Handled = TypeDecl | string;
const ANY = "any";

/**
 * Whether MyBatis runs a mapper method whole, by one statement of the snapshot, and nothing the repository writes runs
 * with it (ADR-0168): the statement's text states no more than its parameters and results; every value of the method's
 * parameters and result is a platform value, a collection of them, or a repository class MyBatis reads and fills
 * through generated members or fields; and no type handler of the repository takes one of those types. A type the
 * mapper has below it is another implementation.
 */
export function suppliedByStatement(project: JavaProject, hierarchy: Hierarchy, statements: MapperStatements): (method: MethodDecl) => boolean {
  const mappers = mapperDeclarations(project);
  const extended = new Set([...hierarchy.invokedSupertypes.keys(), ...hierarchy.unplaced.flatMap(({ fqns }) => fqns)]);
  let collections: boolean | undefined;
  let handled: readonly Handled[] | undefined;
  return (method) => {
    const { owner } = method;
    if (!mappers.isMapper(owner) || belowOf(owner, hierarchy).size > 0) return false;
    const [statement, ...others] = statementsOf(owner, method.name, project, statements) ?? [];
    if (statement === undefined || others.length > 0 || !statement.plain) return false;
    const values = new Set<Handled>();
    const read = new Set<TypeDecl>();

    const reaches = (written: Node | null | undefined, file: JavaFile, scope: TypeDecl | undefined): boolean => {
      if (written === null || written === undefined) return false;
      if (written.type === "void_type") return true;
      if (written.type === "array_type") return reaches(written.childForFieldName("element"), file, scope);
      const type = typeKeyOf(written, file, scope, project);
      if (type === undefined) return false;
      if (typeof type !== "string") return reachesClass(type);
      if (CONTAINERS.has(type)) {
        const elements = written.namedChildren.find((child) => child.type === "type_arguments")?.namedChildren ?? [];
        return !(collections ??= writesCollection(hierarchy)) && elements.length > 0 && elements.every((element) => reaches(element, file, scope));
      }
      values.add(type);
      return VALUES.has(type) && !extended.has(type);
    };

    /** A value of the type may be of any class below it, and each runs what the types above it declare. */
    const reachesClass = (type: TypeDecl): boolean => {
      if (read.has(type)) return true;
      read.add(type);
      const related = new Set([type, ...belowOf(type, hierarchy)].flatMap((each) => ancestorsOf(each, hierarchy)));
      for (const each of related) values.add(each);
      return [...related].every((each) => declaresNoRunMember(each, hierarchy, project, statement.constructs) && storedTypesOf(each).every((stored) => reaches(stored, each.file, each)));
    };

    const parameters = (method.node.childForFieldName("parameters")?.namedChildren ?? []).filter((parameter) => PARAMETERS.has(parameter.type));
    const written = [method.node.childForFieldName("type"), ...parameters.map((parameter) => parameter.childForFieldName("type"))];
    if (!written.every((type) => reaches(type, owner.file, owner))) return false;
    handled ??= handledTypes(project, hierarchy);
    return !handled.some((type) => type === ANY || values.has(type));
  };
}

/** Whether a class of the repository is a collection that writes a method, which MyBatis would run on a value of a collection type. */
function writesCollection(hierarchy: Hierarchy): boolean {
  const isCollection = (name: string) => COLLECTION_NAME.test(name);
  const declared = [
    ...[...hierarchy.invokedSupertypes].flatMap(([name, types]) => (isCollection(name) ? types : [])),
    ...[...hierarchy.unsettledSupertypes].flatMap(([type, names]) => (names.some(isCollection) ? [type] : [])),
  ];
  return declared.some((type) => ancestorsOf(type, hierarchy).some(({ methods }) => methods.some(({ hasBody }) => hasBody)))
    || hierarchy.unplaced.some(({ node, names, fqns }) => [...names, ...fqns].some(isCollection) && descendants(node).some(({ type }) => type === "method_declaration"));
}

/**
 * Whether MyBatis, reading and filling a value of the class by its property names, runs nothing the class writes: no
 * member of at most one parameter (an accessor, or what a collection asks of its elements), no constructor but one a
 * generated empty one replaces, and no initializer that calls.
 */
function declaresNoRunMember(type: TypeDecl, hierarchy: Hierarchy, project: JavaProject, constructs: boolean): boolean {
  if (type.kind === "other" || type.node.type === "record_declaration" || hierarchy.unsettledSupertypes.has(type) || hierarchy.superclasses.get(type) === "outside") return false;
  if (hierarchy.unplaced.some(({ types }) => types.includes(type))) return false;
  if (type.methods.some((method) => method.hasBody && method.parameterTypes.length <= 1 && !method.modifiers.includes("static"))) return false;
  if (type.constructors.length > 0 && (constructs || !annotationsOf(type.node).some((annotation) => annotationTypeOf(annotation, type, project) === NO_ARGS_CONSTRUCTOR))) return false;
  return memberNodes(type).every((member) => member.type !== "block" && (member.type !== "field_declaration" || isStatic(member) || !descendants(member).some((node) => CALLS.has(node.type))));
}

/** The types of the instance fields of a class. */
function storedTypesOf(type: TypeDecl): (Node | null)[] {
  return memberNodes(type).filter((member) => member.type === "field_declaration" && !isStatic(member)).map((field) => field.childForFieldName("type"));
}

function isStatic(member: Node): boolean {
  return modifierWords(member).includes("static");
}

/** The types the repository's type handlers are registered for: those `@MappedTypes` lists, or else the type argument of the handler type they extend. */
function handledTypes(project: JavaProject, hierarchy: Hierarchy): Handled[] {
  const isHandler = (fqn: string) => fqn.startsWith(HANDLER_PACKAGE);
  if (hierarchy.unplaced.some(({ fqns }) => fqns.some(isHandler))) return [ANY];
  const handlers = new Set([...hierarchy.invokedSupertypes].flatMap(([fqn, holders]) => (isHandler(fqn) ? holders : [])));
  return [...handlers].filter((type) => !type.isAbstract).flatMap((type) => {
    const mapped = annotationsOf(type.node).find((annotation) => annotationTypeOf(annotation, type, project) === MAPPED_TYPES);
    const extended = supertypesOf(type.node).filter((supertype) => { const key = typeKeyOf(supertype, type.file, type.outer, project); return typeof key === "string" && isHandler(key); });
    const written = mapped === undefined
      ? extended.map((supertype) => supertype.namedChildren.find((child) => child.type === "type_arguments")?.namedChildren[0])
      : descendants(mapped).filter((node) => node.type === "class_literal").map((literal) => literal.namedChildren[0]);
    return written.length === 0 ? [ANY] : written.map((node) => {
      const key = node === undefined ? undefined : typeKeyOf(node, type.file, type.outer, project);
      return key === undefined || (typeof key === "string" && key.startsWith("java.") && !VALUES.has(key)) ? ANY : key;
    });
  });
}

/** What a written type names: a repository type, or the qualified name of another, a primitive by its box. */
function typeKeyOf(written: Node, file: JavaFile, scope: TypeDecl | undefined, project: JavaProject): Handled | undefined {
  if (Object.hasOwn(JAVA_BOXES, written.text)) return JAVA_BOXES[written.text as JavaPrimitive];
  const resolved = resolve(written, file, project, scope, written, true);
  return resolved?.kind === "repository" ? resolved.type : resolved?.fqn ?? platformTypeName(typeNameOf(written), { file, type: scope, at: written }, project);
}
