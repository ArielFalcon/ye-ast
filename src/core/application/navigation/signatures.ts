import { handlerOf } from "../../domain/impact/changed-entrypoints.ts";
import type { Entrypoint } from "../../domain/entrypoints/entrypoint.ts";
import type { Handler } from "../../domain/entrypoints/http-route.ts";
import { joinsFact } from "../../domain/shared/code-node.ts";
import type { Finding } from "../../domain/shared/fact.ts";
import type { GraphSymbol } from "../../ports/code-graph.port.ts";
import type { DeclaredMemberNames, DeclaredMemberNamesReader } from "../../ports/declared-member-names.port.ts";
import type { DerivedFacts } from "../../ports/derived-facts.port.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { DeclarationModel } from "./declaration-model.ts";
import { NOTHING_DECLARED } from "./edge-targets.ts";

/** What the syntax of a source states, by path. */
export type SyntaxOf = (path: string) => Promise<DeclaredMemberNames>;

/** A declaration an answer names: one the index holds, or one only the syntax does. */
type Named = { id: string; file: string; symbol?: GraphSymbol };

const identityOf = ({ id, symbol }: Named): string => symbol?.id ?? id;

/** What each source's syntax states, read once per file; a path that is no source states nothing. */
export function syntaxOncePerFile(reader: DeclaredMemberNamesReader, sources: ReadonlyMap<string, SourceFile>, facts: DerivedFacts | undefined): SyntaxOf {
  const read = new Map<string, Promise<DeclaredMemberNames>>();
  return (path) => {
    const file = sources.get(path);
    if (file === undefined) return Promise.resolve(NOTHING_DECLARED);
    let held = read.get(path);
    if (held === undefined) {
      held = reader.memberNames(file, facts);
      read.set(path, held);
    }
    return held;
  };
}

/** The signature the model states for each of `named`, reading the files of those declarations and no other (ADR-0164). */
export async function signaturesOf(model: Pick<DeclarationModel, "list">, named: readonly Named[]): Promise<(declaration: Named) => { signature?: string }> {
  const signatures = new Map<string, string>();
  for (const file of new Set(named.map(({ file }) => file))) {
    for (const declaration of await model.list(file)) if (declaration.signature !== undefined) signatures.set(identityOf(declaration), declaration.signature);
  }
  return (declaration) => {
    const signature = signatures.get(identityOf(declaration));
    return signature === undefined ? {} : { signature };
  };
}

/** The handler with the signature of the one declaration of its simple name that holds its line; as it is where none or several do. */
export async function signHandler(handler: Handler, syntaxOf: SyntaxOf): Promise<Handler> {
  const around = (await syntaxOf(handler.path)).declarations.filter(({ name, span }) => joinsFact({ file: handler.path, name, startLine: span.start.line, endLine: span.end.line }, handler));
  const signature = around.length === 1 ? around[0]!.signature : undefined;
  return signature === undefined ? handler : { ...handler, signature };
}

/** Each entrypoint a finding states, with its handler or component signed. */
export async function signEntrypoints(findings: readonly Finding<Entrypoint>[], syntaxOf: SyntaxOf): Promise<readonly Finding<Entrypoint>[]> {
  return Promise.all(findings.map(async (finding) => {
    const handler = finding.status === "complete" ? handlerOf(finding.value) : undefined;
    if (finding.status !== "complete" || handler === undefined) return finding;
    const signed = await signHandler(handler, syntaxOf);
    return { ...finding, value: finding.value.kind === "ui-route" ? { ...finding.value, component: signed } : { ...finding.value, handler: signed } };
  }));
}
