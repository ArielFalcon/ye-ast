# ADR-0169: `importers` reads the edges by the shared policy and adds what the sources write

- Status: Accepted, 2026-12-22, owner.
- Decision source: Owner, 2026-12-22: "las mejoras y correcciones hechas no deben ser parches puntuales, sino la corrección
  robusta del problema raíz" (improvements and corrections must not be spot patches but the robust correction of the root
  problem) and "Sigue con todo el proceso de mejora" (continue with the whole improvement process).
- Related: [ADR-0014](0014-angular-and-spring-from-own-extractors.md) decision 1,
  [ADR-0036](0036-dependence-is-the-compile-time-binding.md), [ADR-0041](0041-one-call-reconciliation-for-every-family.md) U5,
  [RFC-0010](../rfc/0010-impact-queries.md).
- Amends RFC-0010: "the policy table does not apply" to `users`.

## Context

`importers` answered from the index's edges and the module statements. `callers` and `impact` read the same edges through
one policy (`edge-policy.ts`) and add what ye-ast reads of the sources itself (`RelationExtraction`). `importers` did
neither, so it stated as uses the edges the policy discards, and omitted the uses only the sources state. In eight sample
repositories, 18 of 320 answers listed a false user: an interface as a user of its implementation, or a component whose
element stands in an HTML comment.

## Decision

1. **One reading of an edge.** An edge the policy ignores (`isIgnoredEdge`) and a `navigates` edge make no user. An edge
   whose derivation the policy calls a name match (`followedEdge`) makes an unresolved namer, never a user.
2. **The relations of the sources are uses.** An injection or a template use makes its class's file a user, at the place
   that writes it. `advised-by` makes none: the pointcut selects a method that writes nothing of the aspect.
3. **An unread template keeps the index's guess as a guess.** Where the relations leave a component's own file with an
   unread relation, its synthesized template edges make a namer instead of nothing.

## Consequences

- A test that only requests a route of a controller by its URL is a namer of the controller's file, not a user.
- `callers`, `impact` and `importers` agree on what an edge is; a correction of the policy reaches the three.
