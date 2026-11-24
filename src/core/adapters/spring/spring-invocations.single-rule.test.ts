import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SPRING_INVOCATIONS } from "./spring-invocations.ts";

const SOURCE = fileURLToPath(new URL("../../../", import.meta.url));
const TABLE = "core/adapters/spring/spring-invocations.ts";

/** Row names a later unit moves into the table, with every file still writing them: the set only shrinks (RFC-0045 U3). */
const PENDING: readonly { literal: string; holders: readonly string[] }[] = [
  {
    literal: "org.springframework.context.annotation.Bean",
    holders: ["core/adapters/spring/callbacks.ts", "core/adapters/spring/java-value-vocabulary.ts", "core/adapters/spring/request-mapping.ts"],
  },
];

function sourceFiles(directory: string): { path: string; content: string }[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [{ path: relative(SOURCE, path), content: readFileSync(path, "utf8") }] : [];
  });
}

const FILES = sourceFiles(SOURCE).filter((file) => !file.path.endsWith(".test.ts") && !file.path.endsWith(".testing.ts"));
const holders = (literal: string): string[] => FILES.filter((file) => file.content.includes(`"${literal}"`)).map((file) => file.path).sort();

for (const row of SPRING_INVOCATIONS.rows.filter((candidate) => candidate.by !== "argument")) {
  test(`the row type ${row.type} is written only in its table`, () => {
    assert.equal(PENDING.some(({ literal }) => literal === row.type), false, `${row.type} is a row and still pending; clear the entry`);
    assert.deepEqual(holders(row.type), [TABLE]);
  });
}

test("a name pending its row is written nowhere the table does not already replace it", () => {
  for (const { literal, holders: listed } of PENDING) assert.deepEqual(holders(literal).filter((file) => !listed.includes(file)), [], literal);
});
