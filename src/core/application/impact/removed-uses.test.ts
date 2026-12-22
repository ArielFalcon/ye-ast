import { test } from "node:test";
import assert from "node:assert/strict";
import type { RemovedDeclaration } from "../../domain/change/seeds.ts";
import { declarationAnchor, declarationUseKey, referenceKey, type RemovalCandidate } from "../../domain/impact/impact-cuts.ts";
import type { GraphNodeId, GraphSymbol, GraphUnresolvedReference } from "../../ports/code-graph.port.ts";
import type { CallBindings, SettledBinding } from "../navigation/call-binding.ts";
import type { ModelDeclaration } from "../navigation/declaration-model.ts";
import { fakeCodeGraph, fakeNode } from "../navigation/fake-code-graph.testing.ts";
import { createOwnerRelation, removedNotUses } from "./removed-uses.ts";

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
    12: { kind: "receiver", proof: { link: "none" }, candidates: [], attributed: [], outside: true, dispatch: { type: "String", global: true, holds: "library" } },
    13: { kind: "outside", form: "bare", origin: { kind: "external", module: "lib" } },
  };
  const removed: RemovedDeclaration = { file: "src/old.ts", name: "write" };
  const references = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((line) => reference(line)).concat(reference(13, "extends"));
  const candidates: RemovalCandidate[] = references.map((held) => ({ reference: held, declaration: removed }));
  const store = fakeCodeGraph([fakeNode("caller", "function", "src/owner.ts", 1, 20)], [], []);

  const notUses = await removedNotUses({ candidates, references, bindings: binderAnswering(answers), store });

  const anchor = declarationAnchor(removed.file, removed.name);
  assert.deepEqual([...notUses].sort(), [3, 4, 7, 9, 11, 12].map((line) => declarationUseKey(anchor, referenceKey(reference(line))!)).sort());
});

test("owner evidence distinguishes unrelated receivers and same-anchor homonyms", async () => {
  const panel = symbol("panel", "class", "src/panel.ts", 1, 10, "Panel");
  const target = symbol("member", "method", "src/store.ts", 3, 3, "write");
  const references = [reference(5), reference(6)];
  const removed: RemovedDeclaration = { file: "src/store.ts", name: "write", owners: ["Store"] };
  const candidates = references.map((held) => ({ reference: held, declaration: removed }));
  const bindings = binderAnswering({
    5: { kind: "receiver", proof: { link: "local", holds: { class: { path: panel.file, symbol: panel.name, line: 1 } }, type: panel }, candidates: [], attributed: [] },
    6: { kind: "declaration", link: "own-member", target },
  });
  const store = fakeCodeGraph([fakeNode("caller", "function", "src/owner.ts", 1, 20)], [], []);
  const relation = { unrelated: () => true, ownersOf: () => ["Panel"] };
  const keys = references.map((ref) => declarationUseKey(declarationAnchor(removed.file, removed.name), referenceKey(ref)!));
  assert.deepEqual([...await removedNotUses({ candidates, references, bindings, store, relation })].sort(), keys.sort());
  const same = { ...removed, owners: ["Panel"] };
  assert.deepEqual([...await removedNotUses({ candidates: [{ reference: references[1]!, declaration: same }], references, bindings, store, relation })], []);
  assert.deepEqual([...await removedNotUses({ candidates, references, bindings, store, relation: { ...relation, unrelated: () => false, ownersOf: () => ["Store"] } })], []);
});


test("owner relation requires unique owners and closed unchanged unrelated hierarchies", () => {
  const nodes = [fakeNode("store", "class", "src/store.ts", 1, 5, "Store"), fakeNode("panel", "class", "src/panel.ts", 1, 5, "Panel")];
  const check = (edges: { from: string; to: string; kind: string }[] = [], changed = new Set<string>(), unplaced: readonly unknown[] = [], extra = nodes.slice(0, 0)) =>
    createOwnerRelation(fakeCodeGraph([...nodes, ...extra], edges), changed, () => unplaced).unrelated("panel" as GraphNodeId, "Store", "src/store.ts");
  assert.equal(check(), true);
  assert.equal(check([{ from: "panel", to: "store", kind: "extends" }]), false);
  assert.equal(check([{ from: "store", to: "panel", kind: "extends" }]), false);
  assert.equal(check([], new Set(), [{}]), false);
  assert.equal(check([], new Set(["src/panel.ts"])), false);
  assert.equal(check([{ from: "panel", to: "parent", kind: "extends" }], new Set(["src/parent.ts"]), [], [fakeNode("parent", "class", "src/parent.ts", 1, 5, "Parent")]), false);
  assert.equal(check([], new Set(), [], [fakeNode("duplicate", "class", "src/store.ts", 6, 9, "Store")]), false);
});
