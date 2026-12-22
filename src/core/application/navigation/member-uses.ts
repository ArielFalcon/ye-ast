import { EDGE_POLICY, isValueMember } from "../../domain/impact/edge-policy.ts";
import { hasTyping, profileOf } from "../../domain/languages/profiles.ts";
import { joinsFact } from "../../domain/shared/code-node.ts";
import type { CodeGraphReader, GraphNodeId, GraphSymbol } from "../../ports/code-graph.port.ts";
import type { ImportOrigins, MemberUse } from "../../ports/import-origins.port.ts";
import type { ComponentTemplate } from "../relations/relation-extractor.ts";
import type { CallBinder } from "./call-binder.ts";
import type { GraphNavigation } from "./graph-navigation.ts";
import { innermost, type HeldUse } from "./written-uses.ts";

/** A place that uses a member, held by the declaration that writes it; `resource` when that is a component and the place its template. */
export interface HeldMemberUse extends HeldUse {
  calls?: true;
  writes?: true;
  resource?: string;
}

/**
 * Who reads and who writes a member that holds a value, as its language pack binds it (ADR-0176). `held`: by member, every
 * place, under the innermost declaration around it, the file for a statement outside every one; a member the pack does not
 * read has no entry. `unsettled`: the places that spell the member's name on a receiver the sources do not type, and the
 * member's own place where the pack reads none. `beside`: what the index does not record of a member it holds as a method:
 * the uses its component's template makes of it, and every use of a property whose initializer is or calls a function.
 */
export interface MemberUseReading {
  held: ReadonlyMap<GraphNodeId, readonly HeldMemberUse[]>;
  beside: readonly HeldMemberUse[];
  unsettled: readonly Omit<HeldUse, "from">[];
}

export interface MemberUsesReader {
  into(members: readonly GraphSymbol[], signal?: AbortSignal): Promise<MemberUseReading>;
}

export interface MemberUsesDeps {
  store: CodeGraphReader;
  navigation: Pick<GraphNavigation, "ownersOf" | "typesAround" | "membersOf">;
  /** What a field the compiler does not type holds; absent where nothing binds receivers. */
  binder?: Pick<CallBinder, "fieldOf" | "declares"> | undefined;
  origins: Pick<ImportOrigins, "memberUses">;
  /** The templates of the repository's components. */
  templates: readonly ComponentTemplate[];
}

export function createMemberUses({ store, navigation, binder, origins, templates }: MemberUsesDeps): MemberUsesReader {
  const holders: readonly string[] = EDGE_POLICY.memberUses.from;
  const symbols = new Map<string, readonly GraphSymbol[]>();
  const symbolsIn = (file: string): readonly GraphSymbol[] => {
    const known = symbols.get(file) ?? store.symbolsInFiles([file]);
    symbols.set(file, known);
    return known;
  };
  const holderOf = ({ file, line, column }: MemberUse): GraphSymbol | undefined =>
    innermost(symbolsIn(file).filter(({ kind }) => holders.includes(kind)), { line, column: column - 1 }) ?? symbolsIn(file).find(({ kind }) => kind === EDGE_POLICY.fileKind);

  /** The classes a member belongs to: the one that declares it, and those below it that do not declare it again. */
  const classesOf = (node: GraphSymbol): GraphSymbol[] =>
    navigation.ownersOf(node).flatMap((owner) => [owner, ...navigation.typesAround(owner, "down").map(({ type }) => type).filter((type) => !navigation.membersOf(type).some(({ name }) => name === node.name))]);
  /**
   * A place the compiler does not type for want of an installed package, read by what the field it goes through is
   * injected with: the member's when that class has it, or is a type above it, and nothing's otherwise.
   */
  const settledThrough = async (node: GraphSymbol, from: GraphSymbol | undefined, through: string | undefined): Promise<"ours" | "other" | "open"> => {
    const held = from === undefined || through === undefined ? undefined : await binder?.fieldOf(from, through);
    if (held === undefined) return "open";
    const { type } = held;
    if (type === undefined) return "class" in held.holds ? "open" : "other";
    const isAbove = navigation.ownersOf(node).some((owner) => navigation.typesAround(owner, "up").some((above) => above.type.id === type.id));
    return isAbove || binder?.declares(type, node) === true ? "ours" : "other";
  };
  /** A name a template reads on its component is the component's member; one it reads on another value is not typed here. */
  const inTemplates = (node: GraphSymbol, enclosed: boolean): { held: HeldMemberUse[]; open: Omit<HeldUse, "from">[] } => {
    const held: HeldMemberUse[] = [];
    const open: Omit<HeldUse, "from">[] = [];
    const classes = classesOf(node);
    for (const { component, lines, properties = [], unreadable } of templates) {
      const from = classes.find((candidate) => joinsFact(candidate, component));
      if (profileOf(component.path) !== profileOf(node.file)) continue;
      if (from !== undefined && unreadable !== undefined) open.push({ node, file: unreadable.path, line: unreadable.line, name: node.name });
      if (lines === undefined) continue;
      for (const { line, name, own, called, writes } of properties) {
        if (name !== node.name) continue;
        const place = { node, file: lines.path, line, name };
        if (!own && !enclosed && (isValueMember(node) || called !== true)) open.push(place);
        else if (own && from !== undefined) held.push({ ...place, from, ...(called === true && !isValueMember(node) ? { calls: called } : {}), ...(writes === true ? { writes } : {}), ...(lines.path === from.file ? {} : { resource: lines.path }) });
      }
    }
    return { held, open };
  };

  return {
    async into(members, signal) {
      const held = new Map<GraphNodeId, readonly HeldMemberUse[]>();
      const unsettled: Omit<HeldUse, "from">[] = [];
      const beside: HeldMemberUse[] = [];
      const asked = members.filter((node) => isValueMember(node) || (node.kind === "method" && hasTyping(node.file, "structural")));
      const answers = asked.length === 0 ? [] : (await origins.memberUses?.(asked.map(({ file, startLine, endLine, name }) => ({ file, startLine, endLine, name })), signal)) ?? [];
      for (const [index, node] of asked.entries()) {
        const answer = answers[index];
        if (answer?.kind !== "uses") {
          if (isValueMember(node)) unsettled.push({ node, file: node.file, line: node.startLine, name: node.name });
          else beside.push(...inTemplates(node, true).held);
          continue;
        }
        const rendered = inTemplates(node, answer.enclosed === true);
        /** The binder of the calls owns a call of a member the index holds as a method, and a write that may replace what it runs (ADR-0108). */
        const read = ({ called }: MemberUse): boolean => isValueMember(node) || called !== true;
        const open = await Promise.all(answer.open.filter((use) => read(use) && (isValueMember(node) || use.writes !== true)).map(async (use) => ({ use, verdict: await settledThrough(node, holderOf(use), use.through) })));
        const written = [...answer.uses.filter(read), ...open.filter(({ verdict }) => verdict === "ours").map(({ use }) => use)].flatMap((use): HeldMemberUse[] => {
          const from = holderOf(use);
          return from === undefined ? [] : [{ node, from, file: use.file, line: use.line, name: node.name, ...(use.writes === true ? { writes: true as const } : {}) }];
        });
        if (isValueMember(node)) held.set(node.id, [...written, ...rendered.held]);
        else beside.push(...written, ...rendered.held);
        unsettled.push(...open.filter(({ verdict }) => verdict === "open").map(({ use: { file, line } }) => ({ node, file, line, name: node.name })), ...rendered.open);
      }
      return { held, beside, unsettled };
    },
  };
}
