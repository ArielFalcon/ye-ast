import { EDGE_POLICY, isValueMember } from "../../domain/impact/edge-policy.ts";
import { hasTyping } from "../../domain/languages/profiles.ts";
import { joinsFact } from "../../domain/shared/code-node.ts";
import type { CodeGraphReader, GraphNodeId, GraphSymbol } from "../../ports/code-graph.port.ts";
import type { ImportOrigins, MemberUse } from "../../ports/import-origins.port.ts";
import type { MemberPlaces } from "../../ports/type-bindings.port.ts";
import type { ComponentTemplate, RelationExtraction } from "../relations/relation-extractor.ts";
import type { CallBinder } from "./call-binder.ts";
import type { GraphNavigation } from "./graph-navigation.ts";
import { innermost, type HeldUse } from "./written-uses.ts";

/** A place that uses a member, held by the declaration that writes it; `resource` when that is a component and the place its template, `typed` when only the type of what a template calls it on says so. */
export interface HeldMemberUse extends HeldUse {
  typed?: true;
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
  places: () => Promise<MemberPlaces>;
  /** The templates of the repository's components, and the bindings of their host elements. */
  templates: readonly ComponentTemplate[];
  hosts?: RelationExtraction["hosts"] | undefined;
  /**
   * Whether a request names the member. The component whose template names a method of its own holds it already (ADR-0017),
   * so only an answer about that method says where; and only such an answer asks who may read the member on a value nothing types.
   */
  isNamed: (node: GraphSymbol) => boolean;
}

export function createMemberUses({ store, navigation, binder, origins, places, templates, hosts = [], isNamed }: MemberUsesDeps): MemberUsesReader {
  const holders: readonly string[] = EDGE_POLICY.memberUses.from;
  const symbols = new Map<string, readonly GraphSymbol[]>();
  const symbolsIn = (file: string): readonly GraphSymbol[] => {
    const known = symbols.get(file) ?? store.symbolsInFiles([file]);
    symbols.set(file, known);
    return known;
  };
  const holderOf = ({ file, line, column, component }: MemberUse): GraphSymbol | undefined =>
    component !== undefined ? symbolsIn(component.path).find((candidate) => joinsFact(candidate, component)) : innermost(symbolsIn(file).filter(({ kind }) => holders.includes(kind)), { line, column: column - 1 }) ?? symbolsIn(file).find(({ kind }) => kind === EDGE_POLICY.fileKind);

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
  /** A template nobody can read may name any member of its component. */
  const unreadTemplatesOf = (node: GraphSymbol): Omit<HeldUse, "from">[] => {
    const unread = templates.filter(({ unreadable }) => unreadable !== undefined);
    if (unread.length === 0) return [];
    const classes = classesOf(node);
    return unread.flatMap(({ component, unreadable }) => (classes.some((candidate) => joinsFact(candidate, component)) ? [{ node, file: unreadable!.path, line: unreadable!.line, name: node.name }] : []));
  };

  return {
    async into(members, signal) {
      const held = new Map<GraphNodeId, readonly HeldMemberUse[]>();
      const unsettled: Omit<HeldUse, "from">[] = [];
      const beside: HeldMemberUse[] = [];
      const rendered = new Set([...templates, ...hosts].flatMap(({ properties = [] }) => properties.map(({ name }) => name)));
      const asked = members.filter((node) => isValueMember(node) || (node.kind === "method" && hasTyping(node.file, "structural")));
      const sites = asked.map(({ file, startLine, endLine, name }) => ({ file, startLine, endLine, name, ...(rendered.has(name) ? { rendered: true as const } : {}) }));
      const answers = asked.length === 0 ? [] : (await origins.memberUses?.(sites, places, signal)) ?? [];
      for (const [index, node] of asked.entries()) {
        const answer = answers[index];
        const holdsValue = isValueMember(node);
        if (answer?.kind !== "uses") {
          if (holdsValue) unsettled.push({ node, file: node.file, line: node.startLine, name: node.name });
          continue;
        }
        /** The binder of the calls owns what a class does with a member the index holds as a method: a call of it, and a write that may replace what it runs (ADR-0108). */
        const isRead = ({ called, component }: MemberUse): boolean => holdsValue || component !== undefined || called !== true;
        const open = await Promise.all(answer.open.filter((use) => isRead(use) && (holdsValue || use.component !== undefined || use.writes !== true)).map(async (use) => ({ use, verdict: await settledThrough(node, holderOf(use), use.through) })));
        const own = holdsValue ? [] : classesOf(node);
        const bound = [...answer.uses.filter(isRead), ...open.filter(({ verdict }) => verdict === "ours").map(({ use }) => use)];
        const uses = bound.flatMap((use): HeldMemberUse[] => {
          const from = holderOf(use);
          if (from === undefined) return [];
          const calls = use.called === true && !holdsValue;
          const isOwn = !holdsValue && use.component !== undefined && own.some(({ id }) => id === from.id);
          if (isOwn && !isNamed(node)) return [];
          return [{ node, from, file: use.file, line: use.line, name: node.name, ...(calls ? { calls } : {}), ...(calls && !isOwn ? { typed: true as const } : {}), ...(use.writes === true ? { writes: true as const } : {}), ...(use.file === from.file ? {} : { resource: use.file }) }];
        });
        if (holdsValue) held.set(node.id, uses);
        else beside.push(...uses);
        /** A use the index holds no declaration for is a place all the same. */
        const unplaced = [...open.filter(({ use, verdict }) => verdict === "open" && (use.called === true || isNamed(node))).map(({ use }) => use), ...bound.filter((use) => holderOf(use) === undefined)];
        unsettled.push(...unplaced.map(({ file, line }) => ({ node, file, line, name: node.name })), ...unreadTemplatesOf(node));
      }
      return { held, beside, unsettled };
    },
  };
}
