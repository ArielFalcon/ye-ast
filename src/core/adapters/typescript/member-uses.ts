import ts from "typescript";
import { compareText } from "../../domain/shared/code-node.ts";
import type { MemberUse, MemberUses, ValueMemberSite } from "../../ports/import-origins.port.ts";
import type { MemberPlace, MemberPlaces } from "../../ports/type-bindings.port.ts";

/** Whether the member at the site is one its class or interface declares as a method. */
export function declaresMethod(tree: ts.SourceFile, { startLine, endLine, name }: ValueMemberSite): boolean {
  const declares = (node: ts.Node): boolean => {
    if (tree.getLineAndCharacterOfPosition(node.end).line + 1 < startLine || tree.getLineAndCharacterOfPosition(node.pos).line + 1 > endLine) return false;
    if ((ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) && node.name.getText(tree) === name) return true;
    return ts.forEachChild(node, (child) => declares(child) || undefined) ?? false;
  };
  return declares(tree);
}

const byPlace = (a: MemberUse, b: MemberUse): number => compareText(a.file, b.file) || a.line - b.line || a.column - b.column;

/**
 * `ImportOrigins.memberUses` for TypeScript sources, looked up in the places the compiler bound. A place uses the member
 * when it names the member, or the one of a type the member's class or interface extends or implements; a member of the
 * same name in a type below is a use too, since it answers to the member. A place nothing types is open to every member
 * of its name, whatever project it is in, and an object nothing gives a type is open to those of the types it would fit.
 */
export function memberUsesIn({ members, places }: MemberPlaces): (site: ValueMemberSite) => MemberUses {
  const declared = Map.groupBy(members.map((member, index) => ({ ...member, index })), ({ name }) => name);
  const named = Map.groupBy(places, ({ name }) => name);
  return ({ file, startLine, endLine, name }) => {
    const member = declared.get(name)?.filter((candidate) => candidate.file === file && startLine <= candidate.line && candidate.line <= endLine).toSorted((a, b) => a.line - b.line || a.column - b.column)[0];
    if (member === undefined) return { kind: "unknown" };
    const own = new Set([member.index, ...member.same]);
    const answered = new Set([...own, ...member.above]);
    const reachable = <T extends { file: string }>(found: readonly T[]): readonly T[] => (member.enclosed === true ? found.filter((each) => each.file === file) : found);
    const uses: MemberUse[] = reachable(declared.get(name)!).flatMap(({ index, above, file: at, line, column, writes }) => (!own.has(index) && above.some((each) => own.has(each)) ? [{ file: at, line, column, ...(writes === true ? { writes } : {}) }] : []));
    const open: MemberUse[] = [];
    /** A read that calls nothing, on a value nothing types, is no sign of a method. */
    const read = reachable(named.get(name) ?? []).filter(({ called, of }) => member.method !== true || of !== undefined || called === true);
    for (const place of read) {
      const { of, mayBe, exact } = place;
      if (of !== undefined ? of.some((each) => (exact === true ? own : answered).has(each)) : false) uses.push(useAt(place));
      else if (of === undefined && (mayBe === undefined || mayBe.some((each) => own.has(each)))) open.push(useAt(place));
    }
    return { kind: "uses", uses: uses.toSorted(byPlace), open: open.toSorted(byPlace), ...(member.enclosed === true ? { enclosed: true as const } : {}) };
  };
}

function useAt({ file, line, column, writes, called, through, component }: MemberPlace): MemberUse {
  return { file, line, column, ...(writes === true ? { writes } : {}), ...(called === true ? { called } : {}), ...(through === undefined ? {} : { through }), ...(component === undefined ? {} : { component }) };
}
