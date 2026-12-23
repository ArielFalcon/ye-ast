# ADR-0179: a walk answers with the direct uses first, and counts what depends on them in both modes

- Status: Accepted, 2026-12-23, owner; amends [ADR-0162](0162-details-is-a-superset-of-summary-a-bound-is-filled-in-role-order-and-page-alone-pages-the-primary-list.md)
  decisions 1 and 6, and [ADR-0178](0178-a-dependent-states-every-place-it-uses-what-was-asked.md) decision 6
- Decision source: the owner, 2026-12-23: "Haz las dos cosas que recomiendas", on the recommendation that who calls a
  declaration be answered by its direct uses, in one short reply.
- Related: [RFC-0041](../rfc/0041-presentation-model-for-mcp-answers.md) §3.5, §3.7, §3.10 and §3.11,
  [RFC-0010](../rfc/0010-impact-queries.md) "The answer"

**In short:** the reply of `callers` and `impact` first lists every place that uses what was asked. What depends on it only
through those is a second list, counted by level when it is long, in `details` as in `summary`. The fact says which
dependence is a use of what was asked, so no reader has to guess it from names.

## Context

Agents ask `callers` two questions: who uses this, and which entrypoints reach it. One list of impacted symbols answered the
first, and mixed the direct uses with every further dependent, their interfaces and their types.

- Agents asked for `details` in 65 of their 66 first calls about uses. `details` listed every level (ADR-0162 decision 1), so
  50 of the 80 `details` replies to such questions were larger than what the client accepts and ended in a file the agent then
  had to process. Their median was 80 KB; one held 991 rows for 76 direct users.
- Whether a row was a direct use had to be read from the name in its `via`. That name does not tell overloads apart, and a row
  reached through a surer path named another declaration.
- `no dependent recorded` was never printed for a declaration nobody uses, since its own row prevented it.

## Decision

1. **The fact marks a use of what was asked**: `via.asked` is present when `via` is a dependence on a seed or on a method
   dispatch stands for it. `also` holds only such uses, so it carries no mark. The walk decides it by the identity of the
   declaration, never by its name.
2. **The reply has three lists**, all of `value.symbols`: the declarations the walk starts from; the direct uses, with the
   number of places and, on each row, its lines first; and the further dependents, which reach what was asked through those or
   through the type that declares it. A type that only contains one of those rows depends on nothing by itself: it is in no
   list, and one line counts such types.
3. **Both modes count the upper tiers of a long answer list.** `details` adds the evidence of the rows, the cut places and the
   signatures, and no level that `summary` counts.
4. **A long list states no signatures** in `callers` and `impact`, but for overloads: past `LISTED_ITEMS` it is read for its
   places. Other families keep theirs.
5. **The primary list of a presentation may span several sections**, which `page` pages one after the other, so a client
   without access to the answer file still reads the further dependents. A page of the direct uses ends where a list the mode
   counts begins, whatever its limit, and names the cursor that opens it: agents ask for a page of 200 to be sure of the whole
   list they want, not to fill it with the next one.
6. **An answer without direct uses says so**: `no dependent recorded` when nothing depends on what was asked, and
   `no direct use recorded` when something does only through its type.

## Consequences

- A field is added to the fact and nothing it stated changes, so the schema keeps its version.
- Over 564 answers of the eight sample repositories the largest `details` reply goes from 818 KB to 97 KB, those above 50 KB
  from 17 to 3, and those with more than 25 direct users from 146 KB to 31 KB on average. A short answer keeps its size.
- A direct use states the confidence of that use. The surer path that also reaches its declaration is only in `answer.json`.
- A client that read every level from `details` pages the primary list or reads `answer.json`.
