import { EDGE_POLICY, isOwnerKind } from "../../domain/impact/edge-policy.ts";
import { hasTyping } from "../../domain/languages/profiles.ts";
import type { CodeGraphReader, GraphSymbol } from "../../ports/code-graph.port.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { ImportOrigins, UseSite } from "../../ports/import-origins.port.ts";
import type { DeclarationModel } from "./declaration-model.ts";
import { declarationAt } from "./import-bindings.ts";
import { contains, innermost, type HeldUse } from "./written-uses.ts";

/**
 * The places that name a type of a nominal language as the qualifier of what follows it: `X.m()`, `X.VALUE.name()`,
 * `X::m`. The index ends such a use at the member, or records nothing of it when it holds no such member
 * (`X.values()`), so the type itself is read from the sources. `held`: by the innermost declaration that may hold the
 * use. `unsettled`: the places the index holds no such declaration around, and those where the file's scoping leaves
 * several types the name could be, at each of them.
 */
export interface QualifiedUses {
  into(types: readonly GraphSymbol[], signal?: AbortSignal): Promise<{ held: readonly HeldUse[]; unsettled: readonly Omit<HeldUse, "from">[] }>;
}

export interface QualifiedUsesDeps {
  store: CodeGraphReader;
  declarations: DeclarationModel;
  sources: readonly SourceFile[];
  origins: Pick<ImportOrigins, "rootBindings">;
}

/** Whether a declaration is a type whose qualified uses the sources state and the index does not. */
export function namesByQualifier({ kind, file }: GraphSymbol): boolean {
  return isOwnerKind(kind) && hasTyping(file, "nominal");
}

export function createQualifiedUses({ store, declarations, sources, origins }: QualifiedUsesDeps): QualifiedUses {
  const nominal = sources.filter(({ path }) => hasTyping(path, "nominal"));
  const holders: readonly string[] = EDGE_POLICY.qualifiedUses.from;

  return {
    async into(types, signal) {
      const byName = Map.groupBy(types.filter(namesByQualifier), ({ name }) => name);
      if (byName.size === 0) return { held: [], unsettled: [] };
      /** The first name of a chain, as the text spells it; what binds it there, if it is code, is the reader's answer. */
      const written = new RegExp(`(?<![.\\w$])(?:${[...byName.keys()].map((name) => name.replaceAll("$", "\\$")).join("|")})(?=\\s*(?:\\.|::))`, "g");
      const sites = nominal.flatMap(({ path, content }) => {
        const found = [...content.matchAll(written)];
        if (found.length === 0) return [];
        const starts = [0, ...[...content.matchAll(/\n/g)].map((end) => end.index + 1)];
        const around = store.symbolsInFiles([path]).filter(({ kind }) => holders.includes(kind));
        return found.map(({ 0: name, index }) => {
          const line = starts.findLastIndex((start) => start <= index) + 1;
          const at = { line, column: index - starts[line - 1]! };
          return { file: path, name, ...at, from: innermost(around, at) };
        });
      });
      const bindings = sites.length === 0 ? [] : await origins.rootBindings(sites.map(({ file, line, column, name, from }): UseSite => ({ file, line, column: column + 1, spelled: name, owner: { name: from?.name ?? "", line: from?.startLine ?? 0, endLine: from?.endLine ?? 0 } })), signal);
      const held: HeldUse[] = [];
      const unsettled: Omit<HeldUse, "from">[] = [];
      for (const [index, { file, line, column, name, from }] of sites.entries()) {
        const binding = bindings[index];
        if (binding?.kind !== "located" && binding?.kind !== "ambiguous") continue;
        const named = binding.kind === "located" ? [binding] : binding.among;
        const placed = named === undefined ? undefined : new Set((await Promise.all(named.map((type) => declarationAt(declarations, type.file, type.path)))).map((type) => type?.id));
        for (const node of byName.get(name)!) {
          const own = node.file === file && contains(node, { line, column });
          if (own || placed?.has(node.id) === false) continue;
          if (binding.kind === "located" && from !== undefined) held.push({ node, file, line, name, from });
          else unsettled.push({ node, file, line, name });
        }
      }
      return { held, unsettled };
    },
  };
}
