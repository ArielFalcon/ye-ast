import type { DeclaredBuildOutput, StaleInstall } from "../domain/shared/build-outputs.ts";
import type { BuildOutputInput } from "../domain/shared/fact.ts";
import type { SymbolRef } from "../domain/relations/relation.ts";
import type { TemplateSupply } from "./template-usage.port.ts";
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

/** What one component's template adds to the calls of its class: those it makes on the component's members, by the callee the class would write, and the members it gives other objects. */
export interface TemplateCalls {
  component: SymbolRef;
  calls: readonly { file: string; line: number; column: number; callee: string }[];
  supplies: readonly TemplateSupply[];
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
    }
  | { status: "unused"; outputs: readonly UnusedOutput[] }
  | { status: "fault"; fault: TypeBindingsFault };

export interface TypeBindings {
  /** The bindings of the calls of `sources` and of their `templates`, a template's at its place in the template. With `facts`, the snapshot's derived facts (ADR-0035), the answer is kept between requests and shared by concurrent ones; `signal` then ends only this request's wait. */
  of(sources: readonly SourceFile[], outputs: readonly DeclaredBuildOutput[], signal?: AbortSignal, facts?: DerivedFacts, templates?: readonly TemplateCalls[]): Promise<TypeBindingsAnswer>;
}
