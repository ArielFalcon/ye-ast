import { CALL_EDGE_KINDS, EDGE_POLICY } from "../../domain/impact/edge-policy.ts";
import { declarationSpan, owningBody, type SourcePosition } from "../../domain/shared/owning-body.ts";
import type { CodeGraphReader, GraphEdge, GraphNodeId, GraphSymbol } from "../../ports/code-graph.port.ts";
import type { DeclaredDeclaration } from "../../ports/declared-member-names.port.ts";
import type { ImportOrigins, UseSite } from "../../ports/import-origins.port.ts";
import { indexedAs } from "./declaration-model.ts";
import { edgeKey } from "./edge-targets.ts";
import { EMPTY_OVERLAY, statedEdge, unresolvedKey, type GraphOverlay } from "./graph-overlay.ts";

/** What the sources declare that the index has no node for: the types among it, and all of it as an overlay of the index. */
export interface DeclaredBeyondIndex {
  overlay: GraphOverlay;
  types: readonly GraphSymbol[];
}

const TYPES: readonly string[] = [...EDGE_POLICY.ownerKinds, "type_alias"];
/** The nodes that hold what a file writes outside every type. */
const FILE_LEVEL: readonly string[] = [EDGE_POLICY.fileKind, "namespace"];
const CALLABLES: readonly string[] = ["function", "method"];
const CONTAINS = "contains";

const positionKey = ({ line, column }: SourcePosition): string => `${line}:${column}`;
const startOf = ({ startLine, startColumn }: GraphSymbol): SourcePosition => ({ line: startLine, column: startColumn });

/**
 * The types and the members of types that `files` write and the index has no node for, each placed under the declaration
 * whose syntax holds it (ADR-0172). What the index hangs on a file, a package or a type around such a declaration for want
 * of it follows the source: a member written inside it is its member, a use written inside it is its own, and a reference
 * the index ends at the constructor of a type it does not hold ends at the type. A declaration whose holder neither the
 * index nor this reading places is left out.
 */
export async function declaredBeyondIndex(store: CodeGraphReader, files: readonly string[], declarationsIn: (file: string) => Promise<readonly DeclaredDeclaration[]>): Promise<DeclaredBeyondIndex> {
  const found: Mutable<GraphOverlay> = { symbols: [], amended: [], edges: [], withoutEdges: [], references: [], withoutReferences: [] };
  const indexed = Map.groupBy(store.symbolsInFiles(files), ({ file }) => file);
  for (const [file, symbols] of indexed) {
    const named = Map.groupBy(symbols, ({ name }) => name);
    const stated = (await declarationsIn(file)).map((declaration) => ({ declaration, held: indexedAs(declaration, named) }));
    const written = stated.filter(({ declaration }) => declaration.typeOrMember === true);
    if (written.every(({ held }) => held !== undefined)) continue;
    completeFile(store, symbols, stated, written, found);
  }
  return { overlay: found, types: found.symbols.filter(({ kind }) => TYPES.includes(kind)) };
}

/** The references that name a type; a supertype clause is placed with the hierarchy (ADR-0080). */
const NAMING: readonly string[] = ["references", "instantiates"];

/**
 * The unresolved references of `files` that the language's scoping binds to one of `types`, which the index could not
 * resolve because it has no node for them, as the edges it would hold. A name it does not settle stays unresolved.
 */
export async function boundToDeclared(store: CodeGraphReader, files: readonly string[], types: readonly GraphSymbol[], origins: Pick<ImportOrigins, "rootBindings"> | undefined, signal?: AbortSignal): Promise<GraphOverlay> {
  const byName = Map.groupBy(types, ({ name }) => name);
  const open = store.unresolvedReferences(files).filter(({ name, kind }) => NAMING.includes(kind) && byName.has(name));
  if (open.length === 0 || origins === undefined) return EMPTY_OVERLAY;
  const sources = new Map(store.symbolsByIds([...new Set(open.map(({ from }) => from))]).map((symbol) => [symbol.id, symbol]));
  const bindings = await origins.rootBindings(open.map(({ file, line, column, name, from }): UseSite => {
    const source = sources.get(from);
    return { file, line, column: column + 1, spelled: name, owner: { name: source?.name ?? "", line: source?.startLine ?? 0, endLine: source?.endLine ?? 0 } };
  }), signal);
  const bound = open.flatMap((reference, index) => {
    const binding = bindings[index];
    const named = binding?.kind === "located" ? byName.get(reference.name)!.filter(({ file, qualifiedName }) => file === binding.file && `.${qualifiedName.replaceAll("::", ".")}`.endsWith(`.${binding.path}`)) : [];
    return named.length === 1 ? [{ reference, type: named[0]! }] : [];
  });
  return { ...EMPTY_OVERLAY, edges: bound.map(({ reference: { from, kind, line, column }, type }) => statedEdge(from, type.id, kind, line, column)), withoutReferences: bound.map(({ reference }) => unresolvedKey(reference)) };
}

interface Written {
  declaration: DeclaredDeclaration;
  held: GraphSymbol | undefined;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] extends readonly (infer E)[] ? E[] : T[K] };

function completeFile(store: CodeGraphReader, symbols: readonly GraphSymbol[], stated: readonly Written[], written: readonly Written[], found: Mutable<GraphOverlay>): void {
  const fileNode = symbols.find(({ kind }) => kind === EDGE_POLICY.fileKind);
  const placedAt = new Map(symbols.filter((symbol) => symbol !== fileNode).map((symbol) => [positionKey(startOf(symbol)), symbol]));
  for (const { declaration, held } of stated) if (held !== undefined) placedAt.set(positionKey(declaration.span.start), held);
  const added = new Map<GraphNodeId, GraphSymbol>();
  const moved = new Set<GraphNodeId>();
  /** The index's nodes whose edges and members may be those of a declaration it has no node for. */
  const around = new Set(symbols.filter(({ kind }) => FILE_LEVEL.includes(kind)).map(({ id }) => id));
  const constructed = new Map<GraphNodeId, GraphSymbol>();
  for (const { declaration, held } of written) {
    if (declaration.placement?.kind === "unplaced") continue;
    const holder = declaration.container === undefined ? fileNode : placedAt.get(positionKey(declaration.container));
    if (holder === undefined || !holds(holder, declaration) || (held !== undefined && !added.has(holder.id))) continue;
    const qualifiedName = `${holder.qualifiedName}::${declaration.name}`;
    const { start, end } = declaration.span;
    found.edges.push(statedEdge(holder.id, held?.id ?? declaredId(holder.file, declaration), CONTAINS));
    if (!added.has(holder.id)) around.add(holder.id);
    if (held !== undefined) {
      const member = { ...held, qualifiedName, kind: held.kind === "function" ? declaration.kind : held.kind };
      found.amended.push(member);
      moved.add(held.id);
      if (CALLABLES.includes(held.kind) && held.name === holder.name) constructed.set(held.id, holder);
      placedAt.set(positionKey(start), member);
      continue;
    }
    const symbol: GraphSymbol = { id: declaredId(holder.file, declaration), kind: declaration.kind, name: declaration.name, qualifiedName, file: holder.file, language: holder.language, startLine: start.line, startColumn: start.column, endLine: end.line, endColumn: end.column };
    found.symbols.push(symbol);
    added.set(symbol.id, symbol);
    placedAt.set(positionKey(start), symbol);
  }
  if (added.size === 0) return;

  const spans = [...added.values()].map((symbol) => ({ ...declarationSpan(symbol), symbol }));
  /** The added declaration that writes a place; one that holds a value writes the calls of its initializer and no more. */
  const writerAt = ({ kind, line, column }: { kind: string; line: number | null; column: number | null }): GraphSymbol | undefined => {
    const writer = kind === CONTAINS || line === null || column === null ? undefined : owningBody(spans, { line, column })?.symbol;
    return writer === undefined || TYPES.includes(writer.kind) || CALLABLES.includes(writer.kind) || CALL_EDGE_KINDS.includes(kind) ? writer : undefined;
  };
  const typeNamedBy = (edge: GraphEdge): GraphNodeId => (edge.kind === "calls" ? edge.target : constructed.get(edge.target)?.id ?? edge.target);
  const edges = new Map([...store.outgoingEdges([...around]), ...store.incomingEdges([...constructed.keys()])].map((edge) => [edgeKey(edge), edge]));
  for (const [key, edge] of edges) {
    const writer = around.has(edge.source) ? writerAt(edge) : undefined;
    const target = typeNamedBy(edge);
    const placed = edge.kind === CONTAINS && moved.has(edge.target);
    if (!placed && (edge.kind === CONTAINS || (writer === undefined && target === edge.target))) continue;
    found.withoutEdges.push(key);
    if (!placed) found.edges.push({ ...edge, source: writer?.id ?? edge.source, target });
  }
  for (const reference of store.unresolvedReferences([symbols[0]!.file])) {
    const writer = around.has(reference.from) ? writerAt(reference) : undefined;
    if (writer === undefined) continue;
    found.withoutReferences.push(unresolvedKey(reference));
    found.references.push({ ...reference, from: writer.id });
  }
}

const declaredId = (file: string, { name, span: { start } }: DeclaredDeclaration): GraphNodeId => `declared:${file}:${start.line}:${start.column}:${name}` as GraphNodeId;

/** Whether a node may hold a declaration: a type or a bodied member holds members and types, a file, a package or a callable only types. */
function holds(holder: GraphSymbol, { kind }: DeclaredDeclaration): boolean {
  if (TYPES.includes(holder.kind) || (EDGE_POLICY.bodiedMemberKinds as readonly string[]).includes(holder.kind)) return true;
  return TYPES.includes(kind) && [...FILE_LEVEL, ...CALLABLES].includes(holder.kind);
}
