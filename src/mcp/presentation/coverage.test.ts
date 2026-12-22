import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { Fact } from "../../core/domain/shared/fact.ts";
import { plainText } from "./file-names.ts";
import type { Presentation, Row } from "./model.ts";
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

/**
 * What a row may be counted as instead of printed, and why its text is only in `answer.json` (RFC-0041 §3.11). A count
 * line states each, so the reader knows how many there are.
 */
const COUNTED_AS: readonly (readonly [RegExp, string])[] = [
  [/^dependency$/, "a library is no repository to add, and the package manifest lists them"],
  [/^\w+ named as dependency$/, "the decision would be whether a library is a local repository; the ones that are have a candidate"],
  [/^(?:snapshot-difference|context-mismatch|ambiguous-declaration|conflicting-coordinate|unresolved-endpoint|missing-[\w-]+|redacted-identity)$/, "what a composition could not join is a gap of the merge, and each source keeps its own rows"],
  [/^outward name$/, "impact holds the names without their kind; a call site that sends to one is a row"],
];

const wordsOf = (text: string) => text.split(/[^\p{L}\p{N}_$]+/u);
const withParts = (row: Row): readonly Row[] => [row, ...(row.children ?? []).flatMap(withParts)];
const evidenceText = ({ evidence }: Row) => (evidence ?? []).map((place) => plainText([place, ` ${place.column ?? ""} ${place.via ?? ""} ${place.confidence ?? ""}`])).join(" ");

/** The words of the rows a reply counts, and of the places a `context` row counts: background, whose number is enough to weigh it. */
function countedWords({ sections }: Presentation): ReadonlySet<string> {
  const counted = sections.flatMap(({ rows }) => rows).flatMap(withParts).filter((row) => row.counted !== undefined);
  for (const { counted: { as } = { as: "" } } of counted) assert.ok(COUNTED_AS.some(([stated]) => stated.test(as)), `${as} is counted without a reason`);
  const context = sections.filter(({ role }) => role === "context").flatMap(({ rows }) => rows).flatMap(withParts);
  return new Set([...counted.flatMap(withParts).flatMap((row) => [plainText(row.label), ...(row.qualifiers ?? []).map(({ name, value }) => `${name} ${plainText(value ?? "")}`), evidenceText(row)]), ...context.map(evidenceText)].flatMap(wordsOf));
}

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

test("details states every value of answer.json, counts the row that holds it, or has it on the list of what only answer.json holds", () => {
  for (const [family, facts] of FACTS) for (const { fact, presentation } of facts) {
    const words = new Set([...wordsOf(write(presentation, "details").text), ...countedWords(presentation)]);
    const silent = leaves(fact).filter(([path, value]) => {
      if (PROVENANCE.test(path) || STATED_AS[family]?.test(path) === true || LEFT_OUT[family]?.test(path) === true) return false;
      return typeof value === "boolean" || wordsOf(String(value)).some((word) => word !== "" && !words.has(word));
    });
    assert.deepEqual([...new Set(silent.map(([path, value]) => `${path} = ${value}`))], [], family);
  }
});
