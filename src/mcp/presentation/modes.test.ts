import { strict as assert } from "node:assert";
import { test } from "node:test";
import { FAMILY_PRESENTATIONS } from "./families.testing.ts";
import { assertSummaryWithinDetails } from "./migration.testing.ts";
import { primaryCount, write, writeWithin } from "./writer.ts";

for (const [family, fixtures] of Object.entries(FAMILY_PRESENTATIONS)) {
  test(`${family}: every row key summary prints is printed by details`, () => {
    for (const { name, presentation } of fixtures) assertSummaryWithinDetails(presentation, name);
  });
}

test("the list a tool is asked for holds answer rows, so a summary counts none of its direct ones", () => {
  for (const [family, fixtures] of Object.entries(FAMILY_PRESENTATIONS)) for (const { name, presentation } of fixtures) {
    const primary = presentation.sections.filter((section) => section.primary === true);
    assert.ok(primary.length <= 1, `${family} ${name}`);
    for (const section of primary) assert.equal(section.role, "answer", `${family} ${name}`);
  }
});

test("a page a cursor continues prints the header and its own rows, and counts every other section in one line", () => {
  let continued = 0;
  for (const [family, fixtures] of Object.entries(FAMILY_PRESENTATIONS)) for (const { name, presentation } of fixtures) {
    if ((primaryCount(presentation) ?? 0) < 2) continue;
    continued++;
    const page = { offset: 1, limit: 1 };
    const primary = presentation.sections.find((section) => section.primary === true)!;
    const others = presentation.sections.filter((section) => section !== primary && section.rows.length > 0);
    for (const mode of ["summary", "details"] as const) {
      const { text, elided } = write({ ...presentation, next: [{ cause: "cause", step: "step" }] }, mode, { page });
      const own = write({ ...presentation, sections: [primary] }, mode, { page }).text.split("\n");
      const added = text.split("\n").filter((line) => !own.includes(line));
      assert.deepEqual(added.map((line) => /^\+\d+ more(?: \(.*\))?: answer\.json (\S+)$/.exec(line)?.[1]).toSorted(), others.map(({ id }) => id).toSorted(), `${family} ${name} ${mode}`);
      assert.deepEqual(elided.filter(({ section }) => section !== primary.id).map(({ section }) => section).toSorted(), others.map(({ id }) => id).toSorted());
      assert.equal(writeWithin(presentation, mode, Buffer.byteLength(text), { page })?.text, text);
    }
  }
  assert.ok(continued >= 9);
});

/** The header forms a family may write: a completeness verdict, what narrowed or placed the reads, and a stated absence. */
const HEADER_LINE = /^(?:(?: *)(?:status|evidence): |scope: |change: |declared scope: |build output: |merge base(?: \S+)?: |repositories declared by: |no dependent recorded$|entrypoints: none$|[\w-]+: unknown \([\w-]+\)$)/;

test("no family writes a line of advice: its header holds verdicts and read context, and every step waits in next", () => {
  for (const [family, fixtures] of Object.entries(FAMILY_PRESENTATIONS)) for (const { name, presentation } of fixtures) {
    for (const line of [...presentation.status, ...(presentation.narrowing ?? [])]) assert.match(line, HEADER_LINE, `${family} ${name}`);
    for (const section of presentation.sections) for (const { label } of section.rows) assert.doesNotMatch(label, /ye_ast_|answer\.json|\bselect\b/, `${family} ${name}`);
    const causes = (presentation.next ?? []).map(({ cause }) => cause);
    assert.equal(new Set(causes).size, causes.length, `${family} ${name}`);
  }
});
