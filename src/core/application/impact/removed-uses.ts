import { declarationAnchor, declarationUseKey, referenceKey, uniqueReferenceKeys, type RemovalCandidate } from "../../domain/impact/impact-cuts.ts";
import type { CodeGraphReader, GraphNodeId, GraphSymbol, GraphUnresolvedReference } from "../../ports/code-graph.port.ts";
import { createGraphNavigation } from "../navigation/graph-navigation.ts";
import { syntaxMemberOf, type CallBindings, type SettledBinding } from "../navigation/call-binding.ts";

const BINDABLE_KINDS: ReadonlySet<string> = new Set(["calls", "references", "instantiates"]);

export interface OwnerRelation {
  unrelated(typeId: GraphNodeId, owner: string, file: string): boolean;
  ownersOf(target: GraphSymbol): readonly string[];
}

export function createOwnerRelation(store: CodeGraphReader, changedFiles: ReadonlySet<string>, unplacedSupertypes: (types: readonly GraphSymbol[]) => readonly unknown[]): OwnerRelation {
  const navigation = createGraphNavigation(store, () => false);
  return {
    ownersOf: (target) => navigation.ownersOf(target).map(({ name }) => name),
    unrelated(typeId, owner, file) {
      const type = store.symbolsByIds([typeId])[0];
      const owners = store.symbolsInFiles([file]).filter((symbol) => symbol.name === owner && ["class", "interface", "component"].includes(symbol.kind));
      if (type === undefined || owners.length !== 1) return false;
      const held = owners[0]!;
      const upType = [type, ...navigation.typesAround(type, "up").map(({ type: ancestor }) => ancestor)];
      const upOwner = [held, ...navigation.typesAround(held, "up").map(({ type: ancestor }) => ancestor)];
      return unplacedSupertypes([type, held]).length === 0
        && !upType.some(({ id }) => id === held.id) && !upOwner.some(({ id }) => id === type.id)
        && upType.every(({ file: path }) => !changedFiles.has(path));
    },
  };
}

export interface RemovedNotUsesInput {
  /** The pairs the removed-declaration cut lists before a proof of non-use is applied. */
  candidates: readonly RemovalCandidate[];
  /** The head's unresolved references `candidates` pair, whose graph occurrence the binder is asked about. */
  references: readonly GraphUnresolvedReference[];
  /** The one owner of what a call binds to; without it no pair is dropped. */
  bindings: CallBindings | undefined;
  store: CodeGraphReader;
  signal?: AbortSignal | undefined;
  relation?: OwnerRelation | undefined;
}

/** Returns declaration-use keys whose head binding proves a different target. */
export async function removedNotUses({ candidates, references, bindings, store, signal, relation }: RemovedNotUsesInput): Promise<ReadonlySet<string>> {
  if (bindings === undefined) return new Set();
  const unique = uniqueReferenceKeys(references);
  const present = new Map<string, GraphUnresolvedReference>();
  for (const reference of references) {
    const key = referenceKey(reference);
    if (key !== undefined && !present.has(key)) present.set(key, reference);
  }
  const eligible = candidates.flatMap(({ reference, declaration }) => {
    const key = referenceKey(reference);
    const read = key === undefined ? undefined : present.get(key);
    return key === undefined || read === undefined || !unique.has(key) || !BINDABLE_KINDS.has(reference.kind) ? [] : [{ key, read, declaration }];
  });
  const bodies = new Map(store.symbolsByIds([...new Set(eligible.map(({ read }) => read.from))]).map((symbol) => [symbol.id, symbol] as const));
  const asked = new Map<string, { body: GraphSymbol; reference: GraphUnresolvedReference }>();
  for (const { key, read } of eligible) {
    const body = bodies.get(read.from);
    if (body !== undefined && !asked.has(key)) asked.set(key, { body, reference: read });
  }
  const keys = [...asked.keys()];
  const bound = keys.length === 0 ? [] : await bindings.boundCalls([...asked.values()], signal);
  const answerOf = new Map(keys.map((key, index) => [key, bound[index]]));
  const notUses = new Set<string>();
  for (const { key, declaration } of eligible) {
    const binding = answerOf.get(key);
    const anchor = declarationAnchor(declaration.file, declaration.name);
    if (binding !== undefined && provesNoUse(binding, anchor, declaration, relation)) notUses.add(declarationUseKey(anchor, key));
  }
  return notUses;
}

function provesNoUse(binding: SettledBinding, anchor: string, declaration: RemovalCandidate["declaration"], relation: OwnerRelation | undefined): boolean {
  const elsewhere = (target: { file: string; name: string }): boolean => declarationAnchor(target.file, target.name) !== anchor;
  const syntax = syntaxMemberOf(binding);
  const target = binding.kind === "declaration" || binding.kind === "receiver" ? binding.target : undefined;
  const owners = declaration.owners;
  const otherOwner = target !== undefined && !elsewhere(target) && owners !== undefined && relation !== undefined
    && !relation.ownersOf(target).some((owner) => owners.includes(owner));
  const receiverType = binding.kind === "receiver" && (binding.proof.link === "field" || binding.proof.link === "local" || binding.proof.link === "syntax") ? binding.proof.type : undefined;
  const unrelated = binding.kind === "receiver" && binding.target === undefined && owners !== undefined && relation !== undefined
    && receiverType !== undefined && owners.every((owner) => relation.unrelated(receiverType.id, owner, declaration.file));
  return otherOwner || unrelated || binding.kind === "outside"
    || (binding.kind === "declaration" && elsewhere(binding.target))
    || (binding.kind === "receiver" && binding.target !== undefined && elsewhere(binding.target))
    || (syntax !== undefined && elsewhere(syntax))
    || (binding.kind === "receiver" && binding.outside === true && (binding.dispatch === undefined || binding.dispatch.holds === "library"));
}
