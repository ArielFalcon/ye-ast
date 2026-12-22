# ADR-0171: A call inside a function value belongs to the body that holds the value, and runs later, if at all

- Status: Accepted, 2026-12-22, owner
- Decision source: Owner, 2026-12-22: "las mejoras y correcciones hechas no deben ser parches puntuales, sino la corrección robusta del problema raíz" (improvements and corrections must not be local patches, but the robust correction of the root problem) and "Sigue con todo el proceso de mejora" (go on with the whole improvement process).
- Supersedes: [ADR-0056](0056-requests-in-listed-deferring-combinators-are-owned-deferred-effects.md) decisions 1 and 2 (a listed combinator owns the request, every other callback keeps its cut), and rule R8 of [RFC-0045](../rfc/0045-what-a-framework-invokes-is-declared-in-one-table-per-plugin.md).
- Related: [RFC-0013](../rfc/0013-trace-and-patterns.md) R8 and R12, [ADR-0041](0041-one-call-reconciliation-for-every-family.md), [ADR-0061](0061-a-trace-returns-the-links-of-requests-under-deferred-steps.md), [ADR-0093](0093-a-call-in-a-syntax-only-declaration-has-one-owner-in-the-inbound-walk.md)

**In short:** one rule says which body holds a call or a request written inside a nested function, and the walk, the
effects and the alignment of the index's records all read it. A call inside a function value is that body's, marked
`deferred`, whatever takes the value.

## Context

A function written inside a body is reached in one of two ways: a call or a reference the walk follows names it, or
something runs the value the body made. In the second case no step leads to it, so what it calls is known only from the
body that holds it. Three readers decided this apart:

| Reader | Rule it had | What was lost |
|---|---|---|
| The alignment of an indexed body's calls | gave the calls of a member of a literal back to the body, `deferred` | the mark, when the index had recorded the call; the calls nothing binds |
| The walk of a declaration only the syntax states | dropped what a nested declaration writes | every call inside `{ next, error }` of a store member, with no cut |
| The placing of effects | a site a nested declaration owns is nobody's; a site inside another function value is a cut unless a vocabulary lists the callee | the request inside `subscribe({ next })` under `complete`; the target of a request in `rxResource({ stream })` or a form's `action` |

The vocabulary of ADR-0056 decided nothing about the program: `deferred` states "runs later, if at all", which holds for
every function value, and the walk already said it of the calls beside the request.

## Decision

1. A place belongs to the innermost declaration around it. When that declaration is one only the syntax states, each body
   around it holds the place too, up to the innermost declaration the index holds (`holdersAt`): a member of a literal is
   a value of the body that builds the literal. A declaration of the index a call can name keeps its own calls.
2. A call, a request or a data operation a body holds through a function value is `deferred`: a step, a folded leaf and
   an effect alike, whether the index recorded the call or only the syntax states it.
3. A held call nothing binds is a cut at its place, like any other call. One that leaves the repository is not listed as
   an external call of an indexed body, as before: the body does not make it.
4. A request belongs to the innermost body among its holders that the walk expanded. No vocabulary of callees is read to
   place it, so the deferred-value reader and its port are removed.
5. `deferred` is measured from what a run of the declaration runs, never from the declaration's span. A declaration that
   holds a value runs that value when it is called, and what the value is comes from the syntax (`HeldValue`), not from the
   kind the index gives the declaration:
   - a function: its body, whose own function values run later;
   - what a library's call returns: the functions that call was handed (`computed`, `rxMethod`, `debounce`), whose bodies
     run with the call. A call of a member of that value runs the library's, and those functions later, if at all;
   - what a factory of the repository or another expression returned: a function the declaration does not show, so the step
     has a `function-value` cut.

   An accessor holds no value: reading it runs its body, and what is done with the value it returned is its reader's.
6. Building the object that holds the declaration runs its initializer and nothing of the function it holds: a member that
   is a function is no step of a construction, and the functions a library's call is handed there run later. A call of a
   library's value, or of a member of it, runs nothing of what built the value: the calls and requests its initializer
   writes outside every function value belong to the construction and are not shown under the call (`buildsValue`). A
   function what built it may have returned (`make()` in `debounce(make())`) is no longer shown, so the step has a
   `function-value` cut. A trace that builds a member and calls it states both runs, each with its marks, and an effect
   stands at the run that makes it.
7. An async function called where it is written runs as its body does; a generator runs when something reads it.
8. A client that needs only what executes filters on the mark, as ADR-0056 says.

## Consequences

- A request under an unlisted callback is an effect with its target and, with a workspace, a link marked `deferred`,
  instead of an `effect-unplaced` cut.
- Steps the index recorded inside a callback gain the `deferred` mark, and the links below them with it (ADR-0061).
- The `argument` rows of the framework tables (ADR-0137) lost their only reader and are removed, with the RxJS plugin,
  which held nothing else, and the `invocations` of the plugin port, which no plugin fills.

## Not decided here

- When a library runs a function it was handed: a call of the value the library made of it counts as running it, though a
  library may keep a result (`computed`) or wait (`debounce`).
- A nested function the index holds that a body only returns (`return go`) is not a step: the index records no reference
  for it.
