import type { QueryFamily } from "../../core/ports/evidence-composition.port.ts";
import type { Presentation } from "./model.ts";
import { present as consequences } from "./families/consequences.ts";
import { consequencesFixture } from "./families/consequences.fixtures.testing.ts";
import { present as decisions } from "./families/decisions.ts";
import { present as entrypoints } from "./families/entrypoints.ts";
import { ENTRYPOINT_FIXTURES } from "./families/entrypoints.fixtures.testing.ts";
import { present as impact, presentWorkspace as workspaceImpact } from "./families/impact.ts";
import { IMPACT_FIXTURES } from "./families/impact.fixtures.testing.ts";
import { present as importers } from "./families/importers.ts";
import { IMPORTERS_FIXTURES } from "./families/importers.fixtures.testing.ts";
import { present as outline } from "./families/outline.ts";
import { OUTLINE_FIXTURES } from "./families/outline.fixtures.testing.ts";
import { present as trace } from "./families/trace.ts";
import { ENTRYPOINT_ROOT_FIXTURE, TRACE_FIXTURES } from "./families/trace.fixtures.testing.ts";
import { workspaceImpactFixture } from "./families/workspace-impact.fixtures.testing.ts";
import { present as workspace } from "./families/workspace.ts";
import { decisionsFixture, workspaceFixture } from "./families/workspace.fixtures.testing.ts";

export interface PresentedFixture { name: string; presentation: Presentation }

const impactFixtures: readonly PresentedFixture[] = [
  ...IMPACT_FIXTURES.map((fixture) => ({ name: fixture.name, presentation: fixture.workspace ? workspaceImpact(fixture.fact) : impact(fixture.fact) })),
  { name: "workspace", presentation: workspaceImpact(workspaceImpactFixture) },
];

/** The presentation of every fixture of every read tool; a family without an entry does not compile. */
export const FAMILY_PRESENTATIONS: Readonly<Record<QueryFamily, readonly PresentedFixture[]>> = {
  entrypoints: ENTRYPOINT_FIXTURES.map(({ name, fact }) => ({ name, presentation: entrypoints(fact) })),
  callers: impactFixtures,
  impact: impactFixtures,
  importers: IMPORTERS_FIXTURES.map(({ name, fact }) => ({ name, presentation: importers(fact) })),
  outline: OUTLINE_FIXTURES.map(({ name, fact }) => ({ name, presentation: outline(fact) })),
  trace: [...TRACE_FIXTURES, { name: "entrypoint root", fact: ENTRYPOINT_ROOT_FIXTURE }].map(({ name, fact }) => ({ name, presentation: trace(fact) })),
  workspace: [{ name: "workspace", presentation: workspace(workspaceFixture) }],
  decisions: [{ name: "decisions", presentation: decisions(decisionsFixture) }],
  contract_consequences: [{ name: "consequences", presentation: consequences(consequencesFixture) }],
};
