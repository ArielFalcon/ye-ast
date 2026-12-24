# ADR-0180: a reference reaches only what its place may name

- Status: Accepted, 2026-12-24, owner; amends the edge table of [RFC-0010](../rfc/0010-impact-queries.md) and R1 of
  [RFC-0013](../rfc/0013-trace-and-patterns.md)
- Decision source: the owner, 2026-12-24: "Adelante como recomiendas", on correcting the false dependents a package
  segment makes; 2026-12-22: "las mejoras y correcciones hechas no deben ser parches puntuales, sino la corrección
  robusta del problema raíz".
- Related: [ADR-0036](0036-dependence-is-the-compile-time-binding.md),
  [ADR-0170](0170-an-index-call-edge-is-resolved-only-where-something-besides-its-name-ties-it-to-its-target.md)

**In short:** Java keeps the names of packages, types and methods apart: the place a name is written at says which of them
it can be. The index matches a reference by its spelling alone. A reference whose place cannot name its target is no use of
it, for every family.

## Context

`app.model.shipping.Parcel`, written as the type of a parameter, was a use of a method called `shipping`, stated as
`resolved` in an answer with status `complete`. Over the 8 sample repositories the index holds 50 references from Java code
into a method. 39 are method references (`X::m`, `X::new`); the other 11 are of three kinds:

| Written | Read as a use of | Count |
|---|---|---|
| a package segment of a qualified type name | a method of that name | 9 |
| a type (`static PaymentType fromString`) | the constructor of that type | 1 |
| a configuration key (`@Value("${db.password}")`) | a method `password` | 1 |

All 11 are in one repository, the one that spells qualified type names, but a false use is the first step of a walk: one
method went from 1 to 10 endpoints that reach it. The same names, where the index matched them to nothing, were cuts: the
method's answer was `partial` at places that cannot hold a use of it.

TypeScript has no such reference in the sample: a name in a type position is bound by the file's own scoping (ADR-0029).

## Decision

1. **The language pack states what the place of a reference may name** (`RootOrigin.names`), whether or not it settles where
   the name is rooted: `type`, a type or a package, where a type is written; `no-method`, elsewhere. It states nothing when a
   method reference of the same line names the target: the line and not the column decides, since a column the index
   counted otherwise would hide a use.
2. **`EdgeTargets` applies it, once for every family.** An edge into a declaration its place cannot name (`mayName`) moves to
   the declaration the root proves, as the type of a constructor's name, and is no dependence otherwise.
3. **An open reference follows the same rule**: it is no cut of a declaration its place cannot name. Where a type and its
   constructor share a file and a name, a place that may name the type keeps the cut, since a cut names both alike.
4. **A trace takes no step from it.** A name written in a type runs nothing, so it is no step, no outside call and no cut.

## Consequences

- Asked for the 47 methods those names spell or the index matched a reference to, 19 answers change: 10 lose false rows
  (36 dependents become 2, and 10 endpoints 1, for the worst) and 8 go from `partial` to `complete`. No row is added and
  no true one lost.
- The rule costs no reading: the place is judged in the parse that already roots the name.
- A pack that says nothing keeps every edge as before.

## Not decided here

- A name removed by a change: the removal does not state whether it was a method, so a package segment spelled as it may
  still be a `removed-declaration` cut.
