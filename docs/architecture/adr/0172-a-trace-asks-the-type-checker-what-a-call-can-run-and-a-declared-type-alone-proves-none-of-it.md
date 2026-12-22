# ADR-0172: A trace asks the type checker what a call can run, and a declared type alone proves none of it

- Status: Accepted, 2026-12-22, owner
- Decision source: Owner, 2026-12-22: "las mejoras y correcciones hechas no deben ser parches puntuales, sino la corrección robusta del problema raíz" (improvements and corrections must not be local patches, but the robust correction of the root problem) and "Sigue con todo el proceso de mejora" (go on with the whole improvement process).
- Amends: [ADR-0045](0045-one-assembly-line-for-the-snapshot-reading.md) decision 5 (a typed binding proves the dependence, never what runs) and the open question of [ADR-0037](0037-host-declared-build-outputs.md) on whether a trace may use one.
- Extended by: [ADR-0173](0173-a-template-call-is-typed-as-the-same-call-written-in-its-component.md) (the calls of a template).
- Related: [ADR-0079](0079-an-unresolved-reference-is-attributed-by-its-receivers-type.md) decision 7, [RFC-0044](../rfc/0044-one-receiver-typing-reading-for-typescript.md), [RFC-0013](../rfc/0013-trace-and-patterns.md) R5 and R6

**In short:** `trace` takes a declared `node_modules`, with the checks `callers` and `impact` apply. Per call, the checker
states what proves which code runs: the one declaration the receiver's own type states, or a library's own code. That no
other candidate was found proves nothing. The trace settles a call by such a proof only where its own proofs leave a cut.

## Context

The typed bindings name the declaration a callee binds. In a structural language that is not what runs: a class of the
repository with the shape of a library's type fits it without naming it, so `reader.get()` on a library type may run the
repository's `get`. Reading the binding as proof would state a false fact; refusing it left every member call on a
library value a cut, a signal read (`this.id()`) included. A trace also asked the bindings only for the edges of the
index, never for the calls the index left without a target.

## Decision

1. **A step** is stated at the one declaration with a body that the receiver's own type, a class or a literal of the
   repository, states for the member, inherited ones included, when all of these hold:
   - no other value can be the receiver: its type has a private, protected or `#` member, or a member under a symbol a
     package declares; or the receiver is `this`, a construction or a literal, read through constants and through fields
     nothing writes, or what a library's call hands back of one;
   - no source supplies the member to a value of that type: an override, or another class or literal of its shape;
   - no source writes the member, or members it does not name, on an object that may be the receiver.

   An interface, a structural type and a class any object of its shape can stand for state what a value has, not which
   declaration it runs: the call stays a cut that lists the candidates, one or many.
2. **A library's code** is stated when the repository supplies the member to no value of the receiver's type and one of
   these holds:
   - the library declares the member where it holds its code: a function, or a member of a class or of an interface that
     the value of its own name constructs or is (`Map`, `Array`);
   - only the library can make a value of the type: it has a private member of a library's class, or one under a symbol a
     package declares (a signal);
   - the library makes the receiver: it is what the library's call or construction returns, what a member of its code
     holds, or an argument it hands a function, each under a type of its own. A bare type parameter is what the library
     was given. The receiver is read through constants, fields nothing writes, and functions of the repository that return
     one value.

   A callee read through an accessor of the repository states no library code: the accessor runs too, and the library's
   code alone would hide it.

   The shape of a library's type proves nothing: a parameter typed as a library's interface is a cut.
3. **What supplies a member**: a class, with what it inherits; an object literal, with what it spreads; and an object the
   member is written on. A supplier is left out only when its type lacks a member the receiver's type requires, or cannot
   be called where that one can. That test needs no type argument, and the members every object or function has count as
   had. A member that holds data supplies none.
4. **A write** counts in every form the syntax has: an assignment, a destructuring, a key its type names or none names,
   the members `Object.assign` and `Object.defineProperty` take, and a decorated field, which whoever reads the decorator
   writes. One that names no member reaches every member of what it writes.
5. A supplier no type check admits where it is used can run under any type: a class above it the checker cannot read, a
   class or literal a dependency-injection provider supplies, a literal merged by `Object.assign`, and every member of a
   source no configuration owns. Suppliers and writes are read over every program of the snapshot: a class of an
   application runs inside the library project that receives it, whose program does not hold it.
6. **A call of a value** runs the library's code when the value is read, as in decision 2, to where the library makes it,
   whether its type is one only the library can make (a signal) or one any function fits (what a debounce returns). A
   value of unknown origin, as a parameter, is a cut whatever its type. A member the repository states as data and a call
   finds callable is the library's that made the object (a form's field from its model).
7. **What the library was handed** is stated with the value. Each declaration the value is read through says whether a
   function of the repository may be in what it is made of: in an argument, in the value whose method makes it, or in what
   a function of the repository returns. Data and what a library declares hold none.
8. The answer is `runs` on the typed binding (`TypedRuns`). A trace asks it last, for a call its body leaves as a cut:
   - library code is an external call under its package or global, unless the repository replaces it. A call of a value is
     a step at each declaration the value is read through, down to the one that has the library make it. A call of a member
     of a value that was handed a function is the external call and a step at that declaration, whose functions run later,
     if at all;
   - a step owes no dispatch, since the proof already excludes overrides;
   - anything else keeps the cut. So does a value handed a function at a declaration the trace cannot place.
9. **A trace holds every step it follows to what the sources write**, with or without an install. A member or a variable
   of a source's top level that something else writes is a step with a `function-value` cut whose cause is each write,
   `path:line reassignment`. A write on an object literal the source stores nothing else over reaches members of literals
   alone. One on an object the syntax does not type reaches every member of the name it states, and one that states no
   name there is left out: it says nothing of what it writes. An accessor is not replaced: a write of it runs its setter.
10. A value an assertion or an `any` puts under a type it does not have, and a write through an object whose type states
    no member, are outside what types prove, as in ADR-0136.
11. Two calls of one name in one chain that bind alike are one binding.
12. A kept answer checks each path a declared directory lacked by one listing of the directory that would hold it. A path
    it holds is read again only when its identity is another than the one it was last found the same under: where its
    links lead, device, inode, size and nanosecond mtime and ctime, equal before and after that reading. It is the rule,
    and the residual, of ADR-0030 decision 8.

## Consequences

- `callers`, `impact` and `importers` read the bindings as before; they gain decisions 11 and 12 and nothing of `runs`.
- A request that declares the directory pays the check of the kept answer, one status per path instead of one read and
  digest, and is computed again: `head-reading.ts` keeps no answer over a declared output.
- `--java-sources` stays refused on a trace.
- A call on a class without a private member, received as a parameter, is a cut where any object of its shape could be
  passed, though the repository holds one class of that shape.
- An MCP reply with calls open for want of library types says once, in a `next:` line, that `--node-modules` types them,
  unless the answer used an install or names one it left unused.

## Not decided here

- What the callers of a function pass it: a parameter is a value of unknown origin, whoever calls the function.
- The functions in a library's value of unknown origin (a parameter, an injected token) when a member of it is called: the
  call is the library's, and where the value was made states them.
- The written values of a field: a field written with a library's value is not read to it.
- Keeping whole answers over a declared output, as for any other request (ADR-0151): the slot would name each output by
  the digest its check has just found valid, for every kind of output.
- The same answer for `callers` and `impact`, whose unresolved calls do not ask the checker.
