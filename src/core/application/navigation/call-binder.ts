import { EDGE_POLICY, isClassKind, isOwnerKind } from "../../domain/impact/edge-policy.ts";
import { hasTyping } from "../../domain/languages/profiles.ts";
import type { FieldOrigin, LocalOrigin } from "../../domain/relations/field-origin.ts";
import type { ExternalMemberUseOrigin, MemberUseOrigin } from "../../domain/relations/member-use.ts";
import type { SymbolRef } from "../../domain/relations/relation.ts";
import { joinsFact } from "../../domain/shared/code-node.ts";
import type { CodeGraphReader, GraphNodeId, GraphSymbol } from "../../ports/code-graph.port.ts";
import type { DeclaredCallable, ReceiverBinding } from "../../ports/declared-member-names.port.ts";
import type { GraphNavigation } from "./graph-navigation.ts";
import { provenCallsOf, provenKey, spelledKey, type ProvenCalls } from "./proven-calls.ts";
import { branchesOf } from "../../domain/shared/declaration-tree.ts";
import { indexedDeclaration, type DeclarationModel, type ModelDeclaration } from "./declaration-model.ts";

/** What the relations prove a receiver holds: a field's or an `inject()` local's origin, and the member calls they prove. */
export interface ReceiverProofs {
  fields: readonly FieldOrigin[];
  locals: readonly LocalOrigin[];
  memberUses?: readonly MemberUseOrigin[] | undefined;
  externalUses?: readonly ExternalMemberUseOrigin[] | undefined;
}

/** No relation proof: for a family that reads no Angular relations, only a receiver's syntax binds it. */
export const SYNTAX_ONLY: ReceiverProofs = { fields: [], locals: [] };

/** The types whose members a value receiver may stand for, and a receiver's store or annotation may name. */
const TYPE_KINDS: readonly string[] = EDGE_POLICY.ownerKinds;

export const bindingKey = (line: number, column: number, member: string): string => `${line}:${column}:${member}`;

/** A source's receiver bindings by `bindingKey`; a place two bindings name is ambiguous. */
export function receiverBindingsByPlace(found: readonly ReceiverBinding[]): ReadonlyMap<string, ReceiverBinding | "ambiguous"> {
  const byPlace = new Map<string, ReceiverBinding | "ambiguous">();
  for (const binding of found) {
    const key = bindingKey(binding.line, binding.column, binding.member);
    byPlace.set(key, byPlace.has(key) ? "ambiguous" : binding);
  }
  return byPlace;
}

/** What the one binding at a place proves `receiver` holds, for a call of `member` starting there. */
function holdsAt(bindings: ReadonlyMap<string, ReceiverBinding | "ambiguous">, line: number, column: number, member: string, receiver: string): ReceiverBinding["holds"] | undefined {
  const binding = bindings.get(bindingKey(line, column, member));
  return binding !== undefined && binding !== "ambiguous" && binding.receiver === receiver ? binding.holds : undefined;
}

/** What a source's syntax states for binding receivers, indexed once per file. */
export interface ReceiverSyntax {
  receiverBindings: ReadonlyMap<string, ReceiverBinding | "ambiguous">;
  /** The callee each call starting at a place spells, without white space, by `line:column`. */
  callees: ReadonlyMap<string, readonly string[]>;
}

/** A member call on a named receiver, by the place it starts (1-based column) and the body that writes it. */
export interface MemberCallSite {
  body: GraphSymbol | ModelDeclaration;
  line: number;
  column: number;
  member: string;
  receiver: string;
  /** The call's whole spelling, for a call the index left unresolved; its member proof is then read by it, whitespace aside. */
  spelling?: string;
}

/**
 * What proves the receiver of a member call holds, by the first link of the chain that decides (ADR-0041 decision 4): a
 * member proof of the call itself (with the one method it places), a proof that a type from outside the repository
 * holds it, a field's or an `inject()` local's origin, or the receiver's binding in its own source (with the repository
 * type a `declared`, `annotated` or `constructed` binding names). `replaceable` when a provider may replace the class a
 * member proof would name; `unspelled` when the call written at the place does not spell the receiver immediately before
 * the member (`this.r.m`, `r.m`), so no origin was read for it.
 */
export type ReceiverProof =
  | { link: "member"; proof: { receiver: SymbolRef; member: SymbolRef }; method?: GraphSymbol }
  | { link: "external"; holds: string }
  | { link: "field" | "local"; holds: FieldOrigin["holds"]; type?: GraphSymbol; replaceable?: true }
  | { link: "syntax"; holds: ReceiverBinding["holds"]; type?: GraphSymbol; declaration?: ModelDeclaration; replaceable?: true; unspelled?: true }
  | { link: "none"; replaceable?: true };

/** What an origin proves a field or an `inject()` local holds, with the repository type it names. */
export interface HeldType {
  holds: FieldOrigin["holds"];
  type?: GraphSymbol;
}

/** A member call's place, which a nominal language reads its arguments from. */
export interface CallPlace {
  file: string;
  /** 1-based. */
  line: number;
  /** 1-based UTF-16. */
  column: number;
}

/**
 * The one owner of the static binding of a member call's receiver for every family (ADR-0041 decisions 1, 4 and 6): a
 * family reads the proof and its binding and may refuse it, never bind the call elsewhere.
 */
export interface CallBinder {
  /** A syntax holder's unique direct child, or the existing structural binding of an indexed holder. */
  memberOfDeclaration(holder: ModelDeclaration, member: string, place: CallPlace): Promise<ModelDeclaration | undefined>;
  receiverOf(site: MemberCallSite): Promise<ReceiverProof>;
  /** What the field `this.<field>` holds in the code of `body`, by what it is injected with or constructs; none where no one origin says. */
  fieldOf(body: GraphSymbol, field: string): Promise<HeldType | undefined>;
  /**
   * The member a call of `member` written at `place` binds to on a value whose type is `type` (ADR-0041 decision 4): the one
   * declaration the language's signature rule places, or the overload set's one implementation. `undefined` when the type
   * offers several and the language singles none out, or when its source was not read.
   */
  memberOf(type: GraphSymbol, member: string, place: CallPlace): Promise<GraphSymbol | undefined>;
  /**
   * Every declaration of `member` that `type` and its hierarchy declare, as one group per declaring type in nearest-type
   * order, each group sorted by `(file, startLine)`: the candidate set a cut names.
   */
  membersAbove(type: GraphSymbol, member: string): readonly GraphSymbol[];
  /** Whether `type`, or a type above it, declares `member`. */
  declares(type: GraphSymbol | undefined, member: GraphSymbol): boolean;
}

export interface CallBinderDeps {
  declarations: DeclarationModel;
  store: CodeGraphReader;
  navigation: GraphNavigation;
  syntaxIn: (file: string) => Promise<ReceiverSyntax>;
  proofs: () => Promise<ReceiverProofs>;
  /** Per local name a file's imports bind, the declaration the join proves it reaches. */
  importedDeclarations: (file: string) => Promise<ReadonlyMap<string, GraphSymbol>>;
  /**
   * The callable declarations of a file, with the one body an overload set has: the reading `memberOf` needs to collapse a
   * structural language's overload set (ADR-0029's reader, already read by every family).
   */
  callablesIn: (file: string) => Promise<readonly DeclaredCallable[]>;
}

/**
 * A structural language's overload set's one implementation: the only body of `member` among the files that declare it,
 * placed on the member the index holds there. Several bodies, or none, bind nothing: signatures are never guessed from
 * arity. A nominal language has no such collapse — its overloads are distinct methods — so it is never asked of one.
 */
export async function implementationOf(members: readonly GraphSymbol[], member: string, callablesIn: (file: string) => Promise<readonly DeclaredCallable[]>): Promise<GraphSymbol | undefined> {
  const files = [...new Set(members.map((symbol) => symbol.file))];
  const bodies = await Promise.all(files.map(async (file) => (await callablesIn(file)).filter((callable) => callable.name === member && callable.body).map((callable) => ({ file, callable }))));
  const found = bodies.flat();
  if (found.length !== 1) return undefined;
  const { file, callable } = found[0]!;
  const placed = members.filter((symbol) => symbol.file === file && callable.start <= symbol.startLine && symbol.startLine <= callable.nameLine);
  return placed.length === 1 ? placed[0] : undefined;
}

/**
 * By method, the one implementation of the overload set it belongs to: every owner of a structural-language file among
 * `files` that declares a method name more than once, collapsed by `implementationOf`. Only the files that hold such a
 * repeated name are read for their callables; a set with several bodies, or none, is absent.
 */
export async function overloadImplementationsOf(store: CodeGraphReader, files: readonly string[], navigation: GraphNavigation, callablesIn: (file: string) => Promise<readonly DeclaredCallable[]>): Promise<ReadonlyMap<GraphNodeId, GraphNodeId>> {
  const symbols = store.symbolsInFiles(files.filter((file) => hasTyping(file, "structural")));
  const methodsByPlace = Map.groupBy(symbols.filter((symbol) => symbol.kind === "method"), (method) => JSON.stringify([method.file, method.name]));
  const repeating = new Set([...methodsByPlace.values()].filter((methods) => methods.length > 1).map((methods) => methods[0]!.file));
  const found = new Map<GraphNodeId, GraphNodeId>();
  for (const owner of symbols.filter((symbol) => isOwnerKind(symbol.kind) && repeating.has(symbol.file))) {
    for (const [name, members] of Map.groupBy(navigation.methodsOf(owner), (method) => method.name)) {
      if (members.length < 2) continue;
      const implementation = await implementationOf(members, name, callablesIn);
      if (implementation !== undefined) for (const member of members) found.set(member.id, implementation.id);
    }
  }
  return found;
}

export function createCallBinder({ store, navigation, syntaxIn, proofs, importedDeclarations, callablesIn, declarations }: CallBinderDeps): CallBinder {
  let read: Promise<{ held: ReceiverProofs; calls: ProvenCalls }> | undefined;
  const proven = () => (read ??= proofs().then((held) => ({ held, calls: provenCallsOf(held.memberUses, held.externalUses) })));

  /** The one member a member proof names, declared by the one class it names; none when the index does not place it so. */
  const placedMember = (member: SymbolRef, receiver: SymbolRef): GraphSymbol | undefined => {
    const members = store.symbolsInFiles([member.path]).filter((symbol) => (EDGE_POLICY.memberKinds as readonly string[]).includes(symbol.kind) && joinsFact(symbol, member));
    const owners = members.length === 1 ? navigation.ownersOf(members[0]!) : [];
    return owners.length === 1 && isClassKind(owners[0]!.kind) && joinsFact(owners[0]!, receiver) ? members[0] : undefined;
  };

  /** The one type `name` names in `file`: the declaration an import of it binds, or the one the file declares. */
  async function typeNamed(file: string, name: string): Promise<GraphSymbol | undefined> {
    const imported = (await importedDeclarations(file)).get(name);
    if (imported !== undefined) return TYPE_KINDS.includes(imported.kind) ? imported : undefined;
    const declared = navigation.symbolsInFile(file).filter((symbol) => symbol.name === name && TYPE_KINDS.includes(symbol.kind));
    return declared.length === 1 ? declared[0] : undefined;
  }

  async function typeOf(file: string, holds: ReceiverBinding["holds"]): Promise<GraphSymbol | undefined> {
    if (holds.kind === "declared") return navigation.declarationAt({ path: file, line: holds.line, symbol: holds.name }, TYPE_KINDS);
    if (holds.kind === "annotated") return holds.scoped === true ? undefined : typeNamed(file, holds.type);
    if (holds.kind === "constructed") return typeNamed(file, holds.name);
    return undefined;
  }

  async function originOf(link: "field" | "local", body: GraphSymbol, name: string): Promise<HeldType | undefined> {
    const { held } = await proven();
    const found = link === "field" ? navigation.fieldOriginAt(body, name, held.fields) : navigation.localOriginAt(body, name, held.locals);
    if (typeof found !== "object") return undefined;
    const { holds } = found.origin;
    const type = "class" in holds ? navigation.declarationAt(holds.class, TYPE_KINDS) : undefined;
    return { holds, ...(type === undefined ? {} : { type }) };
  }

  /**
   * A receiver further down a chain (`this.f.g.m`) is bound by nothing here: a field or local origin and a syntax binding
   * prove only an immediate receiver (`this.f.m`, `v.m`), as the call written at the place spells it.
   */
  async function receiverOf({ body, line, column, member, receiver, spelling }: MemberCallSite): Promise<ReceiverProof> {
    const { calls } = await proven();
    const proof = spelling === undefined ? calls.byMember.get(provenKey(body.file, line, column, member)) : calls.bySpelling.get(spelledKey(body.file, line, column, spelling));
    if (proof?.kind === "member") {
      const method = placedMember(proof.member, proof.receiver);
      return { link: "member", proof: { receiver: proof.receiver, member: proof.member }, ...(method === undefined ? {} : { method }) };
    }
    if (proof?.kind === "external") return { link: "external", holds: proof.holds };
    const replaceable = proof?.kind === "replaceable" ? ({ replaceable: true } as const) : {};
    const syntax = await syntaxIn(body.file);
    const callees = syntax.callees.get(`${line}:${column}`) ?? [];
    const link = receiver === "" ? undefined : callees.includes(`this.${receiver}.${member}`) ? "field" : callees.includes(`${receiver}.${member}`) ? "local" : undefined;
    const indexed = indexedDeclaration(body);
    const origin = link === undefined || indexed === undefined ? undefined : await originOf(link, indexed, receiver);
    if (link !== undefined && origin !== undefined) return { link, ...origin, ...replaceable };
    const holds = holdsAt(syntax.receiverBindings, line, column, member, receiver);
    if (holds === undefined) return { link: "none", ...replaceable };
    const type = await typeOf(body.file, holds);
    let declaration: ModelDeclaration | undefined;
    if (holds.kind === "object") declaration = (await declarations.list(body.file)).find((one) => one.startLine === holds.line && one.startColumn === holds.column - 1);
    if (holds.kind === "token") {
      const imported = (await importedDeclarations(body.file)).get(holds.name);
      const candidates = imported === undefined ? (await declarations.select(body.file, holds.name)) : (await declarations.list(imported.file)).filter(({ symbol }) => symbol?.id === imported.id);
      if (candidates.length === 1) declaration = candidates[0];
    }
    return { link: "syntax", holds, ...(type === undefined ? {} : { type }), ...(declaration === undefined ? {} : { declaration }), ...replaceable, ...(link === undefined ? { unspelled: true } : {}) };
  }

  const above = (type: GraphSymbol): GraphSymbol[] => [type, ...navigation.typesAround(type, "up").map((around) => around.type)];

  const binder: CallBinder = {
    receiverOf,
    fieldOf: (body, field) => originOf("field", body, field),
    async memberOfDeclaration(holder, member, place) {
      if (holder.symbol !== undefined && isClassKind(holder.kind)) {
        const target = await binder.memberOf(holder.symbol, member, place);
        return target === undefined ? undefined : (await declarations.list(target.file)).find(({ symbol }) => symbol?.id === target.id);
      }
      const branch = branchesOf(await declarations.semanticTree(holder.file)).find(({ declaration }) => declaration.id === holder.id);
      const children = branch?.children.filter(({ declaration }) => declaration.name === member) ?? [];
      return children.length === 1 ? children[0]!.declaration : undefined;
    },
    async memberOf(type, member) {
      for (const declaring of above(type).filter((candidate) => isOwnerKind(candidate.kind))) {
        const own = navigation.methodsOf(declaring).filter((method) => method.name === member);
        if (own.length === 1) return own[0];
        if (own.length > 1) return hasTyping(declaring.file, "structural") ? implementationOf(own, member, callablesIn) : undefined;
      }
      return undefined;
    },
    membersAbove(type, member) {
      return above(type)
        .filter((candidate) => isOwnerKind(candidate.kind))
        .flatMap((candidate) => navigation.methodsOf(candidate).filter((method) => method.name === member).sort((a, b) => a.file.localeCompare(b.file) || a.startLine - b.startLine));
    },
    declares(type, member) {
      if (type === undefined) return false;
      const owners = navigation.ownersOf(member);
      return above(type).some((candidate) => owners.some((owner) => owner.id === candidate.id));
    },
  };
  return binder;
}
