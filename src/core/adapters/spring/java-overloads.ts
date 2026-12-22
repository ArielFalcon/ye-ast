import type { Node } from "web-tree-sitter";
import { typeVariableAround } from "../tree-sitter/java-declared-variables.ts";
import { inheritedMembers, type InheritedMembers } from "./java-inherited-members.ts";
import { dimensionsOf, namedChildren, sameSignature, type JavaFile, type JavaProject, type MethodDecl, type Signature, type TypeDecl } from "./java-symbols.ts";
import type { ExpressionTyping, JavaExpressionType, JavaPrimitive, JavaType, RepositoryJavaType, Subtyping } from "./java-expression-types.types.ts";

/** The type a call searches for its member, with the type arguments the receiver states for it; `bound` when a type variable types the receiver. */
export type OverloadReceiver = Pick<RepositoryJavaType, "type" | "args"> & { bound?: boolean };

export type OverloadPhase = 1 | 2 | 3;
/** `phase` is absent for the only signature given, whose applicability the arguments do not prove: a reader whose candidates may leave a declaration out does not take it. */
export type OverloadSelection = { kind: "selected"; methods: readonly MethodDecl[]; phase?: OverloadPhase } | { kind: "candidates"; methods: readonly MethodDecl[] } | { kind: "none" };

const WIDENS: Record<JavaPrimitive, readonly JavaPrimitive[]> = {
  boolean: [], byte: ["short", "int", "long", "float", "double"], short: ["int", "long", "float", "double"], char: ["int", "long", "float", "double"],
  int: ["long", "float", "double"], long: ["float", "double"], float: ["double"], double: [],
};
const BOXES: Record<JavaPrimitive, string> = { boolean: "java.lang.Boolean", byte: "java.lang.Byte", short: "java.lang.Short", char: "java.lang.Character", int: "java.lang.Integer", long: "java.lang.Long", float: "java.lang.Float", double: "java.lang.Double" };

type Parameter = { type: JavaType; generic: boolean; variable: boolean; varargs: boolean };
type Group = { methods: MethodDecl[]; parameters: Parameter[]; signature: Signature | undefined };

/**
 * Whether a use of the receiver's type states what its members' type variables stand for: a generic type without
 * arguments is raw, or read inside its own declaration. A receiver a type variable types keeps its candidates, since a
 * reader takes the method a bound selects as unproven (ADR-0166).
 */
function statesArguments({ type, args, bound }: OverloadReceiver): boolean {
  return bound !== true && (args !== undefined || type.typeVariables.size === 0);
}

/** The type a type variable of the class that declares `method` stands for in the receiver, or none where nothing states it. */
function typeStatedFor(variable: Node, method: MethodDecl, receiver: OverloadReceiver, members: InheritedMembers, typing: ExpressionTyping): JavaType | undefined {
  const binding = members.bindingOf(receiver.type, method.owner, variable);
  if (binding === undefined) return undefined;
  const stated = "variable" in binding ? receiver.args?.[[...receiver.type.typeVariables].indexOf(binding.variable.namedChildren[0]?.text ?? "")] : typing.writtenType(binding.written, binding.holder.file);
  return stated === undefined || standsForBound(stated) ? undefined : arrayOf(stated, binding.dimensions);
}

/** Whether a type argument is a type variable of the call's scope, which its bound stands for: the parameter takes the variable, not the bound. */
function standsForBound(type: JavaType): boolean {
  return type.kind === "array" ? standsForBound(type.element) : (type.kind === "repository" || type.kind === "library") && type.bound === true;
}

function arrayOf(element: JavaType, dimensions: number): JavaType {
  let type = element;
  for (let count = dimensions; count > 0; count--) type = { kind: "array", element: type };
  return type;
}

function parameters(method: MethodDecl, typing: ExpressionTyping, receiver: OverloadReceiver | undefined, members: InheritedMembers): Parameter[] {
  const list = (method.node.type === "compact_constructor_declaration" ? method.owner.node : method.node).childForFieldName("parameters");
  return (list === null ? [] : namedChildren(list)).map((parameter) => {
    const node = parameter.childForFieldName("type") ?? parameter.namedChildren.find((child) => child !== null && child.type !== "modifiers");
    const varargs = parameter.type === "spread_parameter";
    const dimensions = dimensionsOf(parameter) + Number(varargs);
    if (node === null || node === undefined) return { type: arrayOf({ kind: "unknown", cause: "declaration-untyped" }, dimensions), variable: false, varargs, generic: false };
    const element = node.type === "array_type" ? node.childForFieldName("element") : node;
    const variable = element === null ? undefined : typeVariableAround(element);
    const stated = variable === undefined || receiver === undefined ? undefined : typeStatedFor(variable, method, receiver, members, typing);
    if (stated !== undefined) return { type: arrayOf(stated, dimensionsOf(node) + dimensions), variable: false, varargs, generic: statesTypeArguments(stated) };
    return { type: arrayOf(typing.writtenType(node, method.owner.file), dimensions), variable: variable !== undefined, varargs, generic: node.type === "generic_type" || node.descendantsOfType("type_arguments").length > 0 };
  });
}

function statesTypeArguments(type: JavaType): boolean {
  if (type.kind === "array") return statesTypeArguments(type.element);
  return (type.kind === "repository" || type.kind === "library") && type.args !== undefined;
}

function identical(a: JavaExpressionType, b: JavaType): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "primitive" && b.kind === "primitive") return a.name === b.name;
  if (a.kind === "repository" && b.kind === "repository") return a.type === b.type;
  if (a.kind === "library" && b.kind === "library") return a.fqn === b.fqn;
  if (a.kind === "array" && b.kind === "array") return identical(a.element, b.element);
  return false;
}

function erase(type: JavaType): JavaType {
  if (type.kind === "array") return { kind: "array", element: erase(type.element) };
  if (type.kind === "repository" || type.kind === "library") {
    const { args: _args, ...erased } = type;
    return erased;
  }
  return type;
}

function conversion(a: JavaExpressionType, p: Parameter, phase: OverloadPhase, file: JavaFile, typing: ExpressionTyping): Subtyping {
  if (a.kind === "unknown" || a.kind === "type-name" || p.variable || p.type.kind === "unknown") return "undecided";
  const b = erase(p.type);
  if (a.kind === "primitive" && b.kind === "primitive") return a.name === b.name || WIDENS[a.name].includes(b.name) ? "yes" : "no";
  if (a.kind === "primitive") {
    if (phase === 1 || b.kind === "array") return "no";
    const s = typing.isSubtype({ kind: "library", fqn: BOXES[a.name], basis: "named" }, b, file);
    return s === "yes" && p.generic ? "undecided" : s;
  }
  if (b.kind === "primitive") {
    if (phase === 1 || a.kind !== "library") return "no";
    const primitive = (Object.keys(BOXES) as JavaPrimitive[]).find((key) => BOXES[key] === a.fqn);
    return primitive === undefined ? "no" : conversion({ kind: "primitive", name: primitive }, p, 1, file, typing);
  }
  const s = typing.isSubtype(a, b, file);
  return s === "yes" && p.generic ? "undecided" : s;
}

function applicable(group: Group, args: readonly JavaExpressionType[], phase: OverloadPhase, file: JavaFile, typing: ExpressionTyping): Subtyping {
  const ps = group.parameters;
  const variable = ps.at(-1)?.varargs === true;
  if (phase < 3 ? ps.length !== args.length : !variable || args.length < ps.length - 1) return "no";
  if (group.signature === undefined) return "undecided";
  const verdicts = args.map((arg, i) => {
    let p = ps[Math.min(i, ps.length - 1)]!;
    if (phase === 3 && i >= ps.length - 1) p = { ...p, type: p.type.kind === "array" ? p.type.element : { kind: "unknown", cause: "declaration-untyped" } };
    return conversion(arg, p, phase, file, typing);
  });
  return verdicts.includes("no") ? "no" : verdicts.includes("undecided") ? "undecided" : "yes";
}

/** Whether a constructor the sources do not write may stand beside a written one: a record's canonical one (JLS 8.10.4), or one an annotation's processor adds. */
function mayHaveUnwrittenConstructor(type: TypeDecl): boolean {
  const modifiers = type.node.namedChildren.find((child) => child?.type === "modifiers");
  return type.node.type === "record_declaration" || (modifiers?.namedChildren ?? []).some((modifier) => modifier?.type === "annotation" || modifier?.type === "marker_annotation");
}

/**
 * The declaration a call's arguments select among `candidates` (JLS 15.12.2). A class type variable in a parameter is the
 * type `receiver` states for it, by its own type arguments or by its hierarchy's clauses; without one it stays undecided.
 */
export function selectOverload(candidates: readonly MethodDecl[], invocation: Node, file: JavaFile, typing: ExpressionTyping, project: JavaProject, receiver?: OverloadReceiver): OverloadSelection {
  const members = inheritedMembers(project);
  const stating = receiver !== undefined && statesArguments(receiver) ? receiver : undefined;
  const argsNode = invocation.childForFieldName("arguments");
  const args = (argsNode === null ? [] : namedChildren(argsNode)).map((arg) => typing.typeOf(arg, file));
  const groups: Group[] = [];
  for (const method of candidates) {
    const declaration = method.node.type === "compact_constructor_declaration" ? { ...method, node: method.owner.node } : method;
    const signature = members.signatureIn(stating?.type ?? method.owner, declaration);
    const group = signature === undefined ? undefined : groups.find((g) => g.signature !== undefined && sameSignature(signature, g.signature));
    if (group !== undefined) group.methods.push(method);
    else groups.push({ methods: [method], parameters: parameters(method, typing, stating, members), signature });
  }
  const exact = groups.filter((g) => g.parameters.length === args.length && g.parameters.every((p, i) => !p.generic && !p.variable && identical(args[i]!, p.type)));
  if (exact.length === 1) return { kind: "selected", methods: exact[0]!.methods, phase: 1 };
  for (const phase of [1, 2, 3] as const) {
    const statuses = groups.map((group) => applicable(group, args, phase, file, typing));
    if (statuses.includes("undecided")) {
      const [only, other] = groups;
      if (only !== undefined && other === undefined && (invocation.type === "method_invocation" || !only.methods.some(({ owner }) => mayHaveUnwrittenConstructor(owner)))) return { kind: "selected", methods: only.methods };
      const remaining = candidates.filter((method) => groups.some((g) => g.methods.includes(method) && ([1, 2, 3] as const).some((p) => applicable(g, args, p, file, typing) !== "no")));
      return remaining.length === 0 ? { kind: "none" } : { kind: "candidates", methods: remaining };
    }
    const yes = groups.filter((_, i) => statuses[i] === "yes");
    if (yes.length === 0) continue;
    if (yes.length === 1) return { kind: "selected", methods: yes[0]!.methods, phase };
    const effective = (g: Group, index: number): Parameter | undefined => {
      const p = g.parameters[Math.min(index, g.parameters.length - 1)];
      if (p === undefined) return undefined;
      return phase === 3 && index >= g.parameters.length - 1 && p.type.kind === "array" ? { ...p, type: p.type.element } : p;
    };
    const best = yes.filter((g) => yes.every((h) => {
      if (g === h) return true;
      const count = phase === 3 ? Math.max(args.length, g.parameters.length, h.parameters.length) : args.length;
      return Array.from({ length: count }, (_, i) => {
        const source = effective(g, i);
        const target = effective(h, i);
        return source !== undefined && target !== undefined && conversion(source.type, target, 1, file, typing) === "yes";
      }).every(Boolean);
    }));
    if (best.length === 1) return { kind: "selected", methods: best[0]!.methods, phase };
    return { kind: "candidates", methods: candidates.filter((method) => yes.some((g) => g.methods.includes(method))) };
  }
  return { kind: "none" };
}
