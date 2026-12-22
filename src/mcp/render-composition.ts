import type { RenderDetail, ReplyParts } from "./presentation.ts";
import type { ComposeFull, ComposeReceipt, CompositionResult } from "./composition-contract.ts";
import { present } from "./presentation/families/compose.ts";
import { write } from "./presentation/writer.ts";

/** The action receipt: verification and complete safe repeat queries; findings and coverage belong to text. */
export function composeReceipt(result: CompositionResult, mode: "summary" | "details"): ComposeReceipt {
  return { kind: "composition-receipt", compositionSchema: 1, mode, verification: result.verification, requests: result.requests };
}

/** The full composition: every table once, `graph.sources` as the only source table, delivery sidecars when present. */
export function composeFull(result: CompositionResult): ComposeFull {
  return {
    kind: "composition", compositionSchema: 1, mode: "full", verification: result.verification, requests: result.requests,
    graph: result.graph, coverage: result.coverage, counts: result.counts, ...(result.delivery === undefined ? {} : { delivery: result.delivery }),
  };
}

export function renderComposition(result: CompositionResult, mode: RenderDetail): string {
  return mode === "full" ? renderFull(result) : write(present(result), mode).text;
}

export const compositionParts = (result: CompositionResult): ReplyParts => ({ presentation: present(result), guidance: [] });

// Full: navigation only.

/**
 * Counts, verification and one pointer per table; what each table means is the server instructions' job, not a manual
 * repeated in every answer.
 */
function renderFull(result: CompositionResult): string {
  const { graph, coverage, counts } = result;
  const tables = (["sources", "snapshots", "reads", "files", "anchors", "evidence", "parts", "entities", "bindings", "relations", "connections"] as const)
    .map((name) => `graph.${name} (${graph[name].length})`);
  return [
    `Composition full: ${counts.sources} sources, ${counts.reads} recorded reads (${coverage.reads.complete} complete, ${coverage.reads.partial} partial, ${coverage.reads.unknown} unknown), ${counts.unknownFindings} unknown findings, ${counts.unknownComponents} unknown components.`,
    ...(result.verification.status === "available" ? [] : [verificationLine(result)]),
    `Tables: ${tables.join(", ")}.`,
    `coverage.issues (${coverage.issues.length}), unknowns (${coverage.unknowns.length}), limits (${coverage.limits.length}); requests (${result.requests.length})${result.delivery === undefined ? "" : `; delivery (${result.delivery.length})`}.`,
  ].join("\n");
}


function verificationLine(result: CompositionResult): string {
  return result.verification.status === "available"
    ? "Verification: available at verification.identity in the result JSON; send every available requests[].query with it as expect to verify this set."
    : `Verification: unavailable (${result.verification.reason}); an expect cannot be checked.`;
}
