import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson } from "../../core/domain/shared/canonical-json.ts";
import { linkIdentity } from "../../core/domain/topology/link.ts";
import { renderImpact, renderWorkspaceImpact } from "../render.ts";
import { expandFull } from "../full-projection.testing.ts";
import { projectFull, type Json } from "../full-projection.ts";
import type { ImpactValue } from "../../core/domain/impact/impact-fact.ts";
import type { Fact } from "../../core/domain/shared/fact.ts";
import { present, presentWorkspace, sections } from "./families/impact.ts";
import { IMPACT_FIXTURES } from "./families/impact.fixtures.testing.ts";
import { IMPACT_LEGACY } from "./families/impact.legacy.testing.ts";
import { workspaceImpactFixture } from "./families/workspace-impact.fixtures.testing.ts";
import { assertNoFactLost, assertRowsResolve, countedTokens } from "./migration.testing.ts";
import type { Place, Row } from "./model.ts";
import { write } from "./writer.ts";
import { plainText } from "./file-names.ts";
import { holderCount } from "./rows.ts";

for (const fixture of IMPACT_FIXTURES.filter((fixture) => !fixture.workspace)) {
  const { name, fact } = fixture;
  const presentation = present(fact);
  const texts = { summary: write(presentation, "summary").text, details: write(presentation, "details").text };
  const legacy = IMPACT_LEGACY[name]!;
  test(`impact migration ${name}: legacy identities survive, deterministic`, () => {
    const movedToDetails = new Set([...legacy.summary.filter((token) => token.startsWith("cut ") || token.startsWith("anchor ")), ...(fact.status === "unknown" ? [] : fact.value.symbols.flatMap((symbol) => symbol.via?.substitutes?.map((substitute) => `place ${substitute.at.file}:${substitute.at.line}`) ?? []))]);
    const comparable = { summary: texts.summary.replace(/@(?:base|head) /g, ""), details: texts.details.replace(/@(?:base|head) /g, "") };
    for (const mode of ["summary", "details"] as const) assertNoFactLost(mode, legacy[mode], comparable, { movedToDetails, counted: countedTokens(presentation) });
    assert.ok(Buffer.byteLength(texts.details) >= Buffer.byteLength(texts.summary));
    assert.equal(write(structuredClone(presentation), "details").text, texts.details);
  });
}

test("every place of a walk names its repository when the reply holds several", () => {
  const places = (rows: readonly Row[]): Place[] => rows.flatMap((row) => [...(row.place === undefined ? [] : [row.place]), ...(row.evidence ?? []), ...places(row.children ?? [])]);
  const walks = IMPACT_FIXTURES.flatMap((fixture) => fixture.workspace || fixture.fact.status === "unknown" ? [] : [sections(fixture.fact.value, "value", "shop")]);
  const found = [...walks.flat(), ...presentWorkspace(workspaceImpactFixture).sections].flatMap(({ rows }) => places(rows));
  assert.ok(found.some(({ path }) => path === "providers.ts"));
  assert.deepEqual(found.filter(({ repo }) => repo === undefined), []);
});

test("workspace impact sections use the same symbol, seed and reached-entrypoint mappings for each owner", () => {
  for (const fixture of IMPACT_FIXTURES) {
    if (!fixture.workspace || fixture.fact.status === "unknown") continue;
    for (const [repo, fact] of Object.entries(fixture.fact.value.sections)) {
      if (fact.status === "unknown" || fact.value.impact === undefined) continue;
      const mapped = sections(fact.value.impact, `value.sections.${repo}.value.impact`, repo);
      for (const section of mapped) for (const row of section.rows) if (row.place?.line !== undefined) assert.equal(row.place.repo, repo);
    }
  }
});

test("impact rows resolve to the same answer.json and retain declaration and association facts", () => {
  for (const fixture of IMPACT_FIXTURES) {
    if (fixture.workspace) continue;
    const fact = fixture.fact;
    const answer = expandFull("impact", projectFull("impact", JSON.parse(JSON.stringify(fact)) as Json).fields) as unknown as typeof fact;
    const mapped = present(fact);
    assertRowsResolve(mapped, resolver(answer));
    if (fact.status === "unknown") continue;
    const [start, uses, through, holders] = mapped.sections.filter((section) => section.id === "value.symbols").map(({ rows }) => [...rows]);
    fact.value.symbols.forEach((symbol) => {
      const isUse = symbol.via?.asked === true;
      const isHolder = holderCount(symbol.kind, symbol.via?.basis).counted !== undefined;
      const row = (isHolder ? holders! : symbol.depth === 0 ? start! : isUse ? uses! : through!).shift()!;
      assert.equal(row.place?.endLine, symbol.endLine);
      assert.equal(row.tier ?? 0, isUse ? 0 : symbol.depth);
      const stated = new Map(row.qualifiers?.map(({ name, value }) => [name, plainText(value ?? "")]));
      assert.equal(stated.get("depth"), symbol.depth === 0 || isUse ? undefined : String(symbol.depth));
      if (symbol.via !== undefined) assert.match(stated.get(isUse ? "of" : "via") ?? "", new RegExp(`${symbol.via.symbol.replaceAll(".", "\\.")}`));
      if (symbol.via?.substitutes !== undefined) assert.equal(row.children?.length, symbol.via.substitutes.length);
    });
    mapped.sections.find((section) => section.id === "value.entrypoints")!.rows.forEach((row, index) => {
      assert.equal(row.place?.endLine, fact.value.entrypoints[index]!.handler.endLine);
      const origins = row.qualifiers?.find(({ name }) => name === "origins")?.value;
      assert.equal(plainText(origins ?? ""), fact.value.entrypoints[index]!.seeds.map((seed) => fact.value.seeds[seed]!.symbol).join(", "));
    });
  }
});

function resolver(answer: Fact<ImpactValue>): (section: string, key: string) => boolean {
  return (section, key) => {
      const [repo, file, line, symbol] = key.split("\0");
      if (section === "cuts") return answer.status === "partial" && answer.cuts.some((cut) => key === ["cut", cut.kind, cut.reason, cut.subReason ?? "", String(cut.limit ?? ""), cut.at.join("\u0001")].join("\0") || cut.at.some((at) => key.endsWith(`\0${at}`)) || cut.cause?.some((at) => key.endsWith(`\0${at}`)) === true);
      if (answer.status === "unknown") return false;
      const value = answer.value;
      if (section === "value.symbols") return value.symbols.some((item) => repo === "" && file === item.file && line === String(item.line) && symbol === item.symbol && (key.split("\0").length === 4 || item.via?.substitutes?.some((substitute) => key.endsWith([substitute.file, substitute.symbol, substitute.line].join("\0"))) === true));
      if (section === "value.seeds") return value.seeds.some((item) => repo === "" && file === item.file && line === String(item.line) && symbol === item.symbol);
      if (section === "value.entrypoints") return value.entrypoints.some((entry) => key.startsWith(["", entry.kind, entry.name ?? "", entry.handler.path, entry.handler.line].join("\0")) || (entry.kind === "unknown" && entry.observations.some((observation) => key.startsWith("\0unknown\0") && key.includes(observation.reason) && observation.evidence.some((place) => key.endsWith([place.path, place.line].join("\0"))))));
      if (section === "value.modules.modules") return value.modules?.modules.some((item) => key === ["", item.snapshot, item.file].join("\0")) === true;
      if (section === "value.modules.origins") return value.modules?.origins.some((item) => key === ["", item.file, item.change].join("\0")) === true;
      if (section === "value.changedPaths") return value.changedPaths?.some((item) => key === `\0${item.path}`) === true;
      if (section === "value.changedEntrypoints") return value.changedEntrypoints?.some((item) => key === ["", item.kind, item.name, item.handler.path, item.handler.line].join("\0")) === true;
      if (section === "value.changedContracts") return value.changedContracts?.some((item) => {
        const own = [item.document, item.line, item.method, item.path].join("\0");
        return key === own || item.handlers?.some(({ path, line, symbol }) => key === [own, "handler", path, line, symbol].join("\0")) === true;
      }) === true;
      if (section === "value.settled") return value.settled?.some((item) => key === JSON.stringify(item)) === true;
      return false;
  };
}

test("workspace row identities resolve to each owner's full projection", () => {
  for (const fixture of IMPACT_FIXTURES) {
    if (!fixture.workspace || fixture.fact.status === "unknown") continue;
    const fact = fixture.fact;
    const answer = expandFull("impact", projectFull("impact", JSON.parse(JSON.stringify(fact)) as Json).fields) as unknown as typeof fact;
    const presentation = presentWorkspace(fact);
    assertRowsResolve(presentation, (sectionId, key) => {
      if (sectionId === "value.trigger") return key === canonicalJson(answer.value.trigger);
      if (sectionId === "value.workspace.gateways") return answer.value.workspace.gateways.some(item => key === canonicalJson(item));
      if (sectionId === "value.workspace.unmatchedGateways") return answer.value.workspace.unmatchedGateways.some(item => key === canonicalJson(item));
      if (sectionId === "value.workspace.unserved") return answer.value.workspace.unserved.includes(key);
      if (sectionId === "value.links") return answer.value.links.some(({ link, operations }) => {
        const identity = linkIdentity(link);
        return key === identity || key === `${identity}\0handler` || (operations ?? []).some(operation => key === `${identity}\0operation\0${canonicalJson(operation)}`);
      });
      if (sectionId === "cuts") return resolver({ ...fact, value: { seeds: [], symbols: [], entrypoints: [], cost: { expansionsUsed: 0 } } })(sectionId, key);
      for (const [repo, section] of Object.entries(answer.value.sections)) {
        if (sectionId === `value.sections.${repo}`) return key === repo;
        if (section.status === "unknown") continue;
        if (sectionId === `value.sections.${repo}.cuts`) return resolver({ ...section, value: section.value.impact ?? { seeds: [], symbols: [], entrypoints: [], cost: { expansionsUsed: 0 } } })("cuts", key);
        const prefix = `value.sections.${repo}.value.impact`;
        if (sectionId.startsWith(`${prefix}.`) && section.value.impact !== undefined) {
          const localKey = key.startsWith(`${repo}\0`) ? key.slice(repo.length) : key;
          return resolver({ ...section, value: section.value.impact })(sectionId.replace(prefix, "value"), localKey);
        }
      }
      return false;
    });
  }
});

test("workspace impact retains legacy text identities in both modes", () => {
  for (const fixture of IMPACT_FIXTURES) {
    if (!fixture.workspace) continue;
    const texts = { summary: renderWorkspaceImpact(fixture.fact, "summary"), details: renderWorkspaceImpact(fixture.fact, "details") };
    if (fixture.fact.status !== "unknown") for (const repo of fixture.fact.value.workspace.repos) {
      for (const mode of ["summary", "details"] as const) texts[mode] = texts[mode].split("\n").map((line) => line.trimStart().startsWith(`${repo}:`) ? line.replace(`${repo}:`, "") : line).join("\n");
    }
    const legacy = IMPACT_LEGACY[fixture.name]!;
    for (const mode of ["summary", "details"] as const) assertNoFactLost(mode, legacy[mode], texts, { movedToDetails: new Set(legacy.summary.filter((token) => token.startsWith("cut ") || token.startsWith("anchor "))) });
  }
});

test("compact module and changed-path replies stay below the frozen legacy sizes", () => {
  for (const name of ["fixture-23", "fixture-58"]) {
    const fixture = IMPACT_FIXTURES.find((fixture) => fixture.name === name)!;
    assert.equal(fixture.workspace, false);
    if (fixture.workspace) continue;
    for (const mode of ["summary", "details"] as const) assert.ok(Buffer.byteLength(renderImpact(fixture.fact, mode)) < IMPACT_LEGACY[name]!.bytes[mode]);
  }
});
