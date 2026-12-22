import type { Node } from "web-tree-sitter";
import type { FunctionTargets } from "./java-function-values.ts";
import type { InheritedMembers } from "./java-inherited-members.ts";
import type { JavaFile, MethodDecl, TypeDecl } from "./java-symbols.ts";

/** A class's superclass as the strict reading settles it: a repository type, none written, or one outside the repository or unsettled. */
export type Superclass = TypeDecl | "none" | "outside";

/** A function value's targets and its place; `awaitsJdk` when its context is a library call that a declared JDK would settle. */
export interface ReadFunctionValue {
  targets: FunctionTargets;
  file: string;
  line: number;
  awaitsJdk: boolean;
}

/** The declared hierarchy of the sources, by the strict reading of every supertype a declaration writes. */
export interface Hierarchy {
  subtypes: ReadonlyMap<TypeDecl, readonly TypeDecl[]>;
  /** The repository types each type extends or implements directly. */
  supertypes: ReadonlyMap<TypeDecl, readonly TypeDecl[]>;
  superclasses: ReadonlyMap<TypeDecl, Superclass>;
  /** Types with a supertype that is not a repository type: a platform or dependency type, or one the reading leaves unsettled. */
  outside: ReadonlySet<TypeDecl>;
  /** The simple names of supertypes the strict reading leaves unsettled, anywhere in the sources, with the clauses that write each. */
  unsettled: ReadonlyMap<string, readonly string[]>;
  invokedSupertypes: ReadonlyMap<string, readonly TypeDecl[]>;
  unsettledSupertypes: ReadonlyMap<TypeDecl, readonly string[]>;
  /** Anonymous and local classes, which the project does not place: the repository types they extend or implement and the unsettled names. */
  unplaced: readonly { file: JavaFile; node: Node; types: readonly TypeDecl[]; names: readonly string[]; fqns: readonly string[] }[];
  /** What each lambda and method reference of the sources may implement: a functional interface no declaration names (ADR-0044 decision 5). */
  functionValues(): readonly ReadFunctionValue[];
  /**
   * Whether an annotation of a method or of its owner stands for no implementation the reading misses: a stereotype on an
   * interface no scan of the sources may implement (ADR-0167), or one that declares the statement supplying the method.
   */
  generatesNothing(annotation: Node, method: MethodDecl, owner: TypeDecl): boolean;
  /** Whether a statement of the snapshot is all a call of the mapper method runs (ADR-0168). */
  supplied(method: MethodDecl): boolean;
  /** What a type's supertypes give it, with their type variables replaced by the arguments the clauses state. */
  members: InheritedMembers;
}

