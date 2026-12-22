import type { DeclaredBuildOutput, StaleInstall } from "../domain/shared/build-outputs.ts";
import type { BuildOutputInput } from "../domain/shared/fact.ts";
import type { SymbolRef } from "../domain/relations/relation.ts";
import type { TemplatePropertyUse, TemplateSupply } from "./template-usage.port.ts";
import type { DerivedFacts } from "./derived-facts.port.ts";
import type { SourceFile } from "./entrypoint-extractor.port.ts";

/** The declaration a call's callee binds by type: one of the repository's (`line` is where its name stands), a package's, or the language's own libraries'. */
export type TypeTarget = (
  | { kind: "repository"; file: string; line: number; name: string }
  | { kind: "external"; module: string; name: string }
  | { kind: "ambient"; name: string }
) & { runs?: TypedRuns };

/** A declaration of the repository, `line` being where its name stands. */
export interface TypedPlace {
  file: string;
  line: number;
  name: string;
}

/**
 * What running a member call, or a call of a value, runs. `outside`: the library code that runs, a package's or a
 * global type's; `through` lists the declarations of the repository the value called is read through, from the one the
 * call names to the one that has the library make it, each that `hands` it something a function of the repository may
 * be in, `hidden` when that may be what a call of the repository returned there; under `ofReceiver` the value is the
 * one whose member is called, and the library runs such a function when it decides, if at all. Without it the call may
 * run any of `candidates`, the declarations the sources show a value of the receiver's type to bring, or something no
 * source shows: a type never states which declaration of the repository runs. Absent when the checker does not bound
 * the receiver. A value an assertion or an `any` puts under a type it does not have, and a write through an object
 * whose type states no member, are outside what types prove.
 */
export interface TypedRuns {
  candidates: readonly TypedPlace[];
  outside?: { module: string } | { global: string };
  through?: readonly (TypedPlace & { hands?: "shown" | "hidden" })[];
  ofReceiver?: true;
}

/**
 * A call or `new` the checker bound; `line` and `column` are where the call starts, 1-based, as the index places its
 * edges. Calls of a chain start at one place and are told apart by `name`; two of one name there that bind
 * alike are one binding, and two that bind apart are ambiguous.
 */
export interface TypeBinding {
  file: string;
  line: number;
  column: number;
  name: string;
  target: TypeTarget;
}

/**
 * A member a component's template names, and the reading of it the component's class would write; absent where no class
 * could write it. `on`: the class whose input or output the place binds, by the name the template gives it.
 */
export type TemplateRead = Omit<TemplatePropertyUse, "own"> & { file: string; on?: SymbolRef };

/** What one component's template adds to its class: the calls it makes on the component's members, by the callee the class would write, the members it names, and those it gives other objects. */
export interface TemplateCalls {
  component: SymbolRef;
  calls: readonly { file: string; line: number; column: number; callee: string }[];
  reads?: readonly TemplateRead[];
  supplies: readonly TemplateSupply[];
}

/** A member a class, an interface, a type literal or an enum declares, where its name stands; the others are named by their index. */
export interface DeclaredMember {
  file: string;
  line: number;
  column: number;
  name: string;
  /** Every declaration of the member: a merged interface's, an accessor's pair, its own. */
  same: readonly number[];
  /** The members of the types above that it answers for: a read of one may read it. */
  above: readonly number[];
  /** Only the code of its own class may name it. */
  enclosed?: true;
  method?: true;
  /** It is given its value where it is declared. */
  writes?: true;
}

/**
 * A place that names a member. `of`: the members the type of what it is read on gives it. `mayBe`: those of the types an
 * object nothing gives a type would fit. Neither: nothing types what it is read on, which `through` names when it is a
 * field of `this`. `component`: the one whose template the place is in.
 */
export interface MemberPlace {
  file: string;
  line: number;
  column: number;
  name: string;
  of?: readonly number[];
  mayBe?: readonly number[];
  /** It gives a value of that very type, never of one below it. */
  exact?: true;
  writes?: true;
  called?: true;
  through?: string;
  component?: SymbolRef;
}

/** The members the sources declare and every place that names one, as the compiler binds them. */
export interface MemberPlaces {
  members: readonly DeclaredMember[];
  places: readonly MemberPlace[];
}

/** A source no configuration owns (`configurations` names the nearest one, if any), or that two own. */
export interface UnownedSource {
  file: string;
  configurations: readonly string[];
}

/** A declaration the snapshot's lockfile contradicts (ADR-0037 decision 5), with each package it states otherwise. */
export interface UnusedOutput {
  kind: DeclaredBuildOutput["kind"];
  at: string;
  stale: readonly StaleInstall[];
}

/** Why no declaration could be used: a path a declared directory would not give, or the compiler failing while it ran. */
export type TypeBindingsFault =
  | { kind: "unreadable"; outputs: readonly { kind: DeclaredBuildOutput["kind"]; at: string; paths: readonly string[] }[] }
  | { kind: "checker-failed"; detail: string };

/**
 * `bound`: a call the checker leaves unbound is absent from `bindings`, and its syntactic settlement answers (ADR-0037
 * decision 9). `unused`: some declaration does not match the snapshot, so none is used and every call settles as before.
 * `fault`: no declaration could be read whole, or the checker failed; every call settles as before.
 */
export type TypeBindingsAnswer =
  | {
      status: "bound";
      bindings: readonly TypeBinding[];
      unowned: readonly UnownedSource[];
      /** Links under a declared directory that led out of it and of the repository, where they stand in the snapshot. */
      refused: readonly string[];
      /** Every declaration, used; a snapshot without a lockfile leaves it unverified. */
      outputs: readonly BuildOutputInput[];
      members: MemberPlaces;
    }
  | { status: "unused"; outputs: readonly UnusedOutput[] }
  | { status: "fault"; fault: TypeBindingsFault };

export interface TypeBindings {
  /** The bindings of the calls of `sources` and of their `templates`, a template's at its place in the template. With `facts`, the snapshot's derived facts (ADR-0035), the answer is kept between requests and shared by concurrent ones; `signal` then ends only this request's wait. */
  of(sources: readonly SourceFile[], outputs: readonly DeclaredBuildOutput[], signal?: AbortSignal, facts?: DerivedFacts, templates?: readonly TemplateCalls[]): Promise<TypeBindingsAnswer>;
  /** The members of `sources` and of their `templates` by the sources alone, kept and shared as the bindings are; what a package types is read of nothing. */
  membersOf(sources: readonly SourceFile[], templates: readonly TemplateCalls[], signal?: AbortSignal, facts?: DerivedFacts): Promise<MemberPlaces>;
}
