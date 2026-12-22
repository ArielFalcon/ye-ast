# ADR-0172: A trace asks the type checker what a call can run, and a declared type alone proves none of it

- Status: Accepted, 2026-12-22, owner
- Decision source: Owner, 2026-12-22: "las mejoras y correcciones hechas no deben ser parches puntuales, sino la corrección robusta del problema raíz" (improvements and corrections must not be local patches, but the robust correction of the root problem) and "Sigue con todo el proceso de mejora" (go on with the whole improvement process).
- Amends: [ADR-0045](0045-one-assembly-line-for-the-snapshot-reading.md) decision 5 (a typed binding proves the dependence, never what runs) and the open question of [ADR-0037](0037-host-declared-build-outputs.md) on whether a trace may use one.
- Extended by: [ADR-0173](0173-a-template-call-is-typed-as-the-same-call-written-in-its-component.md) (the calls of a template).
- Related: [ADR-0079](0079-an-unresolved-reference-is-attributed-by-its-receivers-type.md) decision 7, [RFC-0044](../rfc/0044-one-receiver-typing-reading-for-typescript.md), [RFC-0013](../rfc/0013-trace-and-patterns.md) R5 and R6

**In short:** `trace` takes a declared `node_modules`, with the checks `callers` and `impact` apply. Per call, the checker
states which declarations of the repository a value of the receiver's type can bring, and the library code that runs when
it can bring none. The trace settles a call by that only where its own proofs leave a cut.

## Context

The typed bindings name the declaration a callee binds. In a structural language that is not what runs: a class of the
repository with the shape of a library's type fits it without naming it, so `reader.get()` on a library type may run the
repository's `get`. Reading the binding as proof would state a false fact; refusing it left every member call on a
library value a cut, a signal read (`this.id()`) included. A trace also asked the bindings only for the edges of the
index, never for the calls the index left without a target.

## Decision

1. A value has every required member of its declared type. A declaration of the repository can run under a member call
   only when what supplies it has every required member of the receiver's type, and is callable where that type is. What
   supplies a member: a class (its inherited members counted), an object literal (with what it spreads) and an object the
   member is written on. The rule needs no type argument, so it holds for generic classes.
2. A supplier no type check admits where it is used can run under any type: a class above it the checker cannot read, a
   class or literal a dependency-injection provider supplies, a literal merged by `Object.assign`, and every member of a
   source no configuration owns. The declaration the receiver's own type names is always one that can run, except one
   that holds a primitive, which is no function.
3. Suppliers are read over every program of the snapshot: a class of an application runs inside the library project that
   receives it, whose program does not hold it.
4. A call of a value whose library type requires more than a function has (a signal) runs that library's code, unless a
   supplier has all it requires. A plain function type proves nothing. A member the repository declares as a primitive
   and a call finds callable, with a signature of a library, is a value that library made of it (a form's field from its
   model): the library's code runs, unless a supplier gives that member a function.
5. The answer is `runs` on the typed binding (`TypedRuns`). A trace asks it last, for a call its body leaves as a cut:
   - no declaration and library code: an external call under its package or global, unless the repository replaces it;
   - one declaration and no library code: a step at it, which owes no dispatch, since the answer already counts overrides;
   - anything else keeps the cut.

   A call of a property that holds a library's value stays a step at the property, which states the library code it runs.
6. A value an assertion or an `any` puts under a type it does not have is outside what types prove, as in ADR-0136.
7. Two calls of one name in one chain that bind alike are one binding.
8. A kept answer checks each path a declared directory lacked by one listing of the directory that would hold it. A path
   it holds is read again only when its identity is another than the one it was last found the same under: where its
   links lead, device, inode, size and nanosecond mtime and ctime, equal before and after that reading. It is the rule,
   and the residual, of ADR-0030 decision 8.

## Consequences

- `callers`, `impact` and `importers` read the bindings as before; they gain decisions 7 and 8 and nothing of `runs`.
- A request that declares the directory pays the check of the kept answer, one status per path instead of one read and
  digest, and is computed again: `head-reading.ts` keeps no answer over a declared output.
- `--java-sources` stays refused on a trace.

## Not decided here

- A property that holds the function a factory returned.
- Keeping whole answers over a declared output, as for any other request (ADR-0151): the slot would name each output by
  the digest its check has just found valid, for every kind of output.
- The same answer for `callers` and `impact`, whose unresolved calls do not ask the checker.
