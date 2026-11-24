import { test } from "node:test";
import assert from "node:assert/strict";
import type { RemovedDeclaration } from "../../domain/change/seeds.ts";
import { declarationAnchor, declarationUseKey, referenceKey, type RemovalCandidate } from "../../domain/impact/impact-cuts.ts";
import type { GraphNodeId, GraphSymbol, GraphUnresolvedReference } from "../../ports/code-graph.port.ts";
import type { CallBindings, SettledBinding } from "../navigation/call-binding.ts";
import type { ModelDeclaration } from "../navigation/declaration-model.ts";
import { fakeCodeGraph, fakeNode } from "../navigation/fake-code-graph.testing.ts";
import { removedNotUses } from "./removed-uses.ts";

function symbol(id: string, kind: string, file: string, start: number, end = start, name = id): GraphSymbol {
  return fakeCodeGraph([fakeNode(id, kind, file, start, end, name)], []).symbolsByIds([id as GraphNodeId])[0]!;
}

function reference(line: number, kind = "calls"): GraphUnresolvedReference {
  return { from: "caller" as GraphNodeId, name: "this.store.write", kind, file: "src/owner.ts", line, column: 0, candidates: [] };
}

function binderAnswering(answers: Readonly<Record<number, SettledBinding>>): CallBindings {
  const boundCalls: CallBindings["boundCalls"] = async (calls) => calls.map(({ reference: call }) => answers[call.line] ?? { kind: "unbound", form: "member", candidates: [], attributed: [], cause: "unproven" });
  return { boundCalls } as unknown as CallBindings;
}

test("a reference the binder places on another declaration, or outside the repository, is no use; one it places on the removed anchor, or leaves unbound, is", async () => {
  const syntaxMember: ModelDeclaration = { id: "syntax:src/sub.ts::write", file: "src/sub.ts", name: "write", kind: "method", startLine: 2, endLine: 2, startColumn: 0, endColumn: 5 };
  const answers: Readonly<Record<number, SettledBinding>> = {
    3: { kind: "declaration", link: "declared-receiver", target: symbol("Kept", "method", "src/store.ts", 3, 4, "write") },
    4: { kind: "outside", form: "chain", origin: { kind: "external", module: "lib" } },
    5: { kind: "declaration", link: "own-member", target: symbol("Own", "method", "src/old.ts", 9, 9, "write") },
    6: { kind: "unbound", form: "member", candidates: [], attributed: [], cause: "unproven" },
    7: { kind: "receiver", proof: { link: "none" }, candidates: [], attributed: [], target: symbol("Sub", "method", "src/sub.ts", 2, 2, "write") },
    8: { kind: "receiver", proof: { link: "none", replaceable: true }, candidates: [], attributed: [], declaration: syntaxMember },
    9: { kind: "receiver", proof: { link: "none" }, candidates: [], attributed: [], declaration: syntaxMember },
    10: { kind: "receiver", proof: { link: "external", holds: "lib" }, candidates: [], attributed: [], outside: true, dispatch: { type: "lib.Api" } },
    11: { kind: "receiver", proof: { link: "external", holds: "lib" }, candidates: [], attributed: [], outside: true },
    13: { kind: "outside", form: "bare", origin: { kind: "external", module: "lib" } },
  };
  const removed: RemovedDeclaration = { file: "src/old.ts", name: "write" };
  const references = [3, 4, 5, 6, 7, 8, 9, 10, 11].map((line) => reference(line)).concat(reference(13, "extends"));
  const candidates: RemovalCandidate[] = references.map((held) => ({ reference: held, declaration: removed }));
  const store = fakeCodeGraph([fakeNode("caller", "function", "src/owner.ts", 1, 20)], [], []);

  const notUses = await removedNotUses({ candidates, references, bindings: binderAnswering(answers), store });

  const anchor = declarationAnchor(removed.file, removed.name);
  assert.deepEqual([...notUses].sort(), [3, 4, 7, 9, 11].map((line) => declarationUseKey(anchor, referenceKey(reference(line))!)).sort());
});
