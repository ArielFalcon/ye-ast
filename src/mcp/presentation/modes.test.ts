import { strict as assert } from "node:assert";
import { test } from "node:test";
import { FAMILY_PRESENTATIONS } from "./families.testing.ts";
import { assertSummaryWithinDetails } from "./migration.testing.ts";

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
