# ADR-0178: a dependent states every place it uses what was asked

- Status: Accepted, 2026-12-23, owner; amends "The answer" of [RFC-0010](../rfc/0010-impact-queries.md)
- Decision source: the owner, 2026-12-23: "haz lo que recomiendas"; 2026-12-22: "las mejoras y correcciones hechas no
  deben ser parches puntuales, sino la corrección robusta del problema raíz".
- Amended by: [ADR-0179](0179-a-walk-answers-with-the-direct-uses-first-and-counts-what-depends-on-them-in-both-modes.md), decision 6 (how the text states a use)
- Related: [ADR-0104](0104-a-dispatch-hop-follows-a-call-on-a-generic-receiver-unless-its-type-arguments-are-proven-different.md),
  [ADR-0176](0176-a-member-that-holds-a-value-is-asked-by-its-uses.md)

**In short:** a row of `callers` or `impact` explains itself by one dependence, `via`. The other places where that symbol
uses a declaration of the question are listed beside it, in `also`, so no use is lost behind the one that was chosen.

## Context

`via` is the last step of the surest path, and its `lines` are the places of one kind and one certainty. Two reductions
made it so: the callers of a symbol were kept as their strongest edge, and a dependent as its widest path. What lost
either comparison was left out of the fact, with no cut, while RFC-0010 promised every place:

- a method that calls the target twice, once on a receiver the sources prove and once on one the index resolved, showed one
  of the two calls;
- a method that calls the target on a less sure edge, and also depends on it through a surer path, showed the path and
  not its own calls;
- with two targets, a method that calls both showed one.

Asked for every place that calls a method, agents repeated the omission: 14 of 144 calls of one method, in every session.

## Decision

1. **`also` holds the other uses of what was asked**: every place where the reached symbol uses a seed, or a method that
   dispatch stands for a seed, that `via` does not state. They are grouped by declaration used, basis, derivation and
   confidence, in the shape of `via` with their own `confidence`. The field is absent when `via` states them all.
2. **`via`, `depth` and `confidence` keep their meaning.** The surest path still explains how sure the row is.
3. **The places come from the reader that lists them one by one** (`InboundOccurrences`), under the same corrections and
   the same dispatch rule as the walk, never from the edges the walk kept.
4. **Only what was asked is completed.** A symbol further away states one dependence on the step before it: the question
   that lists its places is the one that asks for that step.
5. **A change is not told what it touched.** In `impact`, a changed declaration does not state its uses of another changed
   one: the diff names both, and neither is reached. In `callers`, a target that uses another target states it, since who
   uses that one is the question.
6. **The text says `also uses`** with the lines, the kind and the certainty, in single and composed answers.

## Consequences

- A field is added; nothing stated before changes, so the schema keeps its version.
- An `impact` of a change that touches several declarations gets longer where one dependent uses more than one of them.
- A call of a method inside its own body is still not listed: the walk does not follow a symbol into itself.
