# RFC-0041: A presentation model for every MCP answer, so a reply is the facts asked and little else

- Status: Accepted, 2026-12-22; program approved by the owner on 2026-11-24 (S1 to S5 of `odd/tasks/answer-quality.md`)
- Built: every unit of §4 but U11 (the common prefix, W3), which is not built, by decision (open question 2)
- Related: [ADR-0160](../adr/0160-an-mcp-answer-is-written-by-one-writer-from-a-presentation-model-each-family-maps-its-fact-to.md),
  [ADR-0161](../adr/0161-the-mcp-reply-carries-a-compact-envelope-and-states-session-constants-once.md),
  [ADR-0162](../adr/0162-details-is-a-superset-of-summary-a-bound-is-filled-in-role-order-and-page-alone-pages-the-primary-list.md),
  [ADR-0163](../adr/0163-the-mcp-states-its-protocol-once-and-accepts-the-launch-repository-named-again.md),
  [ADR-0164](../adr/0164-a-declaration-carries-its-signature-as-a-fact.md) (all Accepted); ADR-0022, ADR-0051, ADR-0078,
  ADR-0109, ADR-0110, ADR-0113; RFC-0002, RFC-0005, RFC-0015, RFC-0017, RFC-0029, RFC-0030

**In short:** today each tool builds its reply as strings, so half of every reply is envelope, repeated paths and
instructions, and 40 % of the identities the engine found are not recognisable in the text. This RFC puts one neutral
**presentation model** between the fact and the text. Each family maps its fact to sections of rows by composition;
one writer owns every cross-cutting rule (a path once, no restated evidence, counted elisions, the envelope, the byte
bound, paging). `details` becomes a superset of `summary` by construction, the protocol is said once outside the
replies, and a declaration carries its signature as a core fact. No fact changes except that addition.

## 1. Target

Owner, 2026-11-24 (S1, S3, S5; original wording):

> "el objetivo es que al menos el 90% de la respuesta sea util, ya sea eliminando lo inutil, agregando info util que se
> desaprovecha o no se tiene hoy, restructurando lo que haga falta."

> "las soluciones a estos problemas se deben plantear de forma transversal, adaptable a cada herramienta mediante
> mecanismos de herencia o composicion segun mejor sea, pero no como parche ad-hoc para cada caso. Deben ser soluciones
> "de abajo hacia arriba" a nivel de arquitectura, eficientes y robustas."

> "Parte del proceso este es tambien reducir al maximo que se pueda el tamaño de las respuestas sin sacrificar calidad.
> buscar ese equilibrio."

Owner, 2026-12-22, on the recommendation to measure that share with completed oracles: "Acepto todas tus
recomendaciones" (I accept all your recommendations). The target is therefore: **at least 90 % of the text of a reply
states facts the question asks for, measured with completed oracles.** An oracle that leaves out facts the question
asks for counts them as waste, so the share is read only against one that lists them all.

- "Useful" is measured by metric v2 (task T1, built outside this repository): identities matched as tuples, a byte
  ledger with four accounts (needed, supporting, overhead, unneeded), and a recall floor.
- Facts do not change; their presentation does. Recall against `answer.json` must not drop (assumption A2).

## 2. Where the bytes go (measured 2026-11-24, `main` `c1091eb3c`)

Source: 127 successful replies of the evaluation `20261123T212628Z-final-latency` (76 `summary`, 51 `details`, ten
tools, five scenarios), classified byte by byte; the classes add up to each reply's size. The run, the scripts and the
full diagnosis stay outside the repository.

| Mechanism | Evidence | Share of reply bytes |
|---|---|---|
| M1. A fixed envelope closes every reply | `src/mcp/server.ts:49-54` appends `result JSON:` (mode, status and snapshot again, plus the request echoed as `recovery.query`); `answer-files.ts:64-67` prints the absolute folder and an inventory; `server.ts:559,566` a `repository root:` line; `presentation-context.ts:92-97` the same `declared scope:` in 121 of 127 replies | 14.8 % pooled; median 26 % of a `summary` reply |
| M2. No presentation model: a place is spelled in full on every row | `render.ts` (2,107 lines) and `render-composition.ts` (944) go from fact to text; `render.ts:62-64` and `presentation-context.ts:15-17` always print the whole path; about 30 local `size(a) < size(b)` choices; `render.ts:422-425` prints an `evidence:` line equal to the row's own handler place | repeated paths 17.8 %, restated evidence 5.8 % of `details`; 43 % of the median `entrypoints` details reply |
| M3. What is listed is decided per section by hand, never by the question | `render.ts:1448-1453` counts the workspace links while `1638-1666` list every place of an outward name, twice; `render.ts:1407-1408` omits the trace steps in `summary`; `render.ts:736-745` writes a count longer than the one path it hides | 38.7 % of `workspace` summary bytes are places after the third on a line; 81 % of its oracle identities are only in `answer.json` |
| M4. The two modes are not a hierarchy | `render.ts:708-730`: `details` keeps the nearest dependents and counts the rest. In `callers`, `summary` holds facts `details` lacks in 10 of 11 pairs and is larger in 9; `importers` and `outline` print the same facts in both modes. Agents asked for `details` in 121 of 133 calls | 7 % of `summary` bytes point to the other mode |
| M5. The selection and replay protocol is paid everywhere and hardly used | `select`, `page`, `expect`, `replay`, `answerBytes`, `budget` are 10,105 of the 35,454 bytes of tools/list; lookup lines and selector JSON are 14 % of `callers` and 25 % of `impact` replies. In 133 agent calls: `select` 3 (1 success), `expect` and `replay` 0. 14 of 28 invalid calls are `page` without `select` (`evidence-schema.ts:118`); 8 name the launch repository again (`workspace-plan.ts:173-181`) | guidance 6.9 % pooled |
| M6. Coordinates only | `outline-fact.ts:4-14` holds kind, name and span: three `fetchBagRelationships [method]` rows cannot be told apart. `render.ts:1265-1275` returns a reading plan; in the trace task the four MCP sessions read 15 to 17 files after the answer | not a byte share: missing facts |

Facts, cuts and status are 46.2 % of `summary` bytes and 50.6 % of `details` bytes. The engine holds about 95 % of the
oracle identities; the text shows 49 % (`summary`) to 57 % (`details`) in a recognisable form.

What is not the problem: the facts. Replies are byte-identical between the two engines of the run and between
repetitions, and citations are 98 to 100 % valid.

## 3. Design

### 3.1 Shape: three layers, bottom-up

```
core fact (unchanged)            Fact<V>                      src/core
  │  one mapper per family (pure, no text)
  ▼
presentation model               Presentation = sections of rows   src/mcp/presentation/model.ts
  │  one writer for every family
  ▼
reply                            envelope + text + _meta      src/mcp/presentation/writer.ts, envelope.ts
```

Placement (AGENTS.md placement rule): the model and the writer shape an answer for one entrypoint, so they live in
`src/mcp` (question 7). They decide no fact. The signature of §3.9 decides a fact about code, so it lives in the core
(questions 3 and 6). The CLI prints the fact as JSON and does not use the model; if a second entrypoint ever needs it,
the model moves to a place both may import, with its own decision.

### 3.2 The model

```ts
// src/mcp/presentation/model.ts: types only, no behaviour, no text beyond labels.
export type SectionRole = "answer" | "completeness" | "context";

export interface Place { repo?: string; path: string; line?: number; column?: number; endLine?: number; origin?: string }

/** A name with its package, `org.springframework.context.annotation.Bean`. */
export interface QualifiedName { qualified: string }

/** Text that may name files, places in them or qualified names. Each is given as what it is, never as text: the writer decides how it is named. */
export type Words = string | readonly (string | Place | QualifiedName)[];

/** One stated fact about the row, printed in parentheses: depth, confidence, fan-in, via. */
export interface Qualifier { name: string; value?: Words }

export interface Row {
  /** The identity of the fact the row states; never printed. Unique within its section. */
  key: string;
  /** The zero-based position of the fact in its `answer.json` list, printed as `n. ` where a selection or another row addresses it. */
  number?: number;
  /** Where the fact is. Absent for a fact with no place (a count, a name). */
  place?: Place;
  /** What the fact is: `http-route GET /api/x`, `save [method]`. Empty where the place alone is the fact. */
  label: Words;
  /** The header of the declaration the row names (§3.10): what the label calls it, and the label with the header in that place. No part of the key. */
  signature?: { text: string; names: string; label: Words };
  qualifiers?: readonly Qualifier[];
  /** The places that prove the row beyond its own place. Printed in `details` only. */
  evidence?: readonly Place[];
  /** Rows the fact contains: the calls of a trace step, the members of a declaration. */
  children?: readonly Row[];
  /** An entry of the section's list held under another one (a call of a step, a member of a declaration). */
  entry?: true;
  /** The reply still says what the row states, or the row is background: it is counted as `as`, in both modes or in the one named. */
  counted?: { as: string; in?: "summary" };
  /** 0: asked directly (a direct dependent, a link). 1 and above: reached through tier 0. Default 0. */
  tier?: number;
}

export interface Section {
  /** Stable name, also the member of `answer.json` the rows come from (`value.symbols`). */
  id: string;
  title: string;
  role: SectionRole;
  layout: "by-file" | "list" | "tree";
  rows: readonly Row[];
  /** What a row is, in the plural, where it is no item of the list `id` names. */
  unit?: string;
  /** The rows are the declarations asked for, so both modes print their signatures. */
  signatures?: true;
  /** The one section `page` pages when no `select` is given. At most one per presentation. */
  primary?: true;
}

export interface Presentation {
  status: StatusLine;                    // the completeness verdict, from renderFactStatus's inputs
  snapshots: readonly SnapshotRef[];     // one per repository read
  narrowing?: readonly string[];         // scope and change selection, only when the caller narrowed
  sections: readonly Section[];
  /** A step tied to a cut or gap of this answer and to the parameter or tool that lifts it. */
  next?: readonly { cause: string; step: string }[];
}
```

A place's optional `origin` names its snapshot or query context when needed to distinguish otherwise equal coordinates;
`column` distinguishes exact call sites from line-only places. Both participate in writer identity and grouping, while
the printed citation remains contiguous as `path:line[:column]`.

Rules of the model:

1. **A row is a fact, once.** A fact appears as one row of one section. A second place that needs it refers to its
   label; the writer never prints a fact twice.
2. **Keys come from the fact's own identity**: repository, path, line and symbol for a declaration; kind and name for
   an entrypoint; the two ends for a link; kind and place for a cut. Never an index-internal id, never a position in a
   list. Keys serve the tests of §5, the paging cursor and metric v2 (each printed row is attributable to one fact).
3. **The model has no mode.** A mapper builds the same presentation for `summary` and `details`; the writer decides
   what each mode prints (§3.5). A mapper that branches on the mode is a defect.
4. **Roles.** `answer`: the rows the tool's question asks for. `completeness`: cuts and unknowns that bound an answer
   row. `context`: what helps read the answer and was not asked (outward names behind a link, a base path). What the
   request said is not a section: the target that selected the steps of a trace, and the reading plan over them, stay in
   `answer.json` alone. A row another section states keeps its section, which counts it (§3.11).
5. **Evidence is a place, not prose.** A reason travels as a qualifier.
6. **An entry is not a part.** A child that is itself an item of the section's list (a call of a step, a member of a
   declaration) sets `entry`; any other child is a part of its parent (the handler of a link, the options of a
   decision) and is printed with it.

### 3.3 How a family adapts: composition

Each family provides one pure function and nothing else:

```ts
// src/mcp/presentation/families/<family>.ts
export function present(fact: Fact<V>): Presentation;
```

It composes shared **row builders** (`src/mcp/presentation/rows.ts`), one per kind of thing the facts already share:

| Builder | Input type (unchanged core types) | Used by |
|---|---|---|
| `declarationRow` | `Seed`, `ImpactedSymbol`, `OutlineDeclaration`, `TraceStep` | callers, impact, outline, trace, compose |
| `entrypointRow` | `Finding<Entrypoint>`, `ReachedEntrypoint` | entrypoints, callers, impact, trace roots |
| `linkRow`, `callSiteRow` | `Link`, `UnlinkedCallSite`, `UnresolvedCallSite` | workspace, trace, impact (workspace), contract_consequences |
| `cutSection` | `Cut[]` | every family |
| `nameRow` | `OutwardName`, decisions | workspace, decisions |

**Why composition and not inheritance.** The families do not share a skeleton: `trace` is a tree, `workspace` is five
lists over several repositories, `outline` is a containment tree per file, `compose` nests other answers. A base
renderer with overridable steps would need a hook per difference and would bring back per-family text through the
overrides. What the families share is smaller and exact: the kinds of row and the rules of writing. So the shared
parts are functions a mapper calls (row builders) and one function that calls no family (the writer). The only shared
base is data: the `Presentation` type. A new family, or a new section of an old one, gets every rule by producing
rows.

**No family writes text.** After migration a family file imports no string-joining helper and returns no string. An
arch rule holds it: `src/mcp/presentation/families/**` may import `model.ts`, `rows.ts`, `file-names.ts` (to compare two
texts, whose files stay places) and core types, never `writer.ts`.

`compose` maps its canonical normalized graph directly to rows, using the shared row builders where applicable. Its
connections and attestations become rows whose evidence is shared, which rule W4 below states once. Owner decision,
2026-12-01: map the graph directly and keep the public full contract unchanged.

A composition is worth its call when it says less than the separate replies, so the mapper prints what sources say
together and leaves each fact one place (built after U15; a test holds that `details` of overlapping queries is not
larger than the separate `details` replies):

| Fact | Where it is printed |
|---|---|
| A seed, a reach, a trace step, a changed entrypoint | Under the declaration it is about, whose name it does not repeat; a reach names the declarations it starts from |
| An entrypoint one source states | On the row of the entrypoint, with its base path, guards and evidence; several sources, one row each under it |
| A relation or connection that rests on one source | In the rows of that source; the status counts them. An import, a use, an unresolved name and a workspace link have no other row, so they stay |
| A dependence two sources attest | One relation with its reads, its confidence and its sites; the reach rows point at it (`via L14`) |
| What each source was asked, the clone of each repository, the reading plan of a trace | In `answer.json`; a reply counts the clones. Only a selection of changed paths stays, since it bounds the answer |
| A requested target | On its declaration, which is a subject; its row says no more |
| An issue of the merge (an endpoint left unresolved, two snapshots) | Counted by kind |
| The repository of a place | In the snapshots when the composition holds one repository |
| The cost of a walk, an impact with nothing to compare | In `answer.json` (§3.11) |
| The signature of a declaration | In `outline` and in `answer.json`; a composition names a declaration by its symbol and span |

### 3.4 The writer and the rules it owns

`write(presentation, mode, options?) -> { text, printed, elided }` in `src/mcp/presentation/writer.ts`, and
`writeWithin(presentation, mode, bound, options?)` for a byte bound (§3.6), which answers nothing when the bound holds
no answer. The options carry the page (§3.7) and the function that issues its cursor. Both are pure functions of their
arguments.

| Rule | Statement | Algorithm, cost |
|---|---|---|
| W1 Section order | Status and snapshot lines, then `answer` sections, then `completeness`, then `context`, each group in mapper order | Stable partition, O(sections) |
| W2 Path once | In a `by-file` section rows are grouped by (repository, path) in order of first appearance; the path is a group header and a row prints its span and label. Any other place, a row's in the `list` and `tree` layouts, one in another file than its group's or an evidence place, prints as `:line` only when its file is the last one the text named, and with its file otherwise (W10); a place without a line always names its file. A file a label or a qualifier names counts as named. So a place always resolves against the text above it | One pass with a map from path to group and the file last named, in the order the text is read, O(rows + evidence) |
| W3 Common prefix (not built, by decision: it saves 2.0 % of the bytes where W10 saves 14.2 %, and both ask the reader to join a path) | When a section has two or more groups and their paths share whole leading directories, the section title states `under <prefix>/` and group headers are relative to it | Longest common prefix over the group paths, cut at the last `/`; O(total path length) |
| W4 Evidence that says nothing new | An evidence place equal to the row's own place is not printed. Places of one file found the same way print together (`:3,8 via x`). A row whose evidence is the list the section printed last says `evidence: as above`, when that is shorter: every row states its own evidence | Canonical place comparison with the last list, O(evidence) |
| W5 Shared qualifiers | A qualifier with the same value on every row of a group (or of the section) is printed once on the group header (or the title), as `(each depth 1, typed)`, and not on the rows, when that is shorter. Every row counts, nested entries and the rows W6 leaves out included, so the shared statement is true of each | Count values per group, compare bytes with names as short as they end up; O(rows × qualifiers) |
| W6 One form of elision | No row leaves a reply without a count, in the sum of its section's title and in a count line. Rows left out are stated as `+N more (<breakdown>): answer.json <section id>`, with what they are where a row is no item of that list (`+46 more related files`: `Section.unit`), and a counted row (§3.11) as `+N <what it is>`. A count stands under what its rows belong to when the reply prints that: the row they are parts of (a step, a subject) or the header of their file; on the section's line otherwise. The first count of a section names its list, and the others do not repeat it. On a page, the counted rows of a file go with its first entry, and the page's last line counts the ones after it, so each is stated once over the pages. When a cursor exists the last line adds `page.limit <n>, page.cursor <cursor>`, the two values the next call passes. A count line is used only when it is shorter than the lines it replaces (RFC-0017 rule 1); otherwise the rows are printed | The writer renders both candidates of the section and keeps the shorter; the place of a counted row is the position of the first entry of its file; O(rows) |
| W7 Order | Rows keep the mapper's order, which is the fact's sorted order. Grouping is stable. Nothing is ordered by size or by a hash | — |
| W8 Indentation, spans | Two spaces per level; a tree deeper than its content needs is not padded. A span of one line is that line (`54`, never `54-54`) | — |
| W9 One line per line | A value never writes a line: every control character it holds (C0, DEL, C1, U+2028, U+2029) and every bidirectional control (U+202A to U+202E, U+2066 to U+2069) prints as its escape, `\n` or `\u2028`. Bytes are counted after it; `answer.json` holds the value | `lineOf` (`reply-text.ts`) is the only way to a `ReplyText`, the type every tool result and every fault is built from; O(bytes) |
| W10 A file in full once | The first time a reply names a file it does so in full; afterwards by `…/` and the shortest end of its path, at whole folders, that no other file of the reply has (`…/OwnerRestControllerV1.java:89-97`), with its repository where that tells two files apart in fewer bytes or at all, and in full where that is no longer. A reply over one repository, which its `snapshot:` line names, states it on a file only where another repository has the same path. A reply knows its own files and not the snapshot's, so an end that is unique in it may be the path of another file: `…/` opens every shortened name, any other name is a path, and a call that receives a shortened name answers a fault that lists the snapshot paths with that end. The contract that names a callback or a listener is shortened the same way, at its dots (`….Bean`). Each reply stands alone: on every page and under a bound the first mention is in full | `file-names.ts`: the lines are built with files as places and named last, over the files the lines hold, from the top; O(total path length). A section or a row is weighed with short names, and the first mentions are added to the whole, so a size does not depend on the order sections are filled in |

Total cost is linear in the rows plus the path bytes of the answer. Rendering is 3 to 58 ms per call today
(RFC-0040 §2) and stays in that range.

Determinism: identical presentation, mode, bound and page give identical bytes. The writer reads no clock, no
environment and no map iteration order other than insertion.

**Risk the evaluation must check.** W2 is the layout `callers`, `outline` and `importers` already use
(`render.ts:564-584`), and agents cite from it correctly. W10 asks the reader to join a short name with the full path
above it, and `…/` tells it which names need that: it stays only if citation validity holds (§6).

### 3.5 Modes: `details` is a superset of `summary`

One presentation, two readings of it:

| | `summary` | `details` |
|---|---|---|
| `answer` rows, tier 0 | all | all |
| `answer` rows, tier 1 and above | all when the section has at most `LISTED_ITEMS` rows; otherwise counted by tier (W6) | as in `summary` ([ADR-0179](../adr/0179-a-walk-answers-with-the-direct-uses-first-and-counts-what-depends-on-them-in-both-modes.md)) |
| Row evidence | counted on the row (`43 places`) when there is more than the row's own place | listed, by file (W2, W4); of a `context` row, counted as in `summary` |
| Counted rows (§3.11) | counted by what they are, `+42 dependency: answer.json <section id>` | the same, but for the kinds only `summary` counts |
| `completeness` | one line per cut kind and cause, with counts | each cut with its places |
| `context` | rows up to `LISTED_ITEMS` per section, then W6 | all |
| Children | printed where the family marks them as the answer (trace steps, outline members) | all |

Consequences that follow by construction, not by per-family care:

- Every row key printed in `summary` is printed in `details` (a test holds it for every family, §5).
- Where a family has no evidence, no upper tiers and no long context (`importers`, `outline`), the two modes produce
  the same bytes. The parameter stays in the schema for uniformity and the reply says nothing about it.
- No reply points to the other mode. The only pointer is the W6 line, to `answer.json` or to the next page.
- `LISTED_ITEMS` (`render-budget.ts:9`) keeps its value and its meaning (a presentation bound of the summary). It no
  longer hides tier-0 answer rows: the links of a workspace and the steps of a trace are tier 0.

What `summary` lists is always the start of one reading order: the tiers in order, and within a tier the rows as the
layout prints them, so a file is listed whole before the next one starts.

No new constant is introduced. A caller that wants less states it with `page.limit` or `answerBytes`.

Settled in U3 (`entrypoints`) and U12: a row a selection or another row addresses carries `number`, its zero-based
position in its `answer.json` list, printed as `3. ` wherever the row sits, so the number is the `findingIndex` or the
`cutIndex`. An origin names its seed, or its file for a module, and no number. Cuts are numbered in `details`; `summary` groups them by cause. A UI route's own guards are children (`details`) with a `guards n`
qualifier on the row, an unguarded route states nothing per row, and a base path is one `context` row per distinct
value (`routes n`, its evidence) that a route names as the child `base <row number>`, where there are several. An evidence place may carry `via`
and `confidence`, which the writer prints beside it (W4 then keeps a place equal to the row's own that adds them).

### 3.6 A byte bound is filled in role order

`answerBytes` (request or host) is today applied after rendering: the whole text, else the whole summary, else a
refusal (`render-budget.ts:28-35`). The writer instead fills the bound:

1. Reserve the envelope and one W6 line per non-empty section (or the section whole, when that is not longer).
2. Print the status and the completeness summary lines, a cause whose cuts stopped at more places than there are cuts
   with how many (`hidden-caller at 24 places`); in `details` the W6 line of a completeness section counts its
   cuts by cause.
3. Print the page asked for (§3.7), then the `answer` entries in reading order (§3.5), the tier 0 of every answer section first and then their upper
   tiers, until the next one would not fit; the remaining ones are counted (W6) and, when the section is the primary
   one, a cursor continues them. A cursor that would leave no room for a first entry is not printed: the list starts
   again with `page` alone.
4. With bytes left, print `completeness` places, the `next:` lines, then `context`, the same way.
5. When step 2 plus the reserves does not fit, refuse as today (`answer-over-bound`, ADR-0051 decision 3).

A fault under a bound that does not hold it keeps its kind and its next step, or its kind alone; `_meta` always carries
it whole.

A bound that holds the whole text changes nothing. The unit of the fill is the entry: a trace is cut between two steps, never
between a step and its leaves.

A bounded reply is a shorter projection with every omission counted, never a truncation, so ADR-0051 decision 3 holds.
It is deterministic for a given bound. Without a bound nothing is cut by size: the design pillar "signals, never size
thresholds" and the standing rule against default limits without measurements both hold.

### 3.7 `page` alone pages the primary list

- `page: { limit, cursor? }` without `select` pages the entries of the presentation's `primary` section, in reading
  order (§3.5), whatever their tier. On the first page (no `cursor`) the other sections print as in the requested
  mode. A page a cursor continues is only the continuation: the header, the rows of the page, and one W6 line for each
  other section, since the cursor asserts the result whose first reply gave them; what a byte bound left out of that
  first reply stays in `answer.json`. The section title states
  `rows <from>-<to> of <total>`, counted from one (`rows 0 of 0` for an empty list), and the W6 line the next cursor.
  A row keeps its number on every page, and an entry whose container is on an earlier page
  keeps its indentation. A container and its entries count one by one, so the steps of a trace with one root page.
- The cursor is the existing one (`evidence-cursor.ts`): result identity, digest of the selection (here the constant
  selection `primary`), limit and next offset; a changed result fails as today. It needs an available identity: an
  answer cut by a deadline, or whose context is not resolved or is redacted, still prints its page and counts the
  rest, without a cursor, and refuses one (`replay-unavailable`).
- The identity is the one of ADR-0022, computed for every read tool by the same function (`recovery.ts`). Only
  `entrypoints`, `callers` and `impact` publish it with a recipe, so `answer.json` does not change; the other six use
  it for the cursor alone.
- Under `answerBytes` a page is filled before the other sections; what does not fit starts the next page.
- Every family declares its primary list, one section or several that are paged one after the other, a page ending before a section the mode counts: entrypoints (findings), callers and impact (direct uses, then further dependents; with a workspace, those of the bound repository), importers
  (related files), outline (declarations of the requested files), trace (steps), workspace (links), decisions
  (decisions), contract_consequences (answers). `page` is accepted by the nine read tools.
- `select` with `page` keeps its meaning (ADR-0022 decision 6) for the three tools and the evidence kinds they have.

This removes the largest class of invalid calls: agents already send `page` this way.

### 3.8 The envelope: compact and session-aware

A reply is:

```
status: partial (cuts: 6 unresolved-link callee-unknown)
snapshot: application@6b000b5d23a36c45e01472471b84a44fa2464044
<sections>
answer: answers/trace/d5a31c1a40eb*/answer.json
```

| Part today | Where it goes | Why |
|---|---|---|
| `result JSON: {mode, status, snapshot, recovery}` | `_meta["ye-ast/result"]` on the reply and the same fields in `answer.json` (already there) | `mode`, `status` and `snapshot` are the first lines of the text; `recovery.query` is the request. A client that branches reads `_meta`; an agent that replays reads `answer.json` |
| `Recovery recipe and resultIdentity: ...` line | removed | It only pointed at the line above |
| `answer files: <absolute folder> — answer.json (...): <inventory>; summary.txt, details.txt` | one closing line `answer: answers/<tool>/<key>*/answer.json` (12 digits of the key; a shell completes `*`), relative to the cache root the instructions name once; the absolute folder stays in `_meta["ye-ast/answer-files"]`; the inventory is what the W6 lines already name | 350 bytes become about 100; no host path in the text |
| `no answer file written: <reason>` | unchanged (ADR-0113 decision 4) | It is a fact about this reply |
| `repository root: <id> -> <path>` | the instructions list every declared repository with its root; `answer.json` keeps `repositoryRoots`. A reply names the repositories neither the instructions nor the request placed (a persisted member) and points there: `repository roots of <ids>: answer.json repositoryRoots` | A session constant, and no reply prints a host path |
| `declared scope: languages ...; frameworks ...` | the instructions state it for the launch repository; a reply prints it only when it differs from that | Identical in 121 of 127 replies |
| `scope:`, `change:` | kept, shortened, only when the caller narrowed (`Presentation.narrowing`) | They bound the answer |
| `test dependents: excluded; ...` | the descriptions of `ye_ast_callers` and `ye_ast_impact` (the instructions already say it) | A property of the tool, not of the answer |
| `snapshot:` | kept, one line per repository read, full sha | RFC-0002: the snapshot is recorded in every answer; the sha is what a follow-up call passes |
| `merge base:` | kept on `impact` | Needed to read base-side lines |

With a byte bound the result fields are no longer duplicated into `structuredContent`; they are in `_meta` in both
cases. Selected replies (`select` + `page`) keep their own shape (ADR-0113 decision 7) and gain the same header and
closing line.

One function builds the envelope for every family (`src/mcp/presentation/envelope.ts`); `delivered` and the
`plainText` assembly of `server.ts:559-590` reduce to a call to it.

### 3.9 The protocol is said once, and inputs are tolerant

**Guidance leaves the replies.** Each class of line has one home:

| Line today | Home |
|---|---|
| `mode "details" lists ...`, `answer.json includes all` | gone: W6 is the only pointer |
| `Handler lookup: ...`, `lookup example: {json}`, `Cut lookup`, `Module lookup` | the description of `select` in the three tools that have it, with one example each |
| `[findingIndex n]`, `importers[n]` | a numbered row (`3.`) in `details` for a section a selection addresses; the description of `select` says the index is the row number |
| `Investigation guide: Repeat callers with repo ... and revision ...` | gone: it restates the request |
| `branches are not evaluated`, `A recorded origin is an association`, `Indices are zero-based` | the tool description or the instructions |
| `ye_ast_decisions lists the declarations that would resolve these gaps` | a `next:` line, only when this answer has such gaps |

A reply may carry `next:` lines only for a cut or gap of that answer, each naming the parameter or tool that lifts it,
once per distinct cause (`Presentation.next`). `presentation/next-steps.ts` is the only place that writes them, over
every fact an answer holds:

| Cause | Step names |
|---|---|
| A depth or hub cut at the very bound the request set | that `budget` field; an expansion budget is not named, because the cut does not say which walk spent it |
| A deadline, as a cut or as the reason of an unknown | a narrower scope or fewer targets |
| A one-implementation port that waits for a JDK | `--jdk` |
| A TypeScript or template call open for want of its library's types, when the answer used no install and names none it left unused | `--node-modules` |
| Names or gateways nothing given serves | `ye_ast_decisions` |
| No workspace declared (`workspace`, `decisions`, workspace reads) | the argument that declares it, or `ye-ast init --workspace` |

Built in U12: the header of a reply holds only verdicts and read context (status, evidence, snapshot, scope, change,
declared scope, build output, merge base, who declared the repositories, a stated absence), and a test over every
family holds it. The cuts of an `entrypoints` answer are two lists, `cuts` and `entrypoint cuts`, because a selection
addresses them by different owners. `answer.json` keeps its guide: it is read outside the session.

**Schema diet.** `$defs` and `$ref` do not help: a definition is local to one tool's schema, so `workspace` (one
schema in four tools, 3.7 KB) and `scope` (nine tools) cannot be shared across tools, and support for `$ref` in tool
schemas differs between clients (not verified on the harnesses in use). The alternative is flattening with the
mechanism that exists, `src/mcp/compact-schema.ts`:

| Change | Mechanism | Bytes of tools/list (estimate) |
|---|---|---|
| `select` published as an opaque object with a one-line shape and example; validation stays in zod | `withOpaque` | 5.0 KB to about 0.6 KB |
| `workspace`, `budget` and the items of compose `queries` published the same way | `withOpaque` | 8.7 KB to about 2 KB |
| Keywords that carry no information removed from the published schema: `maximum: 9007199254740991`, `minLength: 1` on identifiers, nested `additionalProperties: false` | a pruning pass beside `publishedField` | about 3 KB |
| `answerBytes` described as a ceiling: "Upper bound on the reply in bytes; a larger value adds nothing" | description | 23 of 133 calls sent it to get more |
| Instructions: the selection and answer-reading paragraphs shrink to what no description says; repository roots and the cache root are added | `instructionsFor` | 4.4 KB to about 3 KB |

Built in U13 (`compact-schema.ts`, `query-schema.ts`): one text per shape, derived from the zod object (`{path, id?,
live?: true}`), opens the description of an opaque field and answers a value of another shape, with the keys it does
not take. `replay` is opaque without an example, since it is only ever copied. The published schema no longer says
which owners a `workspace` admits in a selection; the server answers it. `tools/list` went from 37.8 KB (36.7 KB before
U12 moved the selection shapes into the descriptions) to 23.4 KB, and the instructions from 4.4 KB to 3.0 KB plus the
declared roots.

Target: tools/list from 35.4 KB to under 24 KB. The server keeps validating with the full zod schemas, so a wrong
shape is still a typed fault. The risk is that a model writes an opaque field wrong more often; these fields were used
in 5 of 133 calls, and the evaluation counts invalid calls per field (§6).

**Tolerant input: the launch repository named again.** In `workspace-plan.ts:173-181` an entry of `repos` whose id is
the launch repository's is a `duplicate-repository` fault. When that entry's root is the launch repository's root, it
is the same declaration and is merged into the launch member (its `revision`, when given, is the launch repository's
for the call; a top-level `revision` that differs is the existing conflict). An entry with the same id and another
root, and two entries of `repos` with one id, stay faults. This is a behaviour change under `src/core` and passes the
corpus gate (expected movement: none, since no corpus request repeats the launch repository).

### 3.10 The signature of a declaration is a fact

Decided under S4 (owner: "si entiendes que esto tiene alto ROI aplicalo"). It supersedes the clause "No tool reads
source text" of ADR-0078 and the refusals of RFC-0015 and RFC-0017 for this one item; see ADR-0164.

**What it is.** The header of a callable or type declaration as its language writes it, built from syntax parts, on
one line: kept modifiers (`static`, `abstract`, `async`, visibility), name, type parameters, parameters with their
types, return type, `extends`/`implements`, `throws`. It never contains a body, a default value, an initializer, a
decorator or annotation, or a comment. Absent means no reader produced one, never "no parameters".

**Who produces it.** The two readers that already walk each declaration's syntax and report its span:

| Language | Reader | Parts |
|---|---|---|
| TypeScript, JavaScript | `core/adapters/typescript/declared-member-names.adapter.ts` (compiler API, ADR-0008) | The node's modifiers, `name`, `typeParameters`, each parameter's name, `?` and type node text, the return type node text, heritage clauses |
| Java | `core/adapters/tree-sitter/java-member-names.adapter.ts` | The fields `modifiers` (keywords only), `type_parameters`, `type`, `name`, `parameters` (type and name of each formal parameter), `throws`; `superclass` and `interfaces` for a type |

Both return it as `signature?: string` on `DeclaredDeclaration` (`core/ports/declared-member-names.port.ts`). Whitespace
runs collapse to one space, so the value depends on the tokens only. A language with no reader has no signature; a
plugin that adds a language carries conformance fixtures for it (AGENTS.md testing rule 5).

The form of the parts:

- The declaration keyword (`class`, `function`, `record`) is not written, since the kind beside the name states it;
  `get` and `set` are, since the kind does not tell two accessors of one name apart.
- A class, an interface, a record (with its components), an enum, an annotation type and a type alias have one. The
  type an alias stands for is its body, so it is left out.
- A function value a TypeScript variable or property holds has the header of the function under the holder's name. A
  plain variable or field has none, and neither has a Java field that holds a lambda: its type says what it takes.
- A TypeScript parameter with a default is written as optional (`size?: number`), which is what it is to a caller; the
  default is left out.
- A value inside a header expression is written `...`: `extends Strategy(Base, { secret: "x" })` is
  `extends Strategy(Base, ...)`.
- A type and a function a class property holds are reported for their signature only: marked `placementOnly`, with no
  container, they neither add a declaration to the model nor place one. Such a type has kind `type`. A TypeScript
  class keeps its kind `class` and its placement.

**How it reaches a fact.** The declaration model (`core/application/navigation/declaration-model.ts`) joins each
signature to the declaration of its name the syntax writes at the same place, in a pass of its own: both start
together, or the index leaves out a leading part (`export`, a decorator, a variable's name) and both end together. The
kind the index gives never decides it, since an arrow a variable holds is a `function` there and one a class property
holds is a `method`. The pass places nothing. `ModelDeclaration` carries the `signature`, and the value types that name
a declaration gain it as an optional field: `OutlineDeclaration`, `ImpactedSymbol`, `Seed`, `Handler`, `TraceStep`.
One owner derives it (the reader); the use cases only carry it, through `core/application/navigation/signatures.ts`:

- `signaturesOf(model, declarations)` answers the signatures of the declarations an answer names, reading only their
  files. The outline takes them from the model it already lists.
- A handler is a place, not a graph symbol, and the entrypoint map opens no index. It is joined to the reader's own
  declarations by file, line and simple name, over the per-file facts the reader keeps; where several declarations
  match, or none, it has no signature. Its `symbol` stays qualified beside it.
- The handlers of the entrypoint map and of the entrypoints an impact answer reaches, adds or alters carry it. The
  handler of a removed entrypoint does not, since the base is not read for it, and neither do the handlers of links
  and of changed contracts.
- A signature describes a handler and is no part of its identity: no comparison of handlers reads it.
- The composition of answers (`compose`) does not carry it.
- An index that holds no node for a declaration, as for a Java `record`, leaves its signature out of the outline.

**Trust and redaction.** A signature is repository text read as data through the readers that already parse the
snapshot; nothing is run. It leaves the process inside the fact, through the same redaction the public fact already
passes (ADR-0110 decision 6). Building it from parts, without default values, literals of initializers or annotation
arguments, keeps free-form strings out of it; a literal type (`mode: "a" | "b"`) is type text and stays.

**Where it prints, and what it costs.** The signature replaces the bare name in the row label, it is not an extra
line:

| Place | `summary` | `details` |
|---|---|---|
| `outline` declarations | yes | yes |
| Rows whose name is ambiguous in their group (overloads) in any family | yes | yes |
| `callers`/`impact` symbols and the entrypoints they reach | no | yes, in a list of at most `LISTED_ITEMS` rows |
| Other entrypoint handlers, trace steps | no | yes |

Built in U17b: the mappers give a row both labels and the writer alone chooses. Names are ambiguous when one file holds
them, inside one section, at different lines. A qualified symbol stands where the signature has its last name (`public
Dto OwnerController.show(int id)`), so the symbol a selection or a follow-up call takes is still in the row; a name
that is not one word (`default`, `[Symbol.iterator]`) is written before the signature. A reply states a signature once,
at the first row it prints of that declaration (rule 1 of §3.2): the handler, the seed and the class of a symbol already
listed keep their bare names. An overload states it at every row. Without that rule the `details` of an impact of 200
symbols grew 19 %; with it, 14 %.

Cost: parameters and return type add about 30 to 50 bytes to a row that prints it. An outline of two files (25 rows)
grows by about 1 KB, less than the envelope and repeated context it loses (§4). It is kept only if the evaluation
shows reads after the answer fall (S4).

**Cited-line text is not added.** The text of a call line on trace steps and caller rows would add 60 to 80 bytes per
row (about 1.3 KB on a 19-step trace) for content the agent can read from the exact line the row already gives. Its
return is unproven; it is reconsidered only if reads do not fall after the signature (question 3).

### 3.11 The balance between size and quality (S5)

One rule decides what a reply prints and what stays in `answer.json`:

> A byte is printed when it states a fact the question asks for, once; or bounds such a fact (status, cuts); or is the
> one pointer to the rest. Everything else is in `answer.json`, in `_meta` or in what the session already said.

| Printed in the reply | Left to `answer.json` (counted when it is an omission) |
|---|---|
| Status and one line per cut kind | Cut places in `summary` |
| Every tier-0 answer row with its place and label | Rows beyond a caller's `page.limit` or `answerBytes` |
| Qualifiers that differ between rows | Qualifiers every row shares, said once |
| Evidence in `details`, by file | Evidence in `summary` (a count on the row) |
| The signature where §3.10 says | Recovery recipe, result identity, digests, indices |
| One closing pointer | The inventory of sections, the absolute folder |

Built in U15: `presentation/coverage.test.ts` walks every value of the facts of every family and fails when `details`
neither prints it nor has it on one of two lists, so a new field is a decision and not an omission. What the pass
found, on the real answers of one repository and on the fixtures:

| Family | Printed since U15, because the question asks for it |
|---|---|
| `contract_consequences` | The steps from the HTTP call to the use, the guards that make a use admit the change and the branches a producer writes under, as evidence that says what each place does; what the use does with the value; how the call was matched to the handler |
| `impact` | The handlers that serve an altered or removed operation of a contract; the candidates of a requested range that holds no code; the line of a class a provider may inject instead |
| `workspace` | The gateway prefixes in force, declared or inferred, as the workspace answers of `impact` already did |
| `entrypoints` | The settings each profile puts before the routes, where only their number was printed |
| `decisions` | What kind of outward name a repository gap is written as |
| `trace`, workspace calls | The exchange a message is published to |

| Left to `answer.json` | Why |
|---|---|
| Provenance: producer, engines, digests, trust, the reads behind a section | It identifies the run; the header prints the snapshot, the scope and the cuts |
| `cost`, `testDependents`, the access sources read and unread | A property of the walk or of the tool; the description states the last two |
| `via.derivation` of a dependence that is `proven` or `resolved` | The row marks the two that lower its value, `typed` and `name match` |
| The kind and last line of a declaration an import or a use reaches | Its place opens it; `outline` of that file gives both |
| The specifier of an import, of a module dependency | The target it resolves to is printed; an unresolved one prints the specifier |
| The external call that starts a longer one of the same chain, and the arguments that hold no string with a URL or a path | The engine records every call of `a.build().get().uri()` under its own name. A step states each chain once, whole, with the strings that say where a request goes and `…` for the other arguments: `client.build().get().uri("http://customers/owners/{id}", …).retrieve`. Two calls whose arguments differ are two chains, and those the step would write alike are one with their number (`Channels.of(…).open ×2`). A call whose group names its module stays beside an unnamed chain it starts, since only it says the module (`call-chains.ts`) |
| `oldContract`, `capability`, `delta` | The hypothesis, the operation and the rule on the same row state them |
| The surer path that also reaches a direct user, in `callers` and `impact` | Its own use answers the question, with its own confidence |
| The column of an issuing call | The line is printed |
| The targets of a trace and its reading plan | The request names the targets, the steps at the root of the tree are what they selected (a target that selected none is a row), and the ranges are the spans of the steps merged by file |

None of these is a row of a list, so none needs a count line: every list entry `details` leaves out is already counted.

A module both sides of a change reach is one row of `impact`: what the two sides state alike is said once, and what only
one states carries its side (`base depth 1, head depth 2`). A cut names a qualified symbol without the package the
folders of its file already spell (`PetDetails.java:43 PetDetailsBuilder.visits`).

A row is counted by what it is (`Row.counted`, W6) and not printed only when the reply still says what it states, or when
it is background to a row that is printed. An unknown is never covered by a neighbour that says something else, and a call
whose effect or destination is undecided is a row: an external call, a call site without a link, each call an inherited
gap leaves undecided. A part says only what the row it is under does not: the call of a gap leaves out its cause, in its
URL expression too, and the cause of an unknown entrypoint its declaration. The status of every family that asserts items states how many are unknown, cut or not:
`complete (3 undecided)`, `partial (cuts: 1 depth; 3 undecided)`. The same test holds one reason per kind:

| Counted, in both modes unless said | Why |
|---|---|
| An outward name of kind `dependency` in `workspace`, and the decision about one in `decisions` | A library is no repository to add, and the package manifest lists them; one a local repository serves is a row of `served by a local repository`. Hosts, prefixes, destinations, remotes and registries stay rows |
| The names no local repository serves in `impact` | The fact states them without their kind; a call site that sends to one is a row. In `workspace`, "unserved" is a qualifier of the name's own row |
| An unknown entrypoint whose handler has a known one of the kind it may be, or whose causes the row of the type that holds it states | Those rows say what it says; the status says how many are undecided. Any other unknown is a row, whatever else its file holds |
| A seed that is a declaration the walk starts from, and a modified module origin that is a changed path | Those rows state them. A changed path is always a row, since a file may head rows as a dependent alone |
| A class, component, interface or enum reached only because it contains a dependent, on a line of its own in `callers` and `impact` | It depends on nothing by itself; the dependent is a row of the same file, and where that file has two dependents of one name each keeps its type (`Orders.save`). A type reached any other way is a row |
| A contract difference of level `compatible` | It breaks no consumer, so no consequence follows from it |
| A class a provider may inject instead of the one a call was proven on, in `summary` only | It qualifies a dependence that is printed |
| The evidence of a `context` row | Background: its number is enough to weigh it |
| An issue of a composition | What the merge could not join; each source keeps its own rows |
| The clone of a repository a composition read | A host path |

Why this balance and not a smaller reply: the anatomy shows the waste is in bytes that state no fact (48 % of a
`summary` reply at the median), while the facts themselves are under-printed (49 % of identities recognisable). So the
program removes overhead and adds rows. Estimated result from the measured classes: `summary` median 3,485 to about
1,600 bytes before the added rows and signatures, about 2,000 with them; `details` 4,886 to about 2,400, about 3,000
with them; facts, cuts and status from 46 to 51 % of bytes to 85 to 90 %.

Metric v2 treats indentation and section titles (about 3 % of bytes) as part of the row they format.

## 4. Work units

Each unit is one behaviour with its tests and docs, about 400 authored lines, on its own branch, with `npm run check`.
A unit that changes `src/core` passes the corpus gate on the exact tree (ADR-0039). Effects are estimates from §2 and
are re-measured by the evaluation.

| Unit | Task | Scope | `src/core` | Expected effect |
|---|---|---|---|---|
| U1 | T3 | Model types, row builders for declarations and cuts, writer with W1, W2, W4, W6, W7, W8 and the two modes of §3.5; arch rule for `families/**`; no family uses it yet | no | none on replies |
| U2 | T3 | Envelope of §3.8 for every reply: header, closing line, `_meta["ye-ast/result"]`, instructions carry roots, cache root and declared scope | no | transport 14.8 % to about 2 to 3 %; about 800 bytes less per `summary` reply; no host path in the text |
| U3 | T3 | `entrypoints` on the model, and the reached-entrypoint rows `callers` and `impact` share | no | `entrypoints` details about 40 % smaller (restated evidence 26 %, repeated paths 18 %) |
| U4 | T3 | `callers` and `impact` (local and workspace): symbols with tiers, seeds, changed paths, cuts | no | `details` no longer smaller than `summary`; guidance of these families falls with U12 |
| U5 | T3 | `workspace` and `decisions`: links as tier-0 answer rows, outward names as context with evidence | no | `workspace` summary: links printed, 38.7 % of bytes of place lists gone; repeat share 27 to 35 % to under 5 % |
| U6 | T3 | `trace` (tree layout, steps as tier-0 answer), `outline`, `importers` | no | `trace` summary answers the call sequence; repeat 9 to 14 % to under 5 % |
| U7 | T3 | `contract_consequences` and `compose`; removal of the legacy text helpers of `render.ts` and `render-composition.ts` | no | repeat 10 to 23 % to under 5 %; `render.ts` reduced to mappers |
| U8 | T4 | Tiers, `LISTED_ITEMS` and W6 applied uniformly; the superset test over every family; W5 shared qualifiers | no | pointers to the other mode gone (about 3 % of `summary`); qualifier bytes down |
| U9 | T4 | Role-ordered fill of `answerBytes` (§3.6) replacing the wholesale fallback | no | a bounded reply keeps its answer rows; fewer `answer-over-bound` refusals |
| U10 | T4 | `page` alone pages the primary section, on the nine tools (§3.7) | no | 14 of 28 invalid calls gone |
| U11 | T4 | W3 common prefix. Not built, by decision of 2026-12-22 (open question 2) | no | measured by simulation: 2.0 % of the bytes |
| U12 | T5 | Guidance out of replies (§3.9 table), `next:` rule, numbered rows, descriptions and instructions rewritten | no | guidance 6.9 % to about 1 % |
| U13 | T5 | Schema diet: opaque fields, keyword pruning, `answerBytes` wording | no | tools/list 35.4 KB to under 24 KB |
| U14 | T5 | The launch repository named again in `repos` is the launch member | **yes, gate (expect none)** | 8 of 28 invalid calls gone |
| U15 | T6 | Facts already held printed as rows where a pointer stood: route guards, cut places in `details` | no | pointer lines gone; recall in the text up |
| U16 | T6 | `signature` on `DeclaredDeclaration`: TypeScript and Java readers, conformance fixtures | **yes, gate (expect none: no fact carries it yet)** | none on replies |
| U17 | T6 | `signature` on `ModelDeclaration` and the five value types, `signaturesOf`, printed per §3.10 | **yes, gate (expect outline, callers, impact, entrypoints, trace ±)** | overloads told apart; reads after a trace answer expected to fall |
| U18 | T6 | W10, and the counted rows and the sections left to `answer.json` of §3.11 | no | simulated on 115 replies: bytes −36.5 %, useful share 35.0 to 51.4 %, recall 91.8 to 91.7 % |

Order: U1, U2, then U3 to U7 in any order (disjoint families; U3 before U4 for the shared rows), then U8 to U10, U12
to U14 in any order, and U15 to U18. T7 evaluates after U7, after U14 and at the end.

During U3 to U7 a family is either wholly on the model or wholly legacy; the public renderer signature
(`ResponseRenderer`, `presentation.ts:18`) does not change, so `server.ts` does not know which.

## 5. Invariants held by tests during and after migration

| # | Invariant | Test |
|---|---|---|
| I1 | **No fact is lost.** For every fixture fact of a migrated family, each identity the legacy text of a mode states (route, `path:line`, declaration name with its file) is stated by the new text of that mode or counted by a W6 line of its section. The one allowed move is evidence from `summary` to `details` (§3.5), listed per family in the test | A token extractor in a `*.testing.ts` over the existing fixtures of `render.test.ts`, `impact-presentation.test.ts`, `workspace-presentation.test.ts`, `entrypoints-presentation.test.ts` |
| I2 | **`summary` is a subset of `details`**: the set of row keys the writer prints in `summary` is included in the set it prints in `details`, for every fixture and family | One parameterised test over the mappers |
| I3 | **Determinism**: writing the same presentation twice gives the same bytes; a presentation built from a fact with its lists in the same order gives the same bytes | Unit test of the writer; the evaluation's r1/r2 hash check |
| I4 | **Every row is a fact of the answer**: each row key resolves to an entry of the full projection (`answer.json`) of the same fact | A resolver per section id in a `*.testing.ts` |
| I5 | **Writer rules**: a path appears once per group (W2); no evidence equals its row's place (W4); a W6 line is never longer than what it replaces | Property-style tests over generated presentations with a fixed seed |
| I6 | **No family writes text** | The arch rule of §3.3 in `npm run arch:check` |
| I7 | **The core fact is untouched** by U1 to U13 and U15 | `npm run check`; the CLI and protocol outputs are not in the diff |

Committed tests never read the legacy renderer after its removal in U7: I1's expected tokens are frozen as fixtures at
the migration of each family.

## 6. What the evaluation must show

Same workload and oracles as the baseline run, technical track and agent track, with metric v2 (T1).

| After | Must move | Falsifies the design |
|---|---|---|
| U2 | Overhead account down by the transport share; recall unchanged | Agents open the answer folder less than today (14 of 40 sessions): the relative pointer is not followed |
| U7 | Useful share above 80 % in both modes; `details` median under 3 KB; recall in the text up from 0.49/0.57 toward the engine's 0.95 | Agent item recall or citation validity (0.98) falls: grouped paths are misread |
| U10, U14 | Invalid calls from 28 to under 8 | Invalid calls move to another shape |
| U13 | tools/list under 24 KB; invalid calls on opaque fields not above today's | A client rejects the published schema, or opaque fields are written wrong more often |
| U17 | Source reads after a trace answer from 15 to 17 toward under 6; tokens per session below the arm without the MCP | Reads do not fall: the cause is distrust of `partial`, and the lever is the cuts, not content. The signature then stays only for overloads |
| W10 | Repeated path bytes down; citation validity unchanged | Any drop in citation validity: a file is named in full again |
| End | Useful share at least 90 % (§1), measured with completed oracles, with recall not below the floor; median reply smaller than today in both modes (S5) | — |

## 7. Decisions

| # | Decision | ADR |
|---|---|---|
| D1 | One writer renders every MCP answer from a presentation model; each family maps its fact by composition and writes no text | ADR-0160 |
| D2 | The reply carries a compact envelope; session constants are stated once; result fields move to `_meta` and `answer.json` | ADR-0161 |
| D3 | `details` is a superset of `summary`; a byte bound is filled in role order; `page` alone pages the primary list | ADR-0162 |
| D4 | The protocol is stated once outside the replies; the published schemas are flattened; the launch repository named again is accepted | ADR-0163 |
| D5 | A declaration carries its signature as a fact; cited-line text is not added | ADR-0164 |

## Open questions

| # | Question | Recommendation |
|---|---|---|
| 1 | Is the closing pointer relative to a cache root named in the instructions, or the absolute `answer.json` path? | Relative. It removes the host path from every reply (and from agent answers) and saves about 100 bytes. Fall back to the absolute path alone, without inventory, if the evaluation after U2 shows fewer sessions opening the folder. |
| 2 | Does W3 (a common prefix stated once) ship? | No (decided 2026-12-22). Simulated on the 115 scored replies of an evaluation it saves 2.0 % of the bytes; the short names of W10 save 14.2 %, and both ask the reader to join a path. |
| 3 | Is the text of a cited line added on request? | No, not in this program. The row already gives the exact line; the cost is about 1.3 KB on a typical trace. Reopen only if U17's evaluation shows reads after the answer did not fall. |
| 4 | Do annotations and decorators of a declaration become a fact too (the outline oracle lists them)? | Not now. Their arguments are free-form literals, which the signature deliberately leaves out; decide with evidence of a need after U17, under ADR-0013. |
| 5 | Should `mode` disappear from `importers` and `outline`, where both modes are equal? | Keep it in the schema. One parameter with one meaning across ten tools costs 66 bytes per tool and removes a special case. |
| 6 | Is `answerBytes` renamed? | No. Reword its description as a ceiling. A rename is a second change for the same effect. |
| 7 | Do test dependents in `callers` and `impact`, non-code artifacts on a path, and the context-path mismatch of `contract_consequences` belong here? | No. They are coverage, not presentation (ADR-0013); they are listed in the diagnosis for their own decisions. |
