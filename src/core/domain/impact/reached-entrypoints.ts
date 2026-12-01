import type { Entrypoint } from "../entrypoints/entrypoint.ts";
import { compareText, joinsFact, type CodeNode } from "../shared/code-node.ts";
import { canonicalJson } from "../shared/canonical-json.ts";
import { declarationSpan } from "../shared/fact.ts";
import type { Finding } from "../shared/fact.ts";
import { handlerOf } from "./changed-entrypoints.ts";
import type { ReachedEntrypoint } from "./impact-fact.ts";

export interface ReachedNode extends CodeNode {
  depth: number;
  confidence: number;
  seeds: readonly number[];
}

/**
 * The entrypoints the change reaches: those whose handler is a reached node, joined by the one join of facts to the
 * graph; a UI route whose own guard, resolver or leave guard is a reached node, joined by that declaration's file and
 * name (a guard is a top-level declaration, unique by name in its module); and, for an entrypoint the extractor could
 * not read whole, the innermost reached declaration at each location it names. An entrypoint is reported once: at the
 * shallowest depth, the strongest confidence and every seed of the nodes that serve or guard it.
 */
export function reachedEntrypoints(findings: readonly Finding<Entrypoint>[], reached: readonly ReachedNode[]): ReachedEntrypoint[] {
  const found = new Map<string, ReachedEntrypoint>();
  const add = (entry: ReachedEntrypoint): void => {
    const key = JSON.stringify([entry.kind, entry.name, entry.handler.path, entry.handler.symbol, entry.handler.line]);
    const held = found.get(key);
    found.set(key, held === undefined ? entry : merge(held, entry));
  };
  for (const finding of findings) {
    if (finding.status === "complete") {
      const handler = handlerOf(finding.value);
      if (handler === undefined) continue;
      const guards = finding.value.kind === "ui-route" ? [...finding.value.guards, ...(finding.value.resolvers ?? []), ...(finding.value.exitGuards ?? [])] : [];
      const guarding = reached.filter((candidate) => guards.some((guard) => guard.path === candidate.file && guard.name === candidate.name));
      const declaredAt = finding.value.kind === "ui-route" ? finding.evidence[0] : undefined;
      for (const node of [...reached.filter((candidate) => joinsFact(candidate, { path: handler.path, line: handler.line, symbol: handler.symbol })), ...guarding]) {
        add({ kind: finding.value.kind, name: finding.value.name, handler, depth: node.depth, confidence: node.confidence, seeds: node.seeds, ...(declaredAt === undefined ? {} : { declaredAt }) });
      }
    } else {
      for (const place of finding.evidence) {
        const holding = reached.filter((candidate) => joinsFact(candidate, { path: place.path, line: place.line }));
        const innermost = holding.toSorted((a, b) => span(a) - span(b))[0];
        if (innermost !== undefined) add({ kind: "unknown", handler: { path: innermost.file, symbol: innermost.name, line: innermost.startLine, ...declarationSpan(innermost.startLine, innermost.endLine) }, depth: innermost.depth, confidence: innermost.confidence, seeds: innermost.seeds, observations: [finding] });
      }
    }
  }
  return [...found.values()].sort(compareEntries);
}

function span(node: CodeNode): number {
  return node.endLine - node.startLine;
}

function merge(a: ReachedEntrypoint, b: ReachedEntrypoint): ReachedEntrypoint {
  const context = { depth: Math.min(a.depth, b.depth), confidence: Math.max(a.confidence, b.confidence), seeds: [...new Set([...a.seeds, ...b.seeds])].sort((x, y) => x - y) };
  if (a.kind === "unknown" && b.kind === "unknown") {
    const observations = new Map([...a.observations, ...b.observations].map((observation) => [canonicalJson(observation), observation]));
    const sorted = [...observations.entries()].sort(([left], [right]) => compareText(left, right)).map(([, observation]) => observation);
    return { ...a, ...context, observations: [sorted[0]!, ...sorted.slice(1)] };
  }
  return { ...a, ...context };
}

function compareEntries(a: ReachedEntrypoint, b: ReachedEntrypoint): number {
  return compareText(a.kind, b.kind) || compareText(a.name ?? "", b.name ?? "") || compareText(a.handler.path, b.handler.path) || compareText(a.handler.symbol, b.handler.symbol) || a.handler.line - b.handler.line;
}
