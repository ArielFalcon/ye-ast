import type { Node } from "web-tree-sitter";
import { typeVariableAround } from "../tree-sitter/java-declared-variables.ts";
import { resolve } from "./java-declared-types.ts";
import { dimensionsOf, namedChildren, readParameterType, readSignature, sameSignature, supertypeClauses, type JavaProject, type MethodDecl, type ParameterType, type Signature, type TypeDecl } from "./java-symbols.ts";

/** A type argument a supertype clause writes: the node, the type whose clause it is, and the array dimensions its uses add. */
interface StatedArgument {
  written: Node;
  holder: TypeDecl;
  dimensions: number;
}

/** What a type variable stands for in a type below the one that declares it: a stated argument, or a variable in scope at that type. */
type VariableBinding = StatedArgument | Extract<ParameterType, { variable: Node }>;

/** How a type is reached from a type below it: `raw` when its clause states no argument for its type variables (JLS 4.8). */
interface Reached {
  raw: boolean;
  bindings: ReadonlyMap<number, VariableBinding>;
}

export interface InheritedMembers {
  /** What the type variable `variable` stands for in `type`; none where `above` does not declare it itself, or the clauses between them do not state it. */
  bindingOf(type: TypeDecl, above: TypeDecl, variable: Node): VariableBinding | undefined;
  /** The parameter types `method` has as a member of `type`, a type variable nothing settles left as declared; none where the declaration's own are not read. */
  signatureIn(type: TypeDecl, method: MethodDecl): Signature | undefined;
  /**
   * Whether `method` is, or overrides or implements, `inherited` as members of `type` (JLS 8.4.2, 8.4.8.1): one signature
   * after the type arguments the hierarchy states are substituted, or the erasure of the inherited one. `no` only where
   * the language tells them apart: a private or a static method, another count of parameters, or two parameter types
   * that cannot be one type.
   */
  overrides(type: TypeDecl, method: MethodDecl, inherited: MethodDecl): "yes" | "no" | "undecided";
}

const ROOT = "java.lang.Object";
/** Type arguments that name no one type: a wildcard, and an annotated type, which the signature reading does not read. */
const UNREAD_ARGUMENTS: ReadonlySet<string> = new Set(["wildcard", "annotated_type"]);
const NOT_OVERRIDDEN: ReadonlySet<string> = new Set(["private", "static"]);
/** The identity `typeIdentity` gives a name the sources do not settle, equal only for files that read it from one context. */
const UNRESOLVED = "context:";

/**
 * The members a type inherits, with the type variables of its supertypes replaced by the arguments the `extends` and
 * `implements` clauses between them state (JLS 8.4.8, 4.5.2). The one owner of that substitution for repository types;
 * its answers are kept for its own life, so a derivation that records its reads holds its own.
 */
export function inheritedMembers(project: JavaProject): InheritedMembers {
  const reachedFrom = new Map<TypeDecl, ReadonlyMap<TypeDecl, Reached>>();
  const declared = new Map<MethodDecl, Signature | undefined>();

  const supertypesOf = (type: TypeDecl): ReadonlyMap<TypeDecl, Reached> => {
    let reached = reachedFrom.get(type);
    if (reached === undefined) {
      reached = readSupertypes(type, project);
      reachedFrom.set(type, reached);
    }
    return reached;
  };
  const declaredSignature = (method: MethodDecl): Signature | undefined => {
    if (!declared.has(method)) declared.set(method, readSignature(method, project));
    return declared.get(method);
  };

  const bindingOf: InheritedMembers["bindingOf"] = (type, above, variable) => {
    if (!declares(above, variable)) return undefined;
    return type === above ? { variable, owner: type, dimensions: 0 } : supertypesOf(type).get(above)?.bindings.get(variable.id);
  };

  const signatureIn: InheritedMembers["signatureIn"] = (type, method) =>
    declaredSignature(method)?.map((parameter) => {
      const binding = "variable" in parameter ? bindingOf(type, method.owner, parameter.variable) : undefined;
      return (binding === undefined ? undefined : substituted(parameter, binding, project)) ?? parameter;
    });

  return {
    bindingOf,
    signatureIn,
    overrides(type, method, inherited) {
      if (method === inherited) return "yes";
      if (method.parameterTypes.length !== inherited.parameterTypes.length || [method, inherited].some(({ modifiers }) => modifiers.some((modifier) => NOT_OVERRIDDEN.has(modifier)))) return "no";
      const own = signatureIn(type, method);
      const other = signatureIn(type, inherited);
      if (own === undefined || other === undefined) return "undecided";
      if (own.some((parameter, index) => apart(parameter, other[index]!))) return "no";
      const erasure = other.map((parameter) => erased(parameter, project));
      const same = sameSignature(own, other.map((parameter, index) => corresponding(own[index]!, parameter))) || (erasure.every((parameter) => parameter !== undefined) && sameSignature(own, erasure));
      return same && reaches(inherited, method) ? "yes" : "undecided";
    },
  };
}

/** Every type above `type` the strict reading places, with what each one's type variables stand for in `type`. */
function readSupertypes(type: TypeDecl, project: JavaProject): ReadonlyMap<TypeDecl, Reached> {
  const reached = new Map<TypeDecl, Reached>([[type, { raw: false, bindings: new Map() }]]);
  for (const [current, from] of reached) {
    for (const { node } of supertypeClauses(current)) {
      const found = resolve(node, current.file, project, current.outer, node, true);
      const parent = found?.kind === "repository" ? found.type : undefined;
      if (parent !== undefined && !reached.has(parent)) reached.set(parent, boundBy(node, parent, current, current === type ? undefined : from));
    }
  }
  return reached;
}

/** What the clause `node` of `holder` states for the type variables of `parent`, `from` being how `holder` itself is reached from a type below it. */
function boundBy(node: Node, parent: TypeDecl, holder: TypeDecl, from: Reached | undefined): Reached {
  const variables = namedChildren(parent.node.childForFieldName("type_parameters") ?? parent.node).filter(({ type }) => type === "type_parameter");
  const stated = node.type === "generic_type" ? node.namedChildren.find((child) => child?.type === "type_arguments") : undefined;
  const args = stated === undefined || stated === null ? [] : namedChildren(stated);
  if (variables.length > 0 && (from?.raw === true || args.length !== variables.length)) return { raw: true, bindings: new Map() };
  const bindings = new Map<number, VariableBinding>();
  for (const [index, variable] of variables.entries()) {
    const written = args[index]!;
    const binding = UNREAD_ARGUMENTS.has(written.type) ? undefined : passedOn({ written, holder, dimensions: 0 }, from);
    if (binding !== undefined) bindings.set(variable.id, binding);
  }
  return { raw: false, bindings };
}

/** A stated argument, or what stands for it when it is a type variable: one of `holder`'s own is what `from` binds it to. */
function passedOn(argument: StatedArgument, from: Reached | undefined): VariableBinding | undefined {
  const { written, holder } = argument;
  const element = written.type === "array_type" ? written.childForFieldName("element") : written;
  const variable = element?.type === "type_identifier" ? typeVariableAround(element) : undefined;
  if (variable === undefined) return argument;
  const dimensions = dimensionsOf(written);
  if (from === undefined || !declares(holder, variable)) return { variable, owner: holder, dimensions };
  const bound = from.bindings.get(variable.id);
  return bound === undefined ? undefined : { ...bound, dimensions: bound.dimensions + dimensions };
}

function substituted(parameter: ParameterType, binding: VariableBinding, project: JavaProject): ParameterType | undefined {
  const dimensions = binding.dimensions + parameter.dimensions;
  return "variable" in binding ? { ...binding, dimensions } : readParameterType(binding.written, dimensions, binding.holder, binding.holder.outer, project);
}

/** What a parameter type erases to (JLS 4.6): a type variable to its leftmost bound's erasure, or to the root class. */
function erased(parameter: ParameterType, project: JavaProject): ParameterType | undefined {
  const seen = new Set<number>();
  let current: ParameterType | undefined = parameter;
  while (current !== undefined && "variable" in current && !seen.has(current.variable.id)) {
    seen.add(current.variable.id);
    current = boundOf(current, project);
  }
  return current === undefined || "variable" in current ? undefined : current;
}

/** A type variable's leftmost bound, or the root class, at the variable's dimensions. */
function boundOf({ variable, owner, dimensions }: Extract<ParameterType, { variable: Node }>, project: JavaProject): ParameterType | undefined {
  const [bound] = boundsOf(variable);
  return bound === undefined ? { name: ROOT, dimensions } : readParameterType(bound, dimensions, owner, declares(owner, variable) ? owner.outer : owner, project);
}

/** `other`, or `own` where both are type variables of two methods that declare as many, in one position and without bounds (JLS 8.4.4). */
function corresponding(own: ParameterType, other: ParameterType): ParameterType {
  if (!("variable" in own) || !("variable" in other)) return other;
  const [first, second] = [own.variable, other.variable].map((variable) => (variable.parent?.parent?.type === "method_declaration" ? namedChildren(variable.parent) : []));
  const position = first!.findIndex(({ id }) => id === own.variable.id);
  const correspond = position >= 0 && first!.length === second!.length && second![position]!.id === other.variable.id && [...first!, ...second!].every((variable) => boundsOf(variable).length === 0);
  return correspond ? { ...own, dimensions: other.dimensions } : other;
}

/** Whether two parameter types cannot be one type: two settled names, or an unresolved name and another simple name. */
function apart(first: ParameterType, second: ParameterType): boolean {
  if ("variable" in first || "variable" in second) return false;
  if (first.dimensions !== second.dimensions) return true;
  if (first.name === second.name) return false;
  const simple = ({ name }: { name: string }) => name.split(/[.|]/).at(-1);
  return simple(first) !== simple(second) || ![first, second].some(({ name }) => name.startsWith(UNRESOLVED));
}

/** Whether a method of another package may override `inherited`: package access ends at the package (JLS 8.4.8.1). */
function reaches(inherited: MethodDecl, method: MethodDecl): boolean {
  return inherited.owner.kind === "interface" || inherited.modifiers.some((modifier) => modifier === "public" || modifier === "protected") || inherited.owner.file.packageName === method.owner.file.packageName;
}

/** Whether the type itself declares the type variable, rather than a method or a type around it. */
function declares(type: TypeDecl, variable: Node): boolean {
  return variable.parent?.parent?.id === type.node.id;
}

function boundsOf(variable: Node): Node[] {
  return variable.namedChildren.find((child) => child?.type === "type_bound")?.namedChildren.filter((child) => child !== null) ?? [];
}
