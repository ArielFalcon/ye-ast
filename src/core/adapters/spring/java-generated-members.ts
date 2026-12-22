import type { Node } from "web-tree-sitter";
import { LOMBOK_ANNOTATIONS, LOMBOK_METHODLESS } from "./data-vocabulary.ts";
import { resolve } from "./java-declared-types.ts";
import { stringLiteralValue } from "./java-literals.ts";
import { annotationsOf, externalNames, isTypeDeclaration, type JavaFile, type JavaProject, type TypeDecl } from "./java-symbols.ts";

/**
 * A member the sources do not declare but a record or a Lombok annotation on the class adds (ADR-0067), or one a Spring
 * Data repository interface has its proxy supply (`proxied`, ADR-0070). `accessor`
 * returns the field's declared type; `mutator` returns nothing; `builder` yields the builder of `of`, which has the
 * fields' setters and `build()`; `built` yields `of`.
 */
export type GeneratedMember =
  | { kind: "accessor"; type: Node | undefined; file: JavaFile }
  | { kind: "mutator" }
  | { kind: "builder"; of: TypeDecl }
  | { kind: "built"; of: TypeDecl }
  | { kind: "proxied" };

interface Field {
  name: string;
  type: Node | undefined;
  isStatic: boolean;
  isFinal: boolean;
  hasInitializer: boolean;
  annotations: readonly Node[];
}

const LOMBOK = "lombok.";
const GETTER = "lombok.Getter";
const SETTER = "lombok.Setter";
const GETTER_FAMILY: ReadonlySet<string> = new Set([GETTER, "lombok.Data", "lombok.Value"]);
const SETTER_FAMILY: ReadonlySet<string> = new Set([SETTER, "lombok.Data"]);
const ACCESSOR_TYPES: ReadonlySet<string> = new Set([GETTER, SETTER, "lombok.Data", "lombok.Value"]);
const BUILDER = "lombok.Builder";
const SUPER_BUILDER = "lombok.experimental.SuperBuilder";
const BUILDER_DEFAULT = "lombok.Builder.Default";
const ACCESSORS = "lombok.experimental.Accessors";
const TOLERATE = "lombok.experimental.Tolerate";
const TO_STRING: readonly AddedMethod[] = [{ name: "toString", arity: 0 }];
const EQUALITY: readonly AddedMethod[] = [{ name: "equals", arity: 1 }, { name: "hashCode", arity: 0 }, { name: "canEqual", arity: 1 }];
const CALLABLES: ReadonlySet<string> = new Set(["method_declaration", "constructor_declaration", "compact_constructor_declaration"]);
const ACCESS_LEVEL = "lombok.AccessLevel.";
const ACCESS_LEVELS: ReadonlySet<string> = new Set(["PUBLIC", "MODULE", "PROTECTED", "PACKAGE", "PRIVATE", "NONE"]);
/** Annotations by which Lombok changes the names or the shape of what it generates, which the vocabulary below does not model. */
const UNMODELLED: ReadonlySet<string> = new Set([ACCESSORS, "lombok.Singular", "lombok.experimental.FieldNameConstants"]);

/** A Lombok annotation of the modelled vocabulary on a declaration; `none` when its access level is `AccessLevel.NONE`, which generates nothing. */
interface LombokUse {
  fqn: string;
  none: boolean;
}

/**
 * The member of `name` and `arity` that `type` is generated, or inherits from a superclass of the project that is. None
 * when the class is not annotated for it, a relevant annotation carries an argument the vocabulary does not model or is a
 * name-changing one, or the class declares a method of that name and arity itself: the declaration wins (Lombok skips a
 * member that exists, ignoring case). The caller proves the hierarchy closed.
 */
export function generatedMember(type: TypeDecl, project: JavaProject, name: string, arity: number): GeneratedMember | undefined {
  if (type.methods.some((method) => method.name.toLowerCase() === name.toLowerCase() && method.parameterTypes.length === arity)) return undefined;
  if (type.node.type === "record_declaration") return recordAccessor(type, name, arity);
  if (type.kind !== "class" || type.node.type !== "class_declaration") return undefined;
  if (name === "builder" && arity === 0) return builderFields(type, project) === undefined ? undefined : { kind: "builder", of: type };
  return inheritedAccessor(type, project, name, arity);
}

/** The member of `name` and `arity` that the builder of `of` is generated: a field's setter, and `build()`. */
export function builderMember(of: TypeDecl, project: JavaProject, name: string, arity: number): GeneratedMember | undefined {
  const fields = builderFields(of, project);
  if (fields === undefined) return undefined;
  if (name === "build" && arity === 0) return { kind: "built", of };
  return arity === 1 && fields.some((field) => field.name === name) ? { kind: "builder", of } : undefined;
}

function recordAccessor(type: TypeDecl, name: string, arity: number): GeneratedMember | undefined {
  if (arity !== 0) return undefined;
  const component = (type.node.childForFieldName("parameters")?.namedChildren ?? []).find((node) => node?.type === "formal_parameter" && node.childForFieldName("name")?.text === name);
  return component === undefined ? undefined : { kind: "accessor", type: component.childForFieldName("type") ?? undefined, file: type.file };
}

/** The nearest class of the chain that generates the accessor; none once a class of it may add the method in a form the vocabulary does not model. */
function inheritedAccessor(type: TypeDecl, project: JavaProject, name: string, arity: number): GeneratedMember | undefined {
  for (const owner of project.classChain(type)) {
    const made = accessorOf(owner, project, name, arity);
    if (made !== undefined) return made;
    if (mayAddMethod(addedMethods(owner.node, owner.file, false), name, arity)) return undefined;
  }
  return undefined;
}

/** A method an annotation may add to a class; without `arity`, one of any. */
interface AddedMethod {
  name: string;
  arity?: number;
}

/** Every method the annotations of one class may add to it, or `unsettled` where one of them does not state the names. */
export type AddedMethods = readonly AddedMethod[] | "unsettled";

const LOMBOK_CONFIG = /(^|\/)lombok\.config$/;

/** Whether the snapshot holds a `lombok.config`, which may rename the members Lombok adds. */
export function configuresLombok(paths: readonly string[]): boolean {
  return paths.some((path) => LOMBOK_CONFIG.test(path));
}

export function mayAddMethod(added: AddedMethods, name: string, arity?: number): boolean {
  return added === "unsettled" || added.some((method) => method.name === name && (arity === undefined || method.arity === undefined || method.arity === arity));
}

/**
 * The methods a class body has that no source writes, an anonymous or a local class's included: a record's accessors
 * (JLS 8.10.3) and those a processor adds. Only Lombok adds any, since a processor of the language's own interface
 * creates files and changes no class a source declares (JSR 269). Each Lombok annotation on the declaration, its fields,
 * components, methods and constructors either adds none (`LOMBOK_METHODLESS`) or states here the names it gives; any
 * other leaves the class `unsettled`, and so does an accessor whose name a `prefix` or a `lombok.config` (`configured`)
 * decides. A method the body declares withholds the one Lombok would add under its name, ignoring case, and its arity,
 * but for a static constructor or beside `@Tolerate`.
 */
export function addedMethods(declaration: Node, file: JavaFile, configured: boolean): AddedMethods {
  const fields = fieldsOf(declaration);
  const callables = membersIn(declaration).filter((member) => CALLABLES.has(member.type));
  const carrying: { annotations: readonly Node[]; covered: readonly Field[] }[] = [
    { annotations: annotationsOf(declaration), covered: fields.filter((field) => !field.isStatic) },
    ...fields.map((field) => ({ annotations: field.annotations, covered: [field] })),
    ...callables.map((callable) => ({ annotations: annotationsOf(callable), covered: [] })),
  ];
  const styles = [...(configured ? ["unsettled" as const] : []), ...accessorStylesAround(declaration, file)];
  const added: AddedMethod[] = declaration.type === "record_declaration" ? fields.filter((field) => !field.isStatic).map((field) => ({ name: field.name, arity: 0 })) : [];
  for (const { annotations, covered } of carrying) {
    for (const annotation of annotations) {
      const fqn = lombokNameOf(annotation, file);
      if (fqn === undefined || LOMBOK_METHODLESS.has(fqn)) continue;
      const methods = methodsAddedBy(fqn, annotation, covered, (field) => styleAmong([...styles, ...accessorStylesIn(field.annotations, file)]));
      if (methods === "unsettled") return "unsettled";
      added.push(...methods);
    }
  }
  const declared = callables.filter((callable) => callable.type === "method_declaration" && !annotationsOf(callable).some((annotation) => lombokNameOf(annotation, file) === TOLERATE));
  const isDeclared = ({ name, arity }: AddedMethod): boolean => arity !== undefined && declared.some((method) => method.childForFieldName("name")?.text.toLowerCase() === name.toLowerCase() && parameterCount(method) === arity);
  return added.filter((method) => !isDeclared(method));
}

/** How the accessors of a field are named: as beans, by the field's own name, or by a rule the annotation or a configuration changes. */
type AccessorStyle = "bean" | "fluent" | "unsettled";

function methodsAddedBy(fqn: string, annotation: Node, covered: readonly Field[], styleOf: (field: Field) => AccessorStyle): AddedMethods {
  const named = (names: (field: Field, style: AccessorStyle) => string, arity: number, among = covered): AddedMethods => {
    const styled = among.map((field) => ({ field, style: styleOf(field) }));
    return styled.some(({ style }) => style === "unsettled") ? "unsettled" : styled.map(({ field, style }) => ({ name: names(field, style), arity }));
  };
  const getters = () => named((field, style) => (style === "fluent" ? field.name : accessorNames(field).getter), 0);
  const setters = () => named((field, style) => (style === "fluent" ? field.name : accessorNames(field).setter), 1, covered.filter((field) => !field.isFinal));
  const withers = (suffix: string) => named((field) => `${accessorNames(field).setter.replace(/^set/, "with")}${suffix}`, 1);
  const stated = (key: string, fallback: string | undefined, arity?: number): AddedMethods => {
    const name = stringArgument(annotation, key) ?? fallback;
    return name === "unsettled" ? name : name === undefined || name === "" ? [] : [{ name, ...(arity === undefined ? {} : { arity }) }];
  };
  switch (fqn) {
    case GETTER:
      return getters();
    case SETTER:
      return setters();
    case "lombok.With":
    case "lombok.experimental.Wither":
      return withers("");
    case "lombok.experimental.WithBy":
      return withers("By");
    case "lombok.ToString":
      return TO_STRING;
    case "lombok.EqualsAndHashCode":
      return EQUALITY;
    case "lombok.Data":
      return union([getters(), setters(), TO_STRING, EQUALITY, stated("staticConstructor", undefined)]);
    case "lombok.Value":
      return union([getters(), TO_STRING, EQUALITY, stated("staticConstructor", undefined)]);
    case "lombok.NoArgsConstructor":
    case "lombok.RequiredArgsConstructor":
    case "lombok.AllArgsConstructor":
      return stated("staticName", undefined);
    case BUILDER:
    case SUPER_BUILDER:
      return union([stated("builderMethodName", "builder", 0), argumentOf(annotation, "toBuilder") === undefined ? [] : [{ name: "toBuilder", arity: 0 }]]);
    case BUILDER_DEFAULT:
      return covered.map((field) => ({ name: `$default$${field.name}`, arity: 0 }));
    default:
      return "unsettled";
  }
}

function union(parts: readonly AddedMethods[]): AddedMethods {
  const settled = parts.filter((part) => part !== "unsettled");
  return settled.length < parts.length ? "unsettled" : settled.flat();
}

/** The styles `@Accessors` on the class or on a type around it states for the accessors of its fields. */
function accessorStylesAround(declaration: Node, file: JavaFile): AccessorStyle[] {
  const styles: AccessorStyle[] = [];
  for (let around: Node | null = declaration; around !== null; around = around.parent) if (isTypeDeclaration(around)) styles.push(...accessorStylesIn(annotationsOf(around), file));
  return styles;
}

function accessorStylesIn(annotations: readonly Node[], file: JavaFile): AccessorStyle[] {
  return annotations.filter((annotation) => lombokNameOf(annotation, file) === ACCESSORS).map((annotation) => {
    const fluent = argumentOf(annotation, "fluent")?.text ?? "false";
    if (argumentOf(annotation, "prefix") !== undefined) return "unsettled";
    return fluent === "true" ? "fluent" : fluent === "false" ? "bean" : "unsettled";
  });
}

/** Lombok merges the styles stated around a field, so two that differ leave its accessors' names unsettled. */
function styleAmong(styles: readonly AccessorStyle[]): AccessorStyle {
  const [stated = "bean", ...others] = new Set(styles);
  return others.length === 0 ? stated : "unsettled";
}

/** The qualified name of the Lombok annotation a use names by the imports of its file; none where another package offers the name. */
function lombokNameOf(annotation: Node, file: JavaFile): string | undefined {
  const written = annotation.childForFieldName("name")?.text.replace(/\s+/g, "");
  if (written === undefined) return undefined;
  const offered = externalNames(written, file, false);
  return offered.find((fqn) => LOMBOK_ANNOTATIONS.has(fqn)) ?? (offered.every((fqn) => fqn.startsWith(LOMBOK)) ? offered[0] : undefined);
}

/** The value a named argument of an annotation states. */
function argumentOf(annotation: Node, key: string): Node | undefined {
  const pair = annotation.childForFieldName("arguments")?.namedChildren.find((argument) => argument.type === "element_value_pair" && argument.childForFieldName("key")?.text === key);
  return pair?.childForFieldName("value") ?? undefined;
}

function stringArgument(annotation: Node, key: string): string | undefined {
  const value = argumentOf(annotation, key);
  if (value === undefined) return undefined;
  return (value.type === "string_literal" ? stringLiteralValue(value.text) : undefined) ?? "unsettled";
}

function parameterCount(method: Node): number {
  return (method.childForFieldName("parameters")?.namedChildren ?? []).filter((child) => child.type === "formal_parameter" || child.type === "spread_parameter").length;
}

function accessorOf(type: TypeDecl, project: JavaProject, name: string, arity: number): GeneratedMember | undefined {
  const classLevel = lombokAnnotations(type.node, type, project);
  if (classLevel === undefined) return undefined;
  const fields = fieldsOf(type.node);
  const fieldLevel = new Map<Field, LombokUse[]>();
  for (const field of fields) {
    const uses = lombokAnnotations(field.annotations, type, project);
    if (uses === undefined) return undefined;
    fieldLevel.set(field, uses);
  }
  const generatesAll = classLevel.some((use) => use.fqn === "lombok.Data" || use.fqn === "lombok.Value");
  if (generatesAll && classLevel.some((use) => (use.fqn === GETTER || use.fqn === SETTER) && use.none)) return undefined;
  const wants = (single: string, family: ReadonlySet<string>, field: Field): boolean => {
    const own = fieldLevel.get(field)!.find((use) => use.fqn === single);
    if (own !== undefined) return !own.none;
    return classLevel.some((use) => family.has(use.fqn) && !use.none);
  };
  const isValue = classLevel.some((use) => use.fqn === "lombok.Value");
  for (const field of fields) {
    if (field.isStatic) continue;
    const pair = accessorNames(field);
    if (pair.getter === name && arity === 0 && wants(GETTER, GETTER_FAMILY, field) && !field.name.startsWith("$")) return { kind: "accessor", type: field.type, file: type.file };
    if (pair.setter === name && arity === 1 && !field.isFinal && !isValue && wants(SETTER, SETTER_FAMILY, field)) return { kind: "mutator" };
  }
  return undefined;
}

/**
 * The fields the builder of a class sets; none when the class carries no plain `@Builder` or `@SuperBuilder`, declares
 * what the builder would, or (for `@SuperBuilder`) has a superclass of the project without `@SuperBuilder`, whose fields
 * the builder would also set, or one outside the project, whose builder members are unknown.
 */
function builderFields(type: TypeDecl, project: JavaProject): Field[] | undefined {
  const own = lombokAnnotations(type.node, type, project);
  if (own === undefined || own.some((use) => use.fqn === BUILDER) === own.some((use) => use.fqn === SUPER_BUILDER)) return undefined;
  const marker = own.some((use) => use.fqn === SUPER_BUILDER) ? SUPER_BUILDER : BUILDER;
  const chain = marker === SUPER_BUILDER ? project.classChain(type) : [type];
  if (marker === SUPER_BUILDER && chain.at(-1)!.node.childForFieldName("superclass") !== null) return undefined;
  const fields: Field[] = [];
  for (const owner of chain) {
    const uses = lombokAnnotations(owner.node, owner, project);
    if (owner.node.type !== "class_declaration" || uses === undefined || !uses.some((use) => use.fqn === marker) || owner.members.has(`${owner.name}Builder`)) return undefined;
    const declared = fieldsOf(owner.node);
    const read = declared.map((field) => lombokAnnotations(field.annotations, owner, project));
    if (read.includes(undefined)) return undefined;
    declared.forEach((field, index) => {
      const defaulted = read[index]!.some((use) => use.fqn === BUILDER_DEFAULT);
      if (!field.isStatic && !(field.isFinal && field.hasInitializer && !defaulted)) fields.push(field);
    });
  }
  return fields;
}

/** Lombok's accessor names for a field: `is` for a primitive `boolean`, and the field's own `is` prefix kept by the pair. */
function accessorNames(field: Field): { getter: string; setter: string } {
  const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  if (field.type?.text === "boolean") {
    const prefixed = /^is\P{Ll}/u.test(field.name);
    return { getter: prefixed ? field.name : `is${upper(field.name)}`, setter: `set${prefixed ? field.name.slice(2) : upper(field.name)}` };
  }
  return { getter: `get${upper(field.name)}`, setter: `set${upper(field.name)}` };
}

/** The members of a class body, those after an enum's constants included. */
function membersIn(declaration: Node): readonly Node[] {
  const body = declaration.childForFieldName("body") ?? declaration.namedChildren.find((child) => child.type === "class_body");
  return (body?.namedChildren ?? []).flatMap((member) => (member.type === "enum_body_declarations" ? member.namedChildren : [member]));
}

/** The fields of a class body, and a record's components, each a final field of its own (JLS 8.10.3). */
function fieldsOf(declaration: Node): Field[] {
  const components = declaration.type === "record_declaration" ? (declaration.childForFieldName("parameters")?.namedChildren ?? []).filter((child) => child.type === "formal_parameter") : [];
  return [...components, ...membersIn(declaration)].flatMap((member) => {
    if (member.type !== "field_declaration" && member.type !== "formal_parameter") return [];
    const modifiers = member.namedChildren.find((child) => child.type === "modifiers");
    const words = modifiers?.children.map((child) => child?.text) ?? [];
    const declarators = member.type === "formal_parameter" ? [member] : member.namedChildren.filter((child) => child.type === "variable_declarator");
    return declarators.map((declarator): Field => ({
      name: declarator.childForFieldName("name")?.text ?? "",
      type: member.childForFieldName("type") ?? undefined,
      isStatic: words.includes("static"),
      isFinal: words.includes("final") || member.type === "formal_parameter",
      hasInitializer: declarator.childForFieldName("value") !== null,
      annotations: annotationsOf(member),
    }));
  });
}

/**
 * The Lombok annotations of the vocabulary a declaration (or a list of its annotations) carries; none when one carries an
 * argument the vocabulary does not model or is a name-changing annotation, since the generated names or access are then
 * not those of the plain annotation. `@Getter` and `@Setter` may state an access level: a call that names the member is
 * accessible when the repository compiles, so only `AccessLevel.NONE` changes what is generated. Names are read from the
 * scope around the class, so a supertype outside the sources does not withhold an annotation's name (ADR-0064).
 */
function lombokAnnotations(declaration: Node | readonly Node[], type: TypeDecl, project: JavaProject): LombokUse[] | undefined {
  const nodes = Array.isArray(declaration) ? declaration : (declaration as Node).namedChildren.find((child) => child.type === "modifiers")?.namedChildren ?? [];
  const found: LombokUse[] = [];
  for (const annotation of nodes) {
    if (annotation.type !== "annotation" && annotation.type !== "marker_annotation") continue;
    const name = annotation.childForFieldName("name");
    const resolved = name === null ? undefined : resolve(name, type.file, project, type.outer, name, true);
    if (resolved === undefined || resolved.kind === "repository" || !("fqn" in resolved) || !resolved.fqn.startsWith(LOMBOK)) continue;
    if (UNMODELLED.has(resolved.fqn)) return undefined;
    if (resolved.fqn === BUILDER_DEFAULT) {
      found.push({ fqn: resolved.fqn, none: false });
      continue;
    }
    if (!ACCESSOR_TYPES.has(resolved.fqn) && resolved.fqn !== BUILDER && resolved.fqn !== SUPER_BUILDER) continue;
    const arguments_ = annotation.childForFieldName("arguments")?.namedChildren ?? [];
    if (arguments_.length === 0) found.push({ fqn: resolved.fqn, none: false });
    else {
      const level = resolved.fqn === GETTER || resolved.fqn === SETTER ? accessLevelOf(arguments_, type, project) : undefined;
      if (level === undefined) return undefined;
      found.push({ fqn: resolved.fqn, none: level === "NONE" });
    }
  }
  return found;
}

/** The access level an annotation's one argument names, as `AccessLevel.X` or `value = AccessLevel.X`; none for anything else. */
function accessLevelOf(argumentNodes: readonly Node[], type: TypeDecl, project: JavaProject): string | undefined {
  if (argumentNodes.length !== 1) return undefined;
  let argument: Node | null = argumentNodes[0]!;
  if (argument.type === "element_value_pair") argument = argument.childForFieldName("key")?.text === "value" ? argument.childForFieldName("value") : null;
  if (argument === null) return undefined;
  const resolved = resolve(argument, type.file, project, type.outer, argument, true);
  if (resolved === undefined || resolved.kind === "repository" || !("fqn" in resolved) || !resolved.fqn.startsWith(ACCESS_LEVEL)) return undefined;
  const level = resolved.fqn.slice(ACCESS_LEVEL.length);
  return ACCESS_LEVELS.has(level) ? level : undefined;
}

/** Annotations by which a processor may add constructors to a class. */
const CONSTRUCTOR_GENERATING_ANNOTATIONS: ReadonlySet<string> = new Set(["NoArgsConstructor", "AllArgsConstructor", "RequiredArgsConstructor", "Data", "Value", "Builder", "SuperBuilder"]);

export function mayGenerateConstructors(declaration: Node): boolean {
  return annotationsOf(declaration).some((annotation) => CONSTRUCTOR_GENERATING_ANNOTATIONS.has(annotation.childForFieldName("name")?.text.split(".").at(-1) ?? ""));
}

/** Annotations by which a processor may add an override of a method of `Object` to a class that writes none, by the method. */
const OBJECT_METHOD_GENERATING_ANNOTATIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["toString", new Set(["ToString", "Data", "Value"])],
  ["equals", new Set(["EqualsAndHashCode", "Data", "Value"])],
  ["hashCode", new Set(["EqualsAndHashCode", "Data", "Value"])],
]);

export function mayGenerateObjectMethod(declaration: Node, name: string): boolean {
  return annotationsOf(declaration).some((annotation) => OBJECT_METHOD_GENERATING_ANNOTATIONS.get(name)?.has(annotation.childForFieldName("name")?.text.split(".").at(-1) ?? "") === true);
}
