import { isIgnoredEdge } from "../../domain/impact/edge-policy.ts";
import type { CodeGraphReader, GraphEdge, GraphNodeId } from "../../ports/code-graph.port.ts";

/**
 * The one reader of a store's edges for every family: an edge the policy ignores (`EDGE_POLICY.ignoredSynthesizers`), a
 * guess of the index ye-ast derives itself or reads from the sources, is none. Containment is never synthesized, so a
 * reader of it alone may ask the store.
 */
export function edgesInto(store: CodeGraphReader, targets: readonly GraphNodeId[], kinds?: readonly string[]): readonly GraphEdge[] {
  return store.incomingEdges(targets, kinds).filter((edge) => !isIgnoredEdge(edge));
}

export function edgesOutOf(store: CodeGraphReader, sources: readonly GraphNodeId[], kinds?: readonly string[]): readonly GraphEdge[] {
  return store.outgoingEdges(sources, kinds).filter((edge) => !isIgnoredEdge(edge));
}

/** The edges `edgesInto` leaves out, for a reader that states them as guesses. */
export function guessedEdgesInto(store: CodeGraphReader, targets: readonly GraphNodeId[]): readonly GraphEdge[] {
  return store.incomingEdges(targets).filter(isIgnoredEdge);
}
