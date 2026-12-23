import { strict as assert } from "node:assert";
import { test } from "node:test";
import { plainText } from "./file-names.ts";
import { FAMILY_PRESENTATIONS } from "./families.testing.ts";
import { assertSummaryWithinDetails } from "./migration.testing.ts";
import { OUTLINE_FIXTURES } from "./families/outline.fixtures.testing.ts";
import { present as outline } from "./families/outline.ts";
import { TRACE_FIXTURES } from "./families/trace.fixtures.testing.ts";
import { present as trace } from "./families/trace.ts";
import { primaryCount, write, writeWithin } from "./writer.ts";

for (const [family, fixtures] of Object.entries(FAMILY_PRESENTATIONS)) {
  test(`${family}: every row key summary prints is printed by details`, () => {
    for (const { name, presentation } of fixtures) assertSummaryWithinDetails(presentation, name);
  });
}

test("the list a tool is asked for holds answer rows, so a summary counts none of its direct ones", () => {
  for (const [family, fixtures] of Object.entries(FAMILY_PRESENTATIONS)) for (const { name, presentation } of fixtures) {
    for (const section of presentation.sections.filter((section) => section.primary === true)) assert.equal(section.role, "answer", `${family} ${name}`);
  }
});

const COUNTED_SECTION = /^\+\d+ .*?: answer\.json (\S+)$/;

test("a page a cursor continues prints the header and its own rows, and counts every other section in one line", () => {
  let continued = 0;
  for (const [family, fixtures] of Object.entries(FAMILY_PRESENTATIONS)) for (const { name, presentation } of fixtures) {
    if ((primaryCount(presentation) ?? 0) < 2) continue;
    continued++;
    const page = { offset: 1, limit: 1 };
    const primary = presentation.sections.filter((section) => section.primary === true);
    const paged = primary.find((_, index) => primaryCount({ ...presentation, sections: primary.slice(0, index + 1) })! > page.offset)!;
    const others = presentation.sections.filter((section) => section !== paged && section.rows.length > 0);
    for (const mode of ["summary", "details"] as const) {
      const { text, elided } = write({ ...presentation, next: [{ cause: "cause", step: "step" }] }, mode, { page });
      const own = write({ ...presentation, sections: primary }, mode, { page }).text.split("\n").filter((line) => !COUNTED_SECTION.test(line));
      const added = text.split("\n").filter((line) => !own.includes(line));
      assert.deepEqual(added.map((line) => COUNTED_SECTION.exec(line)?.[1]).toSorted(), others.map(({ id }) => id).toSorted(), `${family} ${name} ${mode}`);
      assert.deepEqual(elided.map(({ section }) => section).filter((id) => id !== paged.id).toSorted(), others.map(({ id }) => id).filter((id) => id !== paged.id).toSorted());
      assert.equal(writeWithin(presentation, mode, Buffer.byteLength(text), { page })?.text, text);
    }
  }
  assert.ok(continued >= 9);
});

/** The header forms a family may write: a completeness verdict, what narrowed or placed the reads, and a stated absence. */
const HEADER_LINE = /^(?:(?: *)(?:status|evidence): |scope: |change: |declared scope: |build output: |merge base(?: \S+)?: |repositories declared by: |no (?:dependent|direct use) recorded$|entrypoints: none$|[\w-]+: unknown \([\w-]+\)$)/;

test("no family writes a line of advice: its header holds verdicts and read context, and every step waits in next", () => {
  for (const [family, fixtures] of Object.entries(FAMILY_PRESENTATIONS)) for (const { name, presentation } of fixtures) {
    for (const line of [...presentation.status, ...(presentation.narrowing ?? [])]) assert.match(line, HEADER_LINE, `${family} ${name}`);
    for (const section of presentation.sections) for (const { label } of section.rows) assert.doesNotMatch(plainText(label), /ye_ast_|answer\.json|\bselect\b/, `${family} ${name}`);
    const causes = (presentation.next ?? []).map(({ cause }) => cause);
    assert.equal(new Set(causes).size, causes.length, `${family} ${name}`);
  }
});

/** The same fact with a signature on every declaration it names, as its language's reader would state it. */
function signed<T>(value: T): T {
  if (Array.isArray(value)) return value.map(signed) as T;
  if (value === null || typeof value !== "object") return value;
  const held = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, signed(child)]));
  const name = "name" in value ? value.name : "symbol" in value ? value.symbol : undefined;
  return (typeof name === "string" && "kind" in value && "endLine" in value ? { ...held, signature: `${name.split(".").at(-1)}(signed)` } : held) as T;
}
const signatures = (text: string) => text.split("(signed)").length - 1;

test("an outline states the signatures of the declarations it lists, selects or nests in both modes, and a trace those of its steps in details", () => {
  for (const { name, fact } of OUTLINE_FIXTURES) {
    if (fact.status === "unknown") continue;
    const presentation = outline(signed(fact));
    for (const mode of ["summary", "details"] as const) {
      const rows = write(presentation, mode).text.split("\n").filter((line) => / \[\w+\]/.test(line));
      assert.deepEqual(rows.filter((line) => signatures(line) !== 1), [], `${name} ${mode}`);
    }
  }
  for (const { name, fact } of TRACE_FIXTURES) {
    if (fact.status === "unknown") continue;
    const presentation = trace(signed(fact));
    assert.equal(signatures(write(presentation, "summary").text), 0, name);
    assert.equal(signatures(write(presentation, "details").text), new Set(fact.value.steps.map((step) => `${step.file}:${step.line} ${step.symbol}`)).size, name);
  }
});
