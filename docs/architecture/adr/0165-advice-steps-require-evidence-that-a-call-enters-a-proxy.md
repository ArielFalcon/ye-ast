# ADR-0165: Advice steps require evidence that a call enters a proxy

- Status: Accepted, 2026-12-01, owner.
- Decision source: Owner, 2026-12-01: "Exigir evidencia del proxy; cut si no se prueba" (require evidence of proxy entry;
  emit a cut when it is not proven).
- Related: [ADR-0138](0138-an-advice-a-read-pointcut-selects-is-a-trace-step-at-the-join-point-and-an-unreadable-one-is-a-cut.md)
  decision 4; [RFC-0045](../rfc/0045-what-a-framework-invokes-is-declared-in-one-table-per-plugin.md) R6.
- Supersedes only ADR-0138 decision 4's classification of entrypoint handlers and non-`this` calls as proxy entries.

## Context

A pointcut selecting a method does not prove that the receiver is a Spring proxy. A non-`this` call can use an object
created with `new` or an ordinary field. An entrypoint target likewise identifies a handler, not the instance through
which it is invoked. The current receiver and field-origin evidence proves a binding or type, but does not distinguish
an injected proxy from a constructed instance.

## Decision

1. A trace may assert an advice step only when evidence proves both pointcut selection and that this execution enters
   through a proxy. A bean annotation, a non-`this` receiver, or an entrypoint target alone does not prove proxy entry.
2. No current producer supplies that proof. For each readable advice whose pointcut selects or may select an entered
   method, record its place and the method anchor in the existing `advice-undecided` cut. An unreadable pointcut keeps
   its existing cut. Self-invocation is also undecided. Only a method an aspect may advise is cut: a pointcut is asked
   about the execution of that method, by RFC-0045 R4, and not about the types related to it.
3. Advice is not queried for a root that is not an entrypoint target, for a construction (the implicit one or a declared
   constructor) or for a declaration no language pack reads. A method without a body is a join point only when no class
   of the sources implements it. A dispatch child inherits its parent's entry classification; a dispatch read late
   remains unproven.
4. This delivery produces cuts and the existing `advised-by` reverse relations, not definite advice steps. A future
   producer may introduce a proxy-entry proof and its corresponding trace step under this decision; it must carry the
   proof to the join point. No new proxy analysis or inferred proof is introduced here.
5. The remaining rules of ADR-0138 are unchanged, including dispatch vetoes, reverse relations and the static trace's
   treatment of all branches. In particular, this decision does not choose between after-returning and after-throwing.

## Consequences

Traces do not assert advice bodies for receivers whose proxy entry is not proven. The `advice-undecided` cuts identify
what may run, so such traces are partial. Definite advice steps and their effects await evidence support; `callers` and
`impact` retain conservative advice dependencies.
