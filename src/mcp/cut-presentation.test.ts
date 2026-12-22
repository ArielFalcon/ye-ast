import { test } from "node:test";
import assert from "node:assert/strict";
import { renderImpact as renderImpactText, renderImporters } from "./render.ts";
import { readInFull } from "./presentation/migration.testing.ts";
import { SCHEMA, type Fact, type Cut } from "../core/domain/shared/fact.ts";
import type { ImpactValue } from "../core/domain/impact/impact-fact.ts";
import type { ImportersValue } from "../core/domain/impact/importers-fact.ts";

const renderImpact = readInFull(renderImpactText);

const base = { schema: SCHEMA, snapshot: { repo: "repo", kind: "sha" as const, sha: "abc" }, producer: { name: "test", version: "1" }, inputs: { trust: "untrusted" as const, scope: "s", declaredScope: { languages: [], frameworks: [], include: [], exclude: [] }, content: "c", config: "c", declaredConfig: {}, engines: {} }, evidence: [] };
const value: ImpactValue = { seeds: [], symbols: [], entrypoints: [], cost: { expansionsUsed: 0 } };
const longAnchor = (index: number) => `src/features/very-long-repository-relative-path/consumer-${index}.ts::Consumer.load`;
const makeCut = (index: number): Cut => ({ kind: "unresolved-link", at: [longAnchor(index), `src/reference.ts:${index + 1} reason-${index}`], limit: index, reason: "callee-unknown", reach: { kind: "anything" } });

test("detailed cut rows carry their position in the recorded cuts, with their anchor, limit and places", () => {
  const first = makeCut(0);
  const cuts: [Cut, ...Cut[]] = [first, makeCut(1), { ...first, at: [first.at[0]!, "src/other.ts:8 different-reason"], limit: 17 }, ...Array.from({ length: 9 }, (_, i) => makeCut(i + 2)), { kind: "depth", at: ["base:same.ts::f"], limit: 2, reason: "depth", reach: { kind: "anything" } }, { kind: "hub", at: ["head:same.ts::f"], limit: 300, reason: "hub", reach: { kind: "anything" } }];
  const fact: Fact<ImpactValue> = { ...base, status: "partial", cuts, value };
  const before = structuredClone(fact);
  const text = renderImpact(fact, "details");
  const lines = text.split("\n");
  cuts.forEach((cut, cutIndex) => {
    const at = lines.findIndex((line) => line.startsWith(`  ${cutIndex}. `));
    assert.match(lines[at]!, new RegExp(`${cut.kind}.*limit ${cut.limit}\\b`));
    assert.deepEqual(lines.slice(at + 1, at + 1 + cut.at.length).map((line) => line.trim()), cut.at);
  });
  assert.deepEqual(fact, before);
});

test("a place's path ends at its line, so a path or a reason holding spaces keeps them in every view of its cut", () => {
  const cuts: [Cut, ...Cut[]] = [
    { kind: "unresolved-link", at: ["src/svc.ts::Service.read", "src/my app/a.ts:12 this.svc.read", "src/my app/a.ts:30 this.svc.read"], reason: "hidden-caller", reach: { kind: "anything" } },
    { kind: "unresolved-link", at: ["src/my app/b.ts", "src/my app/b.ts:4 import outside module traversal (offset 9)"], reason: "callee-unknown", reach: { kind: "anything" } },
  ];
  const importers: Fact<ImportersValue> = { ...base, status: "partial", cuts, value: { files: [] } };

  assert.match(renderImporters(importers, "summary"), /unresolved-link hidden-caller/);
  const details = renderImporters(importers, "details");
  assert.match(details, /^ {4}src\/svc\.ts::Service\.read\n {4}src\/my app\/a\.ts:12 this\.svc\.read\n {4}:30 this\.svc\.read$/m);
  assert.match(renderImpactText({ ...base, status: "partial", cuts, value }, "details"), /^ {4}src\/my app\/b\.ts\n {4}:4 import outside module traversal \(offset 9\)$/m);
});
