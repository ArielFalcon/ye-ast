# ADR-0169: A qualified name is a use of the type it names

- Status: Accepted, 2026-12-22, owner; amends decision 5 of [ADR-0083](0083-the-reads-of-a-java-constant-are-read-from-the-sources.md)
- Decision source: the owner, 2026-12-22: "las mejoras y correcciones hechas no deben ser parches puntuales, sino la
  corrección robusta del problema raíz" and "Sigue con todo el proceso de mejora", ordering the program whose census
  found this omission.
- Related: [ADR-0017](0017-owner-of-a-member-expands-only-whole-type-edges.md),
  [ADR-0062](0062-java-names-and-receivers-resolve-under-the-repository-compiles-assumption.md), [RFC-0010](../rfc/0010-impact-queries.md)

**In short:** `X.m()`, `X.VALUE.name()` and `X::m` name `X`. In a nominal language the type depends on such places as on
any other use of it, read from the sources and bound by the language's scoping.

## Context

The index ends the edge of `Util.twice(1)` at the method, and holds nothing for `Kind.values()`, whose member no source
declares. ADR-0083 decision 5 reads a type's simple name from the sources only in annotations, on the premise that
elsewhere the index records the use; for the qualifier of a call it does not. A class used only through its static
members answered `complete` with nobody: 15 of 16 such classes in the census, in four of five Java repositories.

## Decision

1. From a type of a nominal language that is a seed or is reached whole, the walk follows every place that writes its
   simple name as the first name of a chain (`X.`, `X::`), when the file's scoping binds that name to the type
   (`rootBindings`). The use belongs to the innermost declaration that writes it: a method, a field, a constant or a type.
   A variable in scope hides a type of its name whatever its spelling (JLS 6.4.2): a local, a parameter, one a class body
   captures, a field declared or inherited, a constant a static import names. A type one on-demand import offers is the
   name's, since the repository compiles (ADR-0062).
2. Where the scoping leaves several types the name could be, the place is a `hidden-caller` cut at each of those, and at no
   other type of the name. So is a place the index holds no declaration around, as in the body of a record.
3. A place inside the type itself is no use of it. A name the reader finds no code at (a comment, a text) is none.
4. ADR-0017 stands. A type entered through a member follows no qualified use: a caller of one static member is not a
   dependent of the others.
5. The row is data, `EDGE_POLICY.qualifiedUses`. TypeScript needs none: its written uses (ADR-0085) already read every
   place that writes the name of a class or an enum.

## Alternatives considered

- **Seed the static members with their type.** Dropped: each member would open its own callers at depth zero, and a call
  of a member no source declares (`values()`, `valueOf(..)`) would still be missing.
- **Take the qualifier's text as the name.** Dropped: a homonym type of another package is written alike.

## Consequences

- `callers` and `impact` of utility classes and enums list who uses them. Compared with every use `javac` binds to a
  sample of types in four repositories, the omissions inside `complete` answers go from 81 to none, and no listed place
  is one the compiler does not bind.
