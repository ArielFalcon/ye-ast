import type { Node } from "web-tree-sitter";
import type { LibraryMember, LibrarySignatures } from "../../ports/library-signatures.port.ts";
import { argumentsOf, createExpressionTyping, libraryCandidates, libraryClassOf as typedLibraryClassOf, type ExpressionTypingSources } from "./java-expression-types.ts";
import { classHead } from "./java-library-type-text.ts";
import type { JavaFile, JavaProject, TypeDecl } from "./java-symbols.ts";

export { classHead };


/** What a library call reads from the sources it stands in, and the signatures of the JDK declared for its file. */
export interface LibraryCallSources {
  project: JavaProject;
  signatures: LibrarySignatures;
  /** The type and every repository type above it, or `undefined` when one of its supertypes is not a repository type. */
  ancestors(type: TypeDecl): readonly TypeDecl[] | undefined;
  /** The type and every repository type above it, whatever else its supertypes include. */
  above(type: TypeDecl): readonly TypeDecl[];
}

/**
 * The library classes the value at `position` of a call of `count` arguments may be converted to (ADR-0044 decision 5,
 * ADR-0063): the raw class of the parameter at that position of every member of the receiver's class and its
 * supertypes that the name and arity may select. `undefined` unless the receiver, every candidate and each parameter
 * are settled: a parameter that is a type variable, an array or a primitive, a receiver that is not a library class
 * the declared JDK holds, or a type above it that it does not hold, leaves the value unsettled.
 */
export function libraryParameterClasses(invocation: Node, position: number, file: JavaFile, sources: LibraryCallSources): readonly string[] | undefined {
  const name = invocation.childForFieldName("name")?.text;
  const object = invocation.childForFieldName("object");
  if (name === undefined || object === null) return undefined;
  const typing: ExpressionTypingSources = { project: sources.project, libraries: { of: () => sources.signatures }, ancestors: sources.ancestors, above: sources.above };
  const receiver = createExpressionTyping(typing).receiverTypeOf(object, file);
  const library = receiver.kind === "library" ? { type: receiver, typeName: false } : receiver.kind === "type-name" && receiver.names.kind === "library" ? { type: receiver.names, typeName: true } : undefined;
  if (library === undefined) return undefined;
  const candidates = libraryCandidates(library.type, library.typeName, name, argumentsOf(invocation), file, typing);
  if (candidates === undefined || candidates.length === 0) return undefined;
  const classes = new Set<string>();
  for (const { member } of candidates) {
    const head = classHead(parameterTypeAt(member, position));
    if (head === undefined) return undefined;
    classes.add(head);
  }
  return [...classes].sort();
}

/** The type of the parameter a value at `position` is passed as; a variable-arity method passes the rest as its element type. */
function parameterTypeAt(member: LibraryMember, position: number): string {
  const last = member.parameters.length - 1;
  return member.varargs && position >= last ? (member.parameters[last] ?? "").replace(/\[\]$/, "") : (member.parameters[position] ?? "");
}

export function libraryClassOf(type: Node, file: JavaFile, sources: LibraryCallSources): string | undefined {
  return typedLibraryClassOf(type, file, { ...sources, libraries: { of: () => sources.signatures } });
}
