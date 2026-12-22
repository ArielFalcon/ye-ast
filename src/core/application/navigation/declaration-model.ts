import { EDGE_POLICY, FIELD_KINDS } from "../../domain/impact/edge-policy.ts";
import { NOT_DECLARED_KINDS } from "../../domain/impact/importers-fact.ts";
import { compareText } from "../../domain/shared/code-node.ts";
import { branchesOf, declarationPath, declarationTree, selectedBySymbol, type DeclarationBranch } from "../../domain/shared/declaration-tree.ts";
import { comparePositions, containsPosition, declarationSpan, owningBody, type SourcePosition, type SourceSpan } from "../../domain/shared/owning-body.ts";
import type { CodeGraphReader, GraphSymbol } from "../../ports/code-graph.port.ts";
import type { DeclaredDeclaration } from "../../ports/declared-member-names.port.ts";
import type { DerivedFacts } from "../../ports/derived-facts.port.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { FrameworkMemberBinding } from "../../ports/framework-members.port.ts";
import type { Evidence } from "../../domain/shared/fact.ts";

export interface ModelDeclaration {
  id: string;
  file: string;
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  startColumn: number;
  endColumn: number;
  symbol?: GraphSymbol;
  path?: string;
  /** The header the syntax states for it; absent when no reader produced one. */
  signature?: string;
  invoked?: boolean;
  binding?: SourcePosition;
  bindingEvidence?: readonly Evidence[];
  bindingConflict?: true;
  deferredFactory?: true;
  placement?: { kind: "unplaced"; reason: "unresolved-container"; at: SourcePosition };
}

export interface DeclarationModel {
  tree(file: string): Promise<readonly DeclarationBranch<ModelDeclaration>[]>;
  semanticTree(file: string): Promise<readonly DeclarationBranch<ModelDeclaration>[]>;
  select(file: string, symbol: string): Promise<readonly ModelDeclaration[]>;
  list(file: string): Promise<readonly ModelDeclaration[]>;
  ownersOf(file: string, at: SourcePosition): Promise<readonly ModelDeclaration[]>;
}

export function indexedDeclaration(declaration: GraphSymbol | ModelDeclaration): GraphSymbol | undefined {
  if ("symbol" in declaration && declaration.symbol !== undefined) return declaration.symbol;
  return "qualifiedName" in declaration ? declaration : undefined;
}

/** A syntax-only declaration a holder names: a member of a literal a variable or field holds, or one a framework binding places under its holder. */
export function isNamedMember(declaration: ModelDeclaration): boolean {
  return declaration.symbol === undefined && declaration.path !== undefined && (declaration.binding !== undefined || declaration.bindingEvidence !== undefined);
}

export class AmbiguousDeclaration extends Error {
  readonly kind = "ambiguous-declaration";
  constructor(readonly file: string, readonly path: string, readonly declarations: readonly ModelDeclaration[]) {
    super(`Ambiguous declaration ${file}:${path}: ${declarations.map(({ startLine, startColumn }) => `${startLine}:${startColumn}`).join(", ")}`);
    this.name = "AmbiguousDeclaration";
  }
}

export interface DeclarationModelDeps {
  store: CodeGraphReader;
  declarationsIn(file: string): Promise<readonly DeclaredDeclaration[]>;
  bindingsIn?(file: string): Promise<readonly FrameworkMemberBinding[]>;
  sources?: readonly SourceFile[];
  facts?: DerivedFacts | undefined;
}

const positioned = (a: ModelDeclaration, b: ModelDeclaration): number => a.startLine - b.startLine || a.startColumn - b.startColumn || compareText(a.name, b.name);
export const positionKey = ({ line, column }: SourcePosition): string => `${line}:${column}`;

const TYPE_KINDS: readonly string[] = [...EDGE_POLICY.ownerKinds, "type_alias"];
const VALUE_KINDS: readonly string[] = ["variable", "constant", ...FIELD_KINDS];

function compatibleKind(indexed: string, written: DeclaredDeclaration["kind"]): boolean {
  if (indexed === written) return true;
  if (TYPE_KINDS.includes(written)) return TYPE_KINDS.includes(indexed);
  if (written === "object" || written === "value" || VALUE_KINDS.includes(written)) return VALUE_KINDS.includes(indexed);
  if (written === "accessor") return ["method", "property", "field"].includes(indexed);
  return ["method", "function"].includes(written) && ["method", "function"].includes(indexed);
}

/** The kind the syntax declares: a member that is a type too is written as the member. */
function kindDeclared(declaration: GraphSymbol | ModelDeclaration): string {
  const symbol = "symbol" in declaration ? declaration.symbol : (declaration as GraphSymbol);
  return symbol?.memberKind ?? declaration.kind;
}

/**
 * Whether the syntax writes at `written` the declaration the index holds at `indexed`: both start together, or the
 * index starts after what it leaves out of the declaration (`export`, a decorator, a variable's name) and both end together.
 */
export function isWrittenAt(indexed: SourceSpan, written: SourceSpan): boolean {
  return comparePositions(indexed.start, written.start) === 0 || (containsPosition(written, indexed.start) && comparePositions(indexed.end, written.end) === 0);
}

/** The declaration of `named`, the index's by name, that the syntax writes as `written`; none when the index has no node for it. */
export function indexedAs<D extends GraphSymbol | ModelDeclaration>(written: DeclaredDeclaration, named: ReadonlyMap<string, readonly D[]>): D | undefined {
  const candidates = (named.get(written.name) ?? []).filter((declaration) => compatibleKind(kindDeclared(declaration), written.kind)).map((declaration) => ({ ...declarationSpan(declaration), declaration }));
  const aligned = candidates.filter(({ start, end }) => containsPosition(written.span, start) && comparePositions(end, written.span.end) === 0);
  return owningBody(candidates, written.span.start)?.declaration ?? (aligned.length === 1 ? aligned[0]!.declaration : undefined);
}

export function createDeclarationModel({ store, declarationsIn, bindingsIn, sources = [], facts }: DeclarationModelDeps): DeclarationModel {
  const contents = new Map(sources.map(({ path, content }) => [path, content]));
  const files = new Map<string, Promise<{ tree: readonly DeclarationBranch<ModelDeclaration>[]; semanticTree: readonly DeclarationBranch<ModelDeclaration>[]; list: readonly ModelDeclaration[] }>>();
  const read = (file: string) => {
    let held = files.get(file);
    if (held === undefined) {
      held = (async () => {
        const allSymbols = store.symbolsInFiles([file]);
        const symbols = allSymbols.filter(({ kind }) => !NOT_DECLARED_KINDS.includes(kind));
        const containment = store.outgoingEdges(allSymbols.filter(({ kind }) => kind === "file" || !NOT_DECLARED_KINDS.includes(kind)).map(({ id }) => id), ["contains"]).map(({ source, target }) => ({ source: `index:${source}`, target: `index:${target}` }));
        const fileIds = allSymbols.filter(({ kind }) => kind === "file").map(({ id }) => `index:${id}`);
        const bindings = await bindingsIn?.(file) ?? [];
        const written = await declarationsIn(file);
        const byPlace = new Map(written.map((node) => [positionKey(node.span.start), node]));
        for (const node of bindings.flatMap(({ declaration }) => declaration ?? [])) if (!byPlace.has(positionKey(node.span.start))) byPlace.set(positionKey(node.span.start), node);
        const syntax = [...byPlace.values()];
        const derive = async () => join(file, symbols, containment, syntax, bindings, fileIds);
        return facts === undefined ? derive() : facts.ofInputs("declaration-model", { file, content: contents.get(file) ?? null, symbols, containment, syntax, bindings, fileIds }, derive);
      })();
      files.set(file, held);
    }
    return held;
  };
  return {
    tree: async (file) => (await read(file)).tree,
    semanticTree: async (file) => (await read(file)).semanticTree,
    list: async (file) => (await read(file)).list,
    async select(file, symbol) {
      const found = selectedBySymbol((await read(file)).semanticTree, symbol).map(({ declaration }) => declaration).filter(({ path }) => path !== undefined || !symbol.includes(".")).sort(positioned);
      const paths = Map.groupBy(found.filter(({ path }) => path !== undefined), ({ path }) => path!);
      for (const [path, declarations] of paths) if (declarations.length > 1 && declarations.some(({ symbol }) => symbol === undefined)) throw new AmbiguousDeclaration(file, path, declarations);
      return found;
    },
    async ownersOf(file, at) {
      return (await read(file)).list.filter((declaration) => containsPosition(declarationSpan(declaration), at))
        .sort((a, b) => b.startLine - a.startLine || b.startColumn - a.startColumn || a.endLine - b.endLine || a.endColumn - b.endColumn);
    },
  };
}

function join(file: string, symbols: readonly GraphSymbol[], containment: { source: string; target: string }[], syntax: readonly DeclaredDeclaration[], bindings: readonly FrameworkMemberBinding[], fileIds: readonly string[]) {
  const pairs = [...containment];
  const indexed = symbols.map((symbol): ModelDeclaration => ({ ...symbol, id: `index:${symbol.id}`, symbol }));
  const named = Map.groupBy(indexed, ({ name }) => name);
  const declarations = [...indexed];
  const joined = new Map<DeclaredDeclaration, ModelDeclaration>();
  for (const written of syntax) {
    const existing = indexedAs(written, named);
    if (written.placementOnly && existing === undefined) continue;
    const declaration: ModelDeclaration = existing ?? { id: `syntax:${file}:${written.span.start.line}:${written.span.start.column}`, file, name: written.name, kind: written.kind, startLine: written.span.start.line, startColumn: written.span.start.column, endLine: written.span.end.line, endColumn: written.span.end.column, ...(written.signature === undefined ? {} : { signature: written.signature }) };
    if (!written.placementOnly) declaration.invoked = written.invoked;
    if (written.binding !== undefined) declaration.binding = written.binding;
    if (existing === undefined) declarations.push(declaration);
    joined.set(written, declaration);
  }
  for (const { name, span, signature } of syntax) {
    if (signature === undefined) continue;
    const declaration = named.get(name)?.find((candidate) => isWrittenAt(declarationSpan(candidate), span));
    if (declaration !== undefined) declaration.signature = signature;
  }
  const fileRoots = new Set(pairs.filter(({ source }) => fileIds.includes(source)).map(({ target }) => target));
  const unplaced = new Set<string>();
  const knownFileRoots = new Set(fileRoots);
  const semanticParents = new Map<string, string>();
  const bindingConflicts = new Set<string>();
  const at = Map.groupBy(declarations, ({ startLine, startColumn }) => positionKey({ line: startLine, column: startColumn }));
  const syntaxAt = Map.groupBy([...joined], ([written]) => positionKey(written.span.start));
  for (const [written, declaration] of joined) {
    const container = written.placement?.kind === "nested" ? written.placement.container : written.placement === undefined ? written.container : undefined;
    if (written.placement?.kind === "unplaced") {
      unplaced.add(declaration.id);
      for (let index = pairs.length - 1; index >= 0; index--) if (pairs[index]!.target === declaration.id) pairs.splice(index, 1);
      declaration.placement = { kind: "unplaced", reason: "unresolved-container", at: written.placement.at };
      continue;
    }
    if (written.placement?.kind === "file") {
      knownFileRoots.add(declaration.id);
      for (let index = pairs.length - 1; index >= 0; index--) if (pairs[index]!.target === declaration.id) pairs.splice(index, 1);
    }
    if (container === undefined) continue;
    const aligned = (syntaxAt.get(positionKey(container)) ?? []).map(([, parent]) => parent).filter(({ id }) => id !== declaration.id);
    const parents = aligned.length > 0 ? aligned : (at.get(positionKey(container)) ?? []).filter(({ id }) => id !== declaration.id);
    const parent = parents.length === 1 ? parents[0] : undefined;
    if (parent === undefined && pairs.some(({ source, target }) => target === declaration.id && !fileIds.includes(source))) continue;
    if (parent === undefined) {
      unplaced.add(declaration.id);
      for (let index = pairs.length - 1; index >= 0; index--) if (pairs[index]!.target === declaration.id) pairs.splice(index, 1);
      declaration.placement = { kind: "unplaced", reason: "unresolved-container", at: container };
    } else {
      for (let index = pairs.length - 1; index >= 0; index--) if (pairs[index]!.target === declaration.id) pairs.splice(index, 1);
      pairs.push({ source: parent.id, target: declaration.id });
    }
  }
  for (const [member, claims] of Map.groupBy(bindings, ({ member }) => positionKey(member))) {
    const members = at.get(member) ?? [];
    if (members.length !== 1) continue;
    const declaration = members[0]!;
    declaration.bindingEvidence = claims.map(({ evidence }) => ({ path: evidence.file, line: evidence.line, via: evidence.framework }));
    if (claims.some(({ deferredFactory }) => deferredFactory)) declaration.deferredFactory = true;
    const holders = claims.map(({ holder }) => holder.path === file ? declarations.filter((node) => node.id !== declaration.id && node.name === holder.symbol && (holder.line === undefined || node.startLine <= holder.line && holder.line <= node.endLine)) : []);
    const ids = new Set(holders.flatMap((group) => group.map(({ id }) => id)));
    if (holders.some((group) => group.length !== 1) || ids.size !== 1) {
      bindingConflicts.add(declaration.id);
      declaration.bindingConflict = true;
      continue;
    }
    const parent = holders[0]![0]!;
    if (!containsPosition(declarationSpan(parent), { line: declaration.startLine, column: declaration.startColumn })) {
      bindingConflicts.add(declaration.id);
      declaration.bindingConflict = true;
      continue;
    }
    semanticParents.set(declaration.id, parent.id);
  }
  const represented = new Set(declarations.map(({ id }) => id));
  for (const declaration of declarations) {
    if (!knownFileRoots.has(declaration.id) && !pairs.some(({ source, target }) => target === declaration.id && represented.has(source))) {
      unplaced.add(declaration.id);
      declaration.placement ??= { kind: "unplaced", reason: "unresolved-container", at: { line: declaration.startLine, column: declaration.startColumn } };
    }
  }
  const sort = (branches: readonly DeclarationBranch<ModelDeclaration>[]): DeclarationBranch<ModelDeclaration>[] => branches.toSorted((a, b) => positioned(a.declaration, b.declaration)).map((branch) => ({ ...branch, children: sort(branch.children) }));
  const tree = sort(declarationTree(declarations, pairs));
  const semanticPairs = pairs.filter(({ target }) => !semanticParents.has(target) || !unplaced.has(target));
  for (const [target, source] of semanticParents) if (unplaced.has(target)) semanticPairs.push({ source, target });
  const semanticTree = sort(declarationTree(declarations, semanticPairs));
  for (const branch of branchesOf(semanticTree)) {
    if (![...branch.ancestors, branch.declaration].some(({ id }) => bindingConflicts.has(id) || unplaced.has(id) && !semanticParents.has(id))) branch.declaration.path = declarationPath(branch);
  }
  return { tree, semanticTree, list: declarations.sort(positioned) };
}
