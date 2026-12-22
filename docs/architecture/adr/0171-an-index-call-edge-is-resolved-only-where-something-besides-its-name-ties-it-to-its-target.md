# ADR-0171: An index call edge is `resolved` only where something besides its name ties it to its target

- Status: Accepted, 2026-12-22, owner; amends decision 1 of
  [ADR-0089](0089-an-index-edge-the-receiver-reading-does-not-prove-is-judged-as-the-reference-at-its-place.md)
- Decision source: the owner, 2026-12-22: "las mejoras y correcciones hechas no deben ser parches puntuales, sino la
  corrección robusta del problema raíz" and "Sigue con todo el proceso de mejora", ordering the program whose census
  found these false callers.
- Related: [ADR-0036](0036-dependence-is-the-compile-time-binding.md),
  [ADR-0062](0062-java-names-and-receivers-resolve-under-the-repository-compiles-assumption.md),
  [ADR-0079](0079-an-unresolved-reference-is-attributed-by-its-receivers-type.md), [RFC-0010](../rfc/0010-impact-queries.md)

**In short:** the index matches a call to a declaration of its name. Such an edge is a `resolved` dependence when a
reading of the sources offers that declaration too, a `name-match` when none does, and no dependence when the type the
sources state for the receiver cannot have it.

## Context

ADR-0089 kept an edge, `resolved`, wherever the receiver reading named no method. That covers three situations it does
not tell apart: the receiver's type declares the target, nothing is known of the receiver, and the reading already
proves that the call runs something else (a member generated code or a proxy supplies, a member of an outside type). So
`vets.findAll()`, inherited from Spring Data, was a `resolved` caller of `OwnerResource.findAll`.

The 16,256 index call and construction edges of five Java repositories were compared with what `javac` binds. Of those
followed as `resolved` or `proven`, 111 were wrong, 33 of them constructions by a qualified name.

## Decision

1. **Evidence is stated, never assumed.** A kept call edge of a nominal language is `resolved` when the reading offers
   its target, among candidates that an answer names alike, or when a type the sources state for the receiver declares
   the target, itself or above it: the type written where a variable or a parameter is declared, the types a field's
   declaration names, the type a static call names, the types around a call on `this`, `super` or nothing.
   Otherwise it is a `name-match`, counted as a heuristic edge without a score (ADR-0036 decision 3).
2. **A stated type rules a target out.** When the receiver's stated type and every type above it declare no such member,
   the member comes from outside, so the call is no call of the target. This holds only where the file's scoping proves
   each type name, the sources place every supertype, and the target's class is not below the stated type.
3. **Generated code runs no written body.** A call the reading answers as generated or supplied is a call of its target
   only where decision 1 finds the target declared by the receiver's type, as a derived query of a repository interface
   is. A target with a body is none.
4. **A receiver of an outside type is no caller.** The language binds such a call outside the repository. Where the target
   may run under that type (ADR-0079 decision 5) the call is a `name-only` cut toward it, as it already is toward each
   other declaration of the name.
5. **`super.m()` runs a member with a body** (JLS 15.12.3), so an abstract candidate is none when another has one.
6. **A qualified type name names its declaration.** `new a.b.C()` whose scoping places `C` is read as the name alone is,
   and a construction that names a record's constructor with another number of arguments is not one of it.
7. **In a structural language**, a call of a class's or interface's member whose root nothing in the file binds
   (`globalThis.open(..)`) is a `name-match`, unless the member reading names the method.
8. A reading that proves nothing anywhere in the repository leaves its edges as they are: its cause is already a cut, and
   a mark on every edge would say nothing.
9. **The match is a property of the unproven call, read by the families that state a derivation.** `callers`, `impact` and
   the uses of an `outline` read it. `trace` and `importers` do not, and only decision 6 reaches them: a construction by a
   qualified name is a step into, and a user of, the class it names. `importers` states users without a derivation,
   so a name match would move a file from `users` to `unresolvedNamers`. Over 40 files of each of four Java
   repositories it would move six, five of them true users.

## Alternatives considered

- **A `name-only` cut instead of the edge.** Dropped for decision 1: on the five repositories 75 of the 93 edges left as a
  name match are true callers, most of them on a lambda's inferred parameter, and an answer that lists them with their
  derivation says more than a cut.
- **Mark every edge the reading does not prove.** Dropped: of 1,341 edges whose target the reading offers on a hierarchy
  open to outside types, one is wrong.

## Consequences

- On the five Java repositories, the wrong edges among the `resolved` and `proven` go from 111 to 1. No edge the compiler
  binds is lost; 75 right ones, 0.5 %, read `name-match`.
- An `outline` of a body states as unproved a use matched by name, and one the receiver's type rules out.
