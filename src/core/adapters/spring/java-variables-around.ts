import type { Node } from "web-tree-sitter";
import { enclosingBody, fieldsOf } from "../tree-sitter/java-function-value-calls.ts";
import { variableInScope } from "../tree-sitter/java-declared-variables.ts";
import { supertypesOf } from "./java-declared-types.ts";
import { enclosingType } from "./java-project.ts";
import { modifierWords, typeNodeName, type JavaFile, type JavaProject, type TypeDecl } from "./java-symbols.ts";

/**
 * A variable a simple name denotes: a local or a parameter, `captured` when a class body stands between its declaration
 * and the use; a field a class around the use declares or inherits; or a constant a static import names, by its type.
 */
export type VariableAround = { local: Node; captured: boolean } | { field: true } | { constantOf: TypeDecl };

/**
 * Reads, for one derivation over `project`, the variable a simple name in an expression denotes: the innermost local,
 * parameter or field around it, whatever its spelling, since a variable hides a type of its name (JLS 6.4.1, 6.4.2). None
 * where the sources declare no variable of the name in scope: fields a supertype outside the repository declares are not
 * read (ADR-0064).
 */
export function variablesAround(project: JavaProject): (name: Node, file: JavaFile) => VariableAround | undefined {
  const lineages = new Map<TypeDecl, readonly TypeDecl[]>();
  const lineageOf = (type: TypeDecl): readonly TypeDecl[] => {
    let known = lineages.get(type);
    if (known === undefined) lineages.set(type, (known = project.hierarchy(type).types));
    return known;
  };
  const inherits = (type: TypeDecl, name: string): boolean => lineageOf(type).some((owner) => variablesIn(owner.node.childForFieldName("body")).some((field) => nameOf(field) === name && (owner === type || !isPrivate(field))));

  return (name, file) => {
    const local = variableInScope(name.text, name, { stopAtType: true });
    if (local !== undefined) return { local: declarationIn(local), captured: false };
    for (let body = enclosingBody(name); body !== undefined; body = enclosingBody(body)) {
      const holder = body.parent!;
      if (variablesIn(body).some((field) => nameOf(field) === name.text)) return { field: true };
      const type = project.typesOf(file).find(({ node }) => node.id === holder.id);
      const above = type !== undefined ? [type] : supertypesOf(holder).flatMap((written) => project.lookupType(typeNodeName(written), { file, type: enclosingType(holder, file, project) }) ?? []).filter((found) => found !== "ambiguous");
      if (above.some((supertype) => inherits(supertype, name.text))) return { field: true };
      const captured = variableInScope(name.text, body, { stopAtType: true });
      if (captured !== undefined) return { local: declarationIn(captured), captured: true };
    }
    const imported = [...file.staticImports.filter(({ member }) => member === name.text).map(({ className }) => className), ...file.staticOnDemandImports].flatMap((className) => project.typesDeclaring(className));
    const constantOf = imported.find((type) => inherits(type, name.text));
    return constantOf === undefined ? undefined : { constantOf };
  };
}

const declarationIn = (found: NonNullable<ReturnType<typeof variableInScope>>): Node => ("declaration" in found ? found.declaration : found.unsettled);

/** The fields a type body declares, an enum's constants included (JLS 8.9.3). */
function variablesIn(body: Node | null): Node[] {
  return body === null ? [] : [...fieldsOf(body), ...body.namedChildren.filter((child): child is Node => child?.type === "enum_constant")];
}

const nameOf = (field: Node): string | undefined => field.childForFieldName("name")?.text;

function isPrivate(field: Node): boolean {
  return field.parent?.type === "field_declaration" && modifierWords(field.parent).includes("private");
}
