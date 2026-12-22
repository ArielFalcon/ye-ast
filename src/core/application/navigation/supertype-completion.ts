import { EDGE_POLICY } from "../../domain/impact/edge-policy.ts";
import { withoutTypeArguments } from "../../domain/shared/call-place.ts";
import type { CodeGraphReader, GraphEdge, GraphNodeId, GraphSymbol, GraphUnresolvedReference } from "../../ports/code-graph.port.ts";
import type { ImportOrigins, MethodPlace } from "../../ports/import-origins.port.ts";
import { EMPTY_OVERLAY, overlaid, statedEdge, unresolvedKey } from "./graph-overlay.ts";
import { createGraphNavigation, isInside, SUPERTYPE_EDGES } from "./graph-navigation.ts";

/** A supertype the index left unresolved and the language pack did not place. */
export interface UnplacedSupertype {
  type: GraphSymbol;
  reference: GraphUnresolvedReference;
}

/** The reading's reader with the hierarchy the index leaves out, and the supertypes neither places. */
export interface CompletedHierarchy {
  reader: CodeGraphReader;
  unplaced: readonly UnplacedSupertype[];
}

const isSupertypeReference = (reference: GraphUnresolvedReference): boolean => SUPERTYPE_EDGES.includes(reference.kind);

/** The one type of the name the index places between a declaration's first token and its name. */
function typePlacedAt(store: CodeGraphReader, place: MethodPlace & { name: string }): GraphSymbol | undefined {
  const found = store.symbolsInFiles([place.file]).filter((symbol) => symbol.name === place.name && (EDGE_POLICY.ownerKinds as readonly string[]).includes(symbol.kind) && place.start <= symbol.startLine && symbol.startLine <= place.nameLine);
  return found.length === 1 ? found[0] : undefined;
}

/** The bodied members of `files` that hold a declaration, whose body may be a type of its own. */
function bodiedMembersIn(store: CodeGraphReader, files: readonly string[]): GraphSymbol[] {
  const members = store.symbolsInFiles(files).filter(({ kind }) => (EDGE_POLICY.bodiedMemberKinds as readonly string[]).includes(kind));
  if (members.length === 0) return [];
  const holders = new Set(store.outgoingEdges(members.map(({ id }) => id), ["contains"]).map(({ source }) => source));
  return members.filter(({ id }) => holders.has(id));
}

/**
 * The hierarchy of a reading completed by the language pack's placement of each supertype the index left unresolved
 * (`files` are those whose pack answers `declaredSupertypes`): one `extends` or `implements` edge per
 * placed supertype, at the reference's place, and the reference no longer unresolved. A bodied member that holds a
 * declaration and whose pack places a type it extends reads as a type of `EDGE_POLICY.bodiedMemberType` with an
 * `extends` edge at its own place. A type of `stated`, which the index has no node for and so no reference from, has one
 * edge per supertype its declaration writes, at its own place. Without any of them the reader is `store` itself. A
 * supertype the pack proves outside the repository stays as the index left it.
 */
export async function completedHierarchy(store: CodeGraphReader, files: readonly string[], origins: ImportOrigins | undefined, signal?: AbortSignal, stated: readonly GraphSymbol[] = []): Promise<CompletedHierarchy> {
  const declaredSupertypes = files.length === 0 ? undefined : origins?.declaredSupertypes;
  if (declaredSupertypes === undefined) return { reader: store, unplaced: [] };
  const references = store.unresolvedReferences(files).filter(isSupertypeReference);
  const bodied = bodiedMembersIn(store, files);
  if (references.length === 0 && bodied.length === 0 && stated.length === 0) return { reader: store, unplaced: [] };
  const types = [...new Map([...store.symbolsByIds([...new Set(references.map(({ from }) => from))]), ...bodied, ...stated].map((type) => [type.id, type])).values()];
  const answers = await declaredSupertypes(types.map((type) => ({ file: type.file, line: type.startLine, name: type.name })), signal);
  const declared = new Map(types.map((type, index) => [type.id, { type, answer: answers[index] }]));
  const edges: GraphEdge[] = [];
  const placed = new Set<string>();
  const retyped: GraphSymbol[] = [];
  const unplaced: UnplacedSupertype[] = [];
  for (const reference of references) {
    const found = declared.get(reference.from);
    if (found === undefined) continue;
    const { type, answer } = found;
    if (answer?.kind === "unknown" && answer.reason !== undefined) continue;
    const entries = answer?.kind === "supertypes" ? answer.supertypes.filter(({ relation, written }) => relation === reference.kind && written === withoutTypeArguments(reference.name)) : [];
    const entry = entries.length === 1 ? entries[0]! : undefined;
    if (entry?.kind === "outside") continue;
    const target = entry?.kind === "placed" ? typePlacedAt(store, entry) : undefined;
    if (target === undefined) {
      unplaced.push({ type, reference });
      continue;
    }
    placed.add(unresolvedKey(reference));
    edges.push(statedEdge(type.id, target.id, reference.kind, reference.line, reference.column));
  }
  for (const member of bodied) {
    const answer = declared.get(member.id)?.answer;
    if (answer?.kind === "unknown" && answer.reason !== undefined) continue;
    const entries = answer?.kind === "supertypes" ? answer.supertypes : [];
    const target = entries.length === 1 && entries[0]!.relation === "extends" && entries[0]!.kind === "placed" ? typePlacedAt(store, entries[0]!) : undefined;
    const at = { line: member.startLine, column: member.startColumn + 1 };
    if (target === undefined) {
      unplaced.push({ type: member, reference: { from: member.id, name: member.name, kind: "extends", file: member.file, ...at, candidates: [] } });
      continue;
    }
    retyped.push({ ...member, kind: EDGE_POLICY.bodiedMemberType, memberKind: member.kind });
    edges.push(statedEdge(member.id, target.id, "extends", at.line, at.column));
  }
  for (const type of stated) {
    const answer = declared.get(type.id)?.answer;
    for (const entry of answer?.kind === "supertypes" ? answer.supertypes : []) {
      if (entry.kind === "outside") continue;
      const at = { line: type.startLine, column: type.startColumn };
      const target = entry.kind === "placed" ? typePlacedAt(store, entry) : undefined;
      if (target === undefined) unplaced.push({ type, reference: { from: type.id, name: entry.written, kind: entry.relation, file: type.file, ...at, candidates: [] } });
      else edges.push(statedEdge(type.id, target.id, entry.relation, at.line, at.column));
    }
  }
  return { reader: overlaid(store, { ...EMPTY_OVERLAY, amended: retyped, edges, withoutReferences: [...placed] }), unplaced };
}

/**
 * The unplaced supertypes of the types an answer reached: those whose type, or a type below it in the completed
 * hierarchy, holds one of `reached`, since what such a type inherits may hide a dependent of it.
 */
export function unplacedReached(hierarchy: CompletedHierarchy, reached: readonly GraphSymbol[]): readonly UnplacedSupertype[] {
  if (hierarchy.unplaced.length === 0 || reached.length === 0) return [];
  const navigation = createGraphNavigation(hierarchy.reader, () => false);
  return hierarchy.unplaced.filter(({ type }) => [type, ...navigation.typesAround(type, "down").map(({ type: below }) => below)].some((holder) => reached.some((declaration) => isInside(declaration, holder))));
}
