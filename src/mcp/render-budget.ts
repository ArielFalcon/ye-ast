import type { QueryFamily } from "../core/ports/evidence-composition.port.ts";

/**
 * The most entries a summary lists in a section before it counts the upper tiers or the rest of a context section. A
 * presentation bound of the driving adapter, never read by the core: it exceeds the largest importer answer of the
 * evaluation corpus (21 related files), so those answers are read in one call.
 */
export const LISTED_ITEMS = 25;

/** The arguments that make the answer of a tool smaller, named when a byte bound does not hold its status and counts. */
export const NARROWING: Readonly<Record<QueryFamily | "compose", readonly string[]>> = {
  entrypoints: ["scope"], impact: ["scope", "changed"],
  callers: ["scope", "targets"], importers: ["files"],
  outline: ["files", "focus"], trace: ["targets"],
  workspace: ["scope"], decisions: ["scope"],
  contract_consequences: ["scope"], compose: ["queries", "scope", "focus"],
};
