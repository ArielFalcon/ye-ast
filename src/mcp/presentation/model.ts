import type { SnapshotRef } from "../../core/domain/shared/fact.ts";

export type SectionRole = "answer" | "completeness" | "context";

export interface Place {
  repo?: string;
  path: string;
  /** Snapshot or query-context label when the same coordinate can belong to distinct origins. */
  origin?: string;
  line?: number;
  column?: number;
  endLine?: number;
  /** How an evidence place was found and how sure that is; printed only on an evidence place, never on a row's own. */
  via?: string;
  confidence?: number;
}

/** A name with its package, `org.springframework.context.annotation.Bean`. */
export interface QualifiedName { qualified: string }

/** Text that may name files, places in them or qualified names. Each is given as what it is, never as text: the writer decides how it is named. */
export type Words = string | readonly (string | Place | QualifiedName)[];

/** One stated fact about a row, printed in parentheses: depth, confidence, fan-in, via. */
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
  /**
   * The header of the declaration the row names, as its source writes it: `names` is what the label calls the
   * declaration, `label` the same label with the header in its place. No part of the key; the writer decides where it
   * prints.
   */
  signature?: { text: string; names: string; label: Words };
  qualifiers?: readonly Qualifier[];
  /** The places that prove the row beyond its own place. Printed in `details` for a row that is no `context`, and counted elsewhere. */
  evidence?: readonly Place[];
  /** Rows the fact contains: the calls of a trace step, the members of a declaration. */
  children?: readonly Row[];
  /** The children are the answer, so `summary` prints them too (trace steps, outline members). */
  childrenAreAnswer?: true;
  /** An entry of the section's list held under another one (a call of a step, a member of a declaration); a child without it is a part of its parent. */
  entry?: true;
  /**
   * The reply still says what the row states, or the row is background, so it is counted as `as` instead of printed, in
   * both modes or in the one named: under the row or the file it belongs to, and in the sum of its section. A row of the
   * section or a part of one, never an entry held under another.
   */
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
  /** What a row is, in the plural, where it is no item of the list `id` names; the count of the rows left out says it. */
  unit?: string;
  /**
   * When a row states the signature of its declaration beyond telling overloads apart: `always` where the rows are the
   * declarations asked for, `short-list` in the `details` of a list within the bound, since a longer one is read for its
   * places. By default, in `details`.
   */
  signatures?: "always" | "short-list";
  /** Part of the list `page` pages when no `select` is given: the primary sections of a presentation, one after the other. */
  primary?: true;
}

export interface Presentation {
  /** The completeness verdict lines, as `renderFactStatus` writes them. */
  status: readonly string[];
  /** One per repository read. */
  snapshots: readonly SnapshotRef[];
  /** Scope and change selection, only when the caller narrowed. */
  narrowing?: readonly string[];
  sections: readonly Section[];
  /** A step tied to a cut or gap of this answer and to the parameter or tool that lifts it. */
  next?: readonly { cause: string; step: string }[];
}
