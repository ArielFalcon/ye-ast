import type { BasePath } from "../../../core/domain/entrypoints/http-route.ts";
import type { EntrypointMap } from "../../../core/domain/map/entrypoint-map.ts";
import { canonicalJson } from "../../../core/domain/shared/canonical-json.ts";
import type { Fact, Finding } from "../../../core/domain/shared/fact.ts";
import { renderFactNarrowing, renderFactStatus, undecidedOf } from "../../presentation-context.ts";
import type { Entrypoint } from "../../../core/domain/entrypoints/entrypoint.ts";
import type { Place, Presentation, Qualifier, Row, Section } from "../model.ts";
import { nextSteps } from "../next-steps.ts";
import { cutSection, entrypointRows, evidencePlace, numberedRows } from "../rows.ts";

/** The `answer.json` members the sections of this family come from. */
export const ENTRYPOINTS_SECTION = "value.entrypoints.value";
export const BASE_PATHS_SECTION = "value.entrypoints.value[].value.basePath";

type BaseFinding = Finding<BasePath>;

const baseOf = (finding: Finding<Entrypoint>): BaseFinding | undefined =>
  finding.status === "complete" && finding.value.kind === "http-route" ? finding.value.basePath : undefined;

function baseRow(base: BaseFinding, routes: number): Row {
  const evidence: Place[] = base.evidence.map(evidencePlace);
  const qualifiers: Qualifier[] = [{ name: "routes", value: String(routes) }];
  const key = ["base-path", canonicalJson(base)].join("\0");
  if (base.status === "unknown") return { key, label: `base path unknown (${base.reason})`, qualifiers, ...(evidence.length === 0 ? {} : { evidence }) };
  const profiles = Object.entries(base.value.profiles);
  return {
    key,
    label: `base path defaults ${JSON.stringify(base.value.default)}`,
    qualifiers: [...qualifiers, ...(profiles.length === 0 ? [] : [{ name: `${profiles.length} profile-specific settings` }])],
    ...(profiles.length === 0 ? {} : { children: profiles.map(([profile, keys]) => ({ key: `${key}\0${profile}`, label: `profile ${profile} ${JSON.stringify(keys)}` })) }),
    ...(evidence.length === 0 ? {} : { evidence }),
  };
}

/** Each distinct base path once, with the routes that share it; where there are several, a route points at its base by the base's row number. */
function basePaths(findings: readonly Finding<Entrypoint>[]): { section: Section; positions: ReadonlyMap<string, number> } {
  const bases = findings.flatMap((finding) => baseOf(finding) ?? []);
  const groups = [...Map.groupBy(bases, canonicalJson)];
  const positions = new Map(groups.map(([key], position) => [key, position] as const));
  return {
    section: { id: BASE_PATHS_SECTION, title: "base paths", role: "context", layout: "list", unit: "base paths", rows: numberedRows(groups.map(([, ofBase]) => baseRow(ofBase[0]!, ofBase.length))) },
    positions,
  };
}

/** The entrypoints of a snapshot as rows: one numbered row per finding, in the fact's order. */
export function present(fact: Fact<EntrypointMap>): Presentation {
  const section = fact.status === "unknown" ? undefined : fact.value.entrypoints;
  const findings = section === undefined || section.status === "unknown" ? [] : section.value;
  const unknownSection = section?.status === "unknown" ? section : undefined;
  const status = renderFactStatus(fact, "", { undecided: undecidedOf(findings), unknownSection: (name) => (name === "entrypoints" ? unknownSection?.reason : undefined) });
  const { section: base, positions } = basePaths(findings);
  const rows = entrypointRows(findings).map((row, index) => {
    const reference = baseOf(findings[index]!);
    return reference === undefined || positions.size === 1 ? row : { ...row, children: [...(row.children ?? []), { key: `${row.key}\0base`, label: `base ${positions.get(canonicalJson(reference))}` }] };
  });
  return {
    status: [...status, ...(unknownSection === undefined ? [] : renderFactStatus(unknownSection).slice(1)), ...(section === undefined || unknownSection !== undefined || findings.length > 0 ? [] : ["entrypoints: none"])],
    snapshots: [fact.snapshot],
    narrowing: renderFactNarrowing(fact),
    sections: [
      { id: ENTRYPOINTS_SECTION, title: "entrypoints", role: "answer", layout: "by-file", primary: true, rows: numberedRows(rows) },
      base,
      ...(fact.status === "partial" ? [cutSection(fact.cuts.filter((cut) => cut.kind !== "section"), "cuts", "cuts", fact.cuts)] : []),
      ...(section?.status === "partial" ? [cutSection(section.cuts, "value.entrypoints.cuts", "entrypoint cuts", section.cuts)] : []),
    ],
    next: nextSteps([fact, ...(section === undefined ? [] : [section])]),
  };
}
