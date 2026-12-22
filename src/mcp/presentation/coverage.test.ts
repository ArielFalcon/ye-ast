import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { Fact } from "../../core/domain/shared/fact.ts";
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
import { TRACE_FIXTURES } from "./families/trace.fixtures.testing.ts";
import { workspaceImpactFixture } from "./families/workspace-impact.fixtures.testing.ts";
import { present as workspace } from "./families/workspace.ts";
import { decisionsFixture, workspaceFixture } from "./families/workspace.fixtures.testing.ts";
import { write } from "./writer.ts";

/** What every fact carries about its own read: the header states the snapshot, the scope and the cuts of it. */
const PROVENANCE = /(?:^|\.)(?:schema|producer|inputs|snapshot|repositorySnapshots|status|reach|cause|trigger)(?:\.|\[\]|$)/;

/** The leaves `details` states in another form, by family. */
const STATED_AS: Readonly<Record<string, RegExp>> = {
  impact: /changedPaths\[\]\.deleted$|via\.typeOnly$|settled\[\]\.basis$|link\.to\.kind$/,
  entrypoints: /access\.rules\[\]\.annotation$|evidence\.sameAs$|guards\[\]\.external$/,
  outline: /typeOnly$|imports\[\]\.(?:kind|specifier)$|target\.kind$/,
  trace: /deferred$|steps\[\]\.(?:via|kind)$|external\[\]\.kind$|role$|links\[\]\.(?:id|to\.kind)$|settled\[\]\.basis$|readingPlan\.lines$/,
  workspace: /links\[\]\.(?:id|to\.kind)$/,
  decisions: /decisions\[\]\.(?:id|required|allowsFreeText)$|recommended$/,
  consequences: /guards\[\]\.(?:holds|covers|test)|verdict\.(?:at|failing)|operation\.steps\[\]\.(?:kind|optional)$|operation\.end\.kind$|conditions\[\]\.holds$|link\.id$/,
};

/** The leaves only `answer.json` holds, by family; RFC-0041 §3.11 says why each. */
const LEFT_OUT: Readonly<Record<string, RegExp>> = {
  impact: /testDependents$|expansionsUsed$|via\.(?:derivation|specifier)$/,
  entrypoints: /access\.(?:read|unread)\[\]$/,
  outline: /declaration\.(?:endLine|kind)$/,
  trace: /cost\.expanded$|issuedAt\[\]\.column$/,
  consequences: /oldContract$|verdict\.capability$|differences\[\]\.delta$/,
};

function leaves(value: unknown, path = ""): [string, string | number | boolean][] {
  if (Array.isArray(value)) return value.flatMap((item) => leaves(item, `${path}[]`));
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([key, child]) => leaves(child, path === "" ? key : `${path}.${key}`));
  return value === undefined || value === null ? [] : [[path, value as string | number | boolean]];
}

const FACTS: readonly (readonly [string, readonly Presented[]])[] = [
  ["entrypoints", ENTRYPOINT_FIXTURES.map(({ fact }) => presented(fact, entrypoints))],
  ["impact", [...IMPACT_FIXTURES.map(({ fact, workspace: joined }) => joined ? presented(fact, workspaceImpact) : presented(fact, impact)), presented(workspaceImpactFixture, workspaceImpact)]],
  ["importers", IMPORTERS_FIXTURES.map(({ fact }) => presented(fact, importers))],
  ["outline", OUTLINE_FIXTURES.map(({ fact }) => presented(fact, outline))],
  ["trace", TRACE_FIXTURES.map(({ fact }) => presented(fact, trace))],
  ["workspace", [presented(workspaceFixture, workspace)]],
  ["decisions", [presented(decisionsFixture, decisions)]],
  ["consequences", [presented(consequencesFixture, consequences)]],
];
interface Presented { fact: Fact<unknown>; presentation: Presentation }
function presented<T>(fact: Fact<T>, present: (fact: Fact<T>) => Presentation): Presented { return { fact, presentation: present(fact) }; }

test("details states every value of answer.json, or the value is on the list of what only answer.json holds", () => {
  for (const [family, facts] of FACTS) for (const { fact, presentation } of facts) {
    const words = new Set(write(presentation, "details").text.split(/[^\p{L}\p{N}_$]+/u));
    const silent = leaves(fact).filter(([path, value]) => {
      if (PROVENANCE.test(path) || STATED_AS[family]?.test(path) === true || LEFT_OUT[family]?.test(path) === true) return false;
      return typeof value === "boolean" || String(value).split(/[^\p{L}\p{N}_$]+/u).some((word) => word !== "" && !words.has(word));
    });
    assert.deepEqual([...new Set(silent.map(([path, value]) => `${path} = ${value}`))], [], family);
  }
});
