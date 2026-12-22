# ADR-0174: a contract is followed from its request, and the answer says where a consumer may still stand

- Status: Accepted, 2026-12-22, owner.
- Decision source: Owner, 2026-12-22: "las mejoras y correcciones hechas no deben ser parches puntuales, sino la corrección
  robusta del problema raíz" (improvements and corrections must not be spot patches but the robust correction of the root
  problem) and "Sigue con todo el proceso de mejora" (continue with the whole improvement process).
- Related: [RFC-0022](../rfc/0022-contract-change-consequences.md),
  [RFC-0023](../rfc/0023-consequences-surfaces.md), [ADR-0044](0044-one-implementation-closure-with-scoped-vetoes.md)
  decision 7, [ADR-0052](0052-request-knowledge-is-independent-of-enumeration-completeness.md),
  [ADR-0054](0054-a-stated-route-links-when-only-its-base-is-undecided.md).
- Amends [ADR-0050](0050-one-request-summary-per-declaration.md) decision 1 (where the container of a response is read),
  [RFC-0028](../rfc/0028-value-flow-through-wrappers.md) (the rows of a decided summary whose result is unknown or
  `none`), and, for `contract_consequences` alone,
  [ADR-0042](0042-completeness-is-relative-to-the-question.md) decisions 6 and 7.

## Context

In 60 sampled questions over four workspaces, 90 % of the answers added that any request of the workspace may use the
operation, though the requests in doubt state a method, a path after their base or both. A response whose request is
issued inside another function was lost at the call of that function: the summary of a function read only what its
`return` writes, so `return this.http.get(url).pipe(catchError(..))` was stated to return no body. A client method nobody
calls was an unknown flow. All 60 answers were `complete`, and each held at least one place it could not follow.

## Decision

1. **What a request states is compared with the operation.** A call site whose address is not fully decided is a possible
   consumer only of the operations its stated part can be, as RFC-0022 "Requests that cannot be the operation" sets out.
2. **The value starts at the request.** The carrier of a link whose call runs the request inside other functions starts at
   the call that issues it, entered through each call on the way, and returns to those very calls. The summary of a
   declaration states which request a call issues and how its own call observes the response; what the functions around the
   request do with the response is read by the walk, as everywhere else. A call that issues different requests stays a
   frontier.
3. **A method is the nearest declaration of the class's hierarchy**, for the walk as for the language: `this.convert(x)`
   enters the method a base class of the snapshot declares.
4. **Nobody calls it is a fact only where nothing says otherwise.** An index without a caller says what the index reads,
   not what the repositories write. The answer lists in `uncalled` a function the value ends at, for a response and for a
   request alike, when three things hold:
   - its name is written nowhere else in the text of the given repositories: any token of a script, any word of a
     template or of another text, tests and languages no reader covers included, comments apart. What holds no code a
     JavaScript engine runs (data, styles, prose, a JVM source) is not searched;
   - only a written call runs it. A function a module exports may be called by the convention of a loader, so it never
     qualifies. A method qualifies when it has no decorator and its class, and each class below it, has no type of a library
     above it, is never handed on as a value and is decorated, if at all, only as an injectable: a component, a directive
     or a pipe is called from templates and hosts;
   - no code reads an instance of its class by a computed key.

   Otherwise the place stays a frontier (`no-caller`) that names, once per file, where the name is written. A repository read
   live, a narrowed scope, a skipped entry or a budget leaves text unread, so it proves nothing. Residual: a key computed on a
   receiver whose class the code does not state.
5. **An answer that may hide a consumer is `partial`.** Each place a consumer may stand behind is a cut of the answer: a
   request that may be the operation and an unqualified link (`join-unsettled`), a response lost before its last use
   (`use-unproven`), one cut per place, so the status carries their count. They are frontiers of a walk in the sense of
   ADR-0042 decision 6, not items an extractor enumerated, and the unknown findings keep their evidence. What a producer
   writes and nobody could read leaves its verdict in review and hides no producer, and an operation no request calls or may
   call keeps its `no-call-site` item: neither cuts the answer.

## Consequences

- `complete` on a contract answer means that every request that may be the operation is linked and every response was
  followed to its uses. An answer that was `complete` with doubts is now `partial` with the same findings.
- The result shapes of `request-summaries.ts` beyond a request's own call have no reader left.
- The MCP reply names the `uncalled` functions beside "no findings", so an answer without uses says why. A composed
  answer (`ye_ast_compose`) has no part for them yet.
