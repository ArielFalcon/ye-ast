import { test } from "node:test";
import { canonicalJson } from "../../core/domain/shared/canonical-json.ts";
import { assertDeterministic, assertNoFactLost, assertRowsResolve, assertSummaryWithinDetails } from "./migration.testing.ts";
import { write } from "./writer.ts";
import { present } from "./families/consequences.ts";
import { consequencesFixture } from "./families/consequences.fixtures.testing.ts";
import { LEGACY } from "./families/consequences.legacy.testing.ts";
import { expandFull } from "../full-projection.testing.ts";
import { projectFull, type Json } from "../full-projection.ts";

const presentation = present(consequencesFixture);
const normalize = (text: string) => text.replace(/@(?:base|head) /g, "").replace(/\b(?:api|web):(?=\S)/g, "").replace(/handler \d+ (\S+)/g, "-> $1;").replace(/\); derivation/g, ") derivation");
const texts = { summary: normalize(write(presentation, "summary").text), details: normalize(write(presentation, "details").text) };

test("consequences preserve the legacy identities and summary is a subset of details", () => {
  for (const mode of ["summary", "details"] as const) {
    // The legacy extractor mistakes 'via src/client.ts' for an annotation.
    assertNoFactLost(mode, LEGACY[mode].filter(token => token !== "via src"), texts);
  }
  assertSummaryWithinDetails(presentation);
  assertDeterministic(() => present(consequencesFixture));
});

test("consequences rows resolve to the full projection", () => {
  const projected = expandFull("contract_consequences", projectFull("contract_consequences", JSON.parse(JSON.stringify(consequencesFixture)) as Json).fields) as unknown as typeof consequencesFixture;
  if (projected.status === "unknown") throw new Error("fixture lost its value");
  const value = projected.value;
  const keys = new Map<string, Set<string>>();
  const add = (section: string, key: string) => { const items = keys.get(section) ?? new Set<string>(); items.add(key); keys.set(section, items); };
  for (const answer of value.answers) {
    add("value.answers", canonicalJson(answer.hypothesis));
    for (const finding of answer.findings) {
      const key = canonicalJson(finding);
      add("value.answers", key);
      if (finding.status === "complete") {
        add("value.answers", `${key}\0call`); add("value.answers", `${key}\0handler`);
        if (finding.value.verdict.kind === "incompatible" && typeof finding.value.verdict.witness !== "string") add("value.answers", `${key}\0witness`);
      }
    }
  }
  const change = value.change;
  if (change !== undefined) {
    add("value.change", canonicalJson([change.base, change.head, change.snapshots]));
    if (change.derivation.status !== "unknown") {
      for (const item of change.derivation.value.differences) add("value.change.derivation.value.differences", canonicalJson([item, change.snapshots]));
      for (const item of change.derivation.value.frontiers) add("value.change.derivation.value.frontiers", canonicalJson([item, change.snapshots]));
    }
  }
  const cuts = (section: string, values: readonly { kind: string; reason?: string; subReason?: string; limit?: number; at: readonly string[]; cause?: readonly string[] }[]) => values.forEach(cut => {
    const key = ["cut", cut.kind, cut.reason, cut.subReason ?? "", String(cut.limit ?? ""), cut.at.join("\u0001")].join("\0");
    add(section, key); for (const at of [...cut.at, ...(cut.cause ?? [])]) add(section, `${key}\0${at}`);
  });
  if (projected.status === "partial") cuts("cuts", projected.cuts);
  if (change?.derivation.status === "partial") cuts("value.change.derivation.cuts", change.derivation.cuts);
  assertRowsResolve(presentation, (section, key) => keys.get(section)?.has(key) === true);
});
