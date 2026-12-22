import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/*
 * Each syntax concept of the extractors has one owner module. `pending` lists the copies a later consolidation removes;
 * it only shrinks.
 */
const ADAPTERS = fileURLToPath(new URL("../", import.meta.url));

interface Rule {
  concept: string;
  pattern: RegExp;
  owners: readonly string[];
  pending: readonly string[];
}

const RULES: readonly Rule[] = [
  { concept: "typing a Java expression by node kind", pattern: /"cast_expression"|"ternary_expression"|"array_access"/, owners: ["spring/java-expression-types.ts", "spring/java-function-values.ts", "spring/java-symbols.ts", "spring/java-value-evaluator.ts", "tree-sitter/java-declared-variables.ts", "tree-sitter/java-function-value-calls.ts"], pending: [] },
  { concept: "substituting library member type variables", pattern: /\bparseTypeText\(/, owners: ["spring/java-expression-types.ts", "spring/java-library-type-text.ts"], pending: [] },
  { concept: "comparing the signatures of two members of a type", pattern: /\bsameSignature\(/, owners: ["spring/java-inherited-members.ts", "spring/java-overloads.ts", "spring/java-symbols.ts"], pending: [] },
  { concept: "typing a call's arguments", pattern: /\breadArgumentSignature\b/, owners: [], pending: [] },
  { concept: "listing the annotations of a declaration", pattern: /"modifiers"\)[^;]*;\s*return[^;]*"marker_annotation"/, owners: ["spring/java-symbols.ts"], pending: [] },
  { concept: "typing a method reference qualifier", pattern: /statedType\(local\)/, owners: ["tree-sitter/java-receiver-bindings.ts"], pending: [] },
];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".testing.ts") ? [path] : [];
  });
}

const SOURCES = sourceFiles(ADAPTERS).map((path) => ({ file: relative(ADAPTERS, path), text: readFileSync(path, "utf8") }));

for (const rule of RULES) {
  test(`${rule.concept} lives only in its owner`, () => {
    const holders = SOURCES.filter(({ text }) => rule.pattern.test(text)).map(({ file }) => file).sort();

    assert.deepEqual(holders, [...rule.owners, ...rule.pending].sort());
  });
}
