import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { invocationAnnotationNames, SPRING_INVOCATIONS } from "./spring-invocations.ts";

const SOURCE = fileURLToPath(new URL("../../../", import.meta.url));
const TABLE = "core/adapters/spring/spring-invocations.ts";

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
    assert.deepEqual(holders(row.type), [TABLE]);
  });
}

test("owned prefixes are package boundaries and annotation rows enter the known vocabulary", () => {
  assert.ok(SPRING_INVOCATIONS.owns.every((prefix) => prefix.endsWith(".")));
  const names = invocationAnnotationNames(SPRING_INVOCATIONS);
  for (const row of SPRING_INVOCATIONS.rows) if (row.by === "annotation") assert.ok(names.includes(row.type));
});

test("advice kinds are named only in the invocation table", () => {
  for (const name of ["Around", "Before", "AfterReturning", "AfterThrowing", "After", "DeclareParents", "DeclareMixin"]) assert.deepEqual(holders(name), []);
});
