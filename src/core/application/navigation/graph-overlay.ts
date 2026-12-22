import { compareText } from "../../domain/shared/code-node.ts";
import type { CodeGraphReader, GraphEdge, GraphNodeId, GraphSymbol, GraphUnresolvedReference } from "../../ports/code-graph.port.ts";
import { edgeKey } from "./edge-targets.ts";

/**
 * What the sources state beyond an index, as the index would hold it: plain data, so a read can keep it. `symbols` and
 * `edges` are added, an `amended` symbol stands for the index's own of its id, and `withoutEdges` and
 * `withoutReferences` name, by key, what the index holds and the sources state otherwise.
 */
export interface GraphOverlay {
  symbols: readonly GraphSymbol[];
  amended: readonly GraphSymbol[];
  edges: readonly GraphEdge[];
  withoutEdges: readonly string[];
  references: readonly GraphUnresolvedReference[];
  withoutReferences: readonly string[];
}

export const EMPTY_OVERLAY: GraphOverlay = { symbols: [], amended: [], edges: [], withoutEdges: [], references: [], withoutReferences: [] };

export const unresolvedKey = (reference: GraphUnresolvedReference): string => JSON.stringify([reference.from, reference.kind, reference.line, reference.column, reference.name]);

/** An edge as certain as the source that states it. */
export const statedEdge = (source: GraphNodeId, target: GraphNodeId, kind: string, line: number | null = null, column: number | null = null): GraphEdge => ({ source, target, kind, line, column, confidence: null, provenance: null, synthesizedBy: null, resolvedFrom: null });

const byPosition = (a: GraphSymbol, b: GraphSymbol): number => compareText(a.file, b.file) || a.startLine - b.startLine || a.endLine - b.endLine || compareText(a.qualifiedName, b.qualifiedName) || compareText(a.id, b.id);
const edgeOrder = (first: "source" | "target", last: "source" | "target") => (a: GraphEdge, b: GraphEdge): number =>
  compareText(a[first], b[first]) || compareText(a.kind, b.kind) || (a.line ?? -1) - (b.line ?? -1) || (a.column ?? -1) - (b.column ?? -1) || compareText(a[last], b[last]);
const byReference = (a: GraphUnresolvedReference, b: GraphUnresolvedReference): number => compareText(a.file, b.file) || a.line - b.line || a.column - b.column || compareText(a.name, b.name);

/** `store` with the overlay applied, every list in the order the store promises; `store` itself when the overlay states nothing. */
export function overlaid(store: CodeGraphReader, overlay: GraphOverlay): CodeGraphReader {
  if (Object.values(overlay).every((part: readonly unknown[]) => part.length === 0)) return store;
  const inFile = Map.groupBy(overlay.symbols, ({ file }) => file);
  const named = Map.groupBy(overlay.symbols, ({ name }) => name);
  const byId = new Map(overlay.symbols.map((symbol) => [symbol.id, symbol]));
  const amended = new Map(overlay.amended.map((symbol) => [symbol.id, symbol]));
  const bySource = Map.groupBy(overlay.edges, ({ source }) => source);
  const byTarget = Map.groupBy(overlay.edges, ({ target }) => target);
  const withoutEdges = new Set(overlay.withoutEdges);
  const withoutReferences = new Set(overlay.withoutReferences);
  const referencesIn = Map.groupBy(overlay.references, ({ file }) => file);
  const merged = <T>(held: readonly T[], added: readonly T[], order: (a: T, b: T) => number): readonly T[] => (added.length === 0 ? held : [...held, ...added].sort(order));
  const added = <K, T>(index: ReadonlyMap<K, readonly T[]>, keys: readonly K[]): T[] => [...new Set(keys)].flatMap((key) => index.get(key) ?? []);
  const symbols = (held: readonly GraphSymbol[], more: readonly GraphSymbol[]) => merged(amended.size === 0 ? held : held.map((symbol) => amended.get(symbol.id) ?? symbol), more, byPosition);
  const edges = (held: readonly GraphEdge[], more: readonly GraphEdge[], kinds: readonly string[] | undefined, order: (a: GraphEdge, b: GraphEdge) => number) =>
    merged(withoutEdges.size === 0 ? held : held.filter((edge) => !withoutEdges.has(edgeKey(edge))), more.filter(({ kind }) => kinds === undefined || kinds.includes(kind)), order);
  const incoming = edgeOrder("target", "source");
  const outgoing = edgeOrder("source", "target");
  return {
    versions: store.versions,
    symbolsInFiles: (files) => symbols(store.symbolsInFiles(files), added(inFile, files)),
    symbolsByIds: (ids) => symbols(store.symbolsByIds(ids), [...new Set(ids)].flatMap((id) => byId.get(id) ?? [])),
    declarationsNamed: (names) => symbols(store.declarationsNamed(names), added(named, names)),
    incomingEdges: (targets, kinds) => edges(store.incomingEdges(targets, kinds), added(byTarget, targets), kinds, incoming),
    outgoingEdges: (sources, kinds) => edges(store.outgoingEdges(sources, kinds), added(bySource, sources), kinds, outgoing),
    unresolvedReferences: (files) => merged(store.unresolvedReferences(files).filter((reference) => !withoutReferences.has(unresolvedKey(reference))), added(referencesIn, files), byReference),
    close: () => store.close(),
  };
}
