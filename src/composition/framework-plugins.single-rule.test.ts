import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { InvocationRow } from "../core/ports/framework-invocations.port.ts";
import { composeFrameworkPlugins } from "./framework-plugins.ts";

const SOURCE = fileURLToPath(new URL("../", import.meta.url));
const FRAMEWORKS = "core/adapters/frameworks/";
const ANGULAR_PLUGIN = "core/adapters/frameworks/angular/angular.plugin.ts";
const REGISTRY = "composition/framework-plugins.ts";

/** Each word of a framework's vocabulary, with its one owner, the plugin (ADR-0045 decision 12); `pending` only shrinks. */
const VOCABULARY: readonly { concept: string; pattern: RegExp; pending: readonly string[]; scope?: string }[] = [
  { concept: "the Angular value factories and projections", scope: "core/adapters/", pattern: /["'](?:signal|linkedSignal|toSignal|asReadonly)["']/, pending: ["core/adapters/typescript/consumer-flow.holders.ts", "core/adapters/typescript/consumer-flow.callees.ts", "core/adapters/typescript/request-summaries.ts"] },
  { concept: "the Angular router's package", pattern: /["']@angular\/router["']/, pending: ["core/adapters/typescript/angular-projects.ts"] },
  { concept: "the Angular router's configuration calls", pattern: /["'](?:RouterModule\.)?(?:provideRouter|forRoot|forChild)["']/, pending: [] },
  { concept: "the Angular router's module", pattern: /["']RouterModule["']/, pending: [] },
  { concept: "the Angular router's input binding feature", pattern: /["'](?:withComponentInputBinding|bindToComponentInputs)["']/, pending: [] },
  { concept: "the Angular route data holder", pattern: /["']ActivatedRoute["']/, pending: [] },
];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [relative(SOURCE, path)] : [];
  });
}

const isProduction = (file: string): boolean => !file.endsWith(".test.ts") && !file.endsWith(".testing.ts");
const holders = (files: readonly string[], pattern: RegExp): string[] => files.filter((file) => pattern.test(readFileSync(join(SOURCE, file), "utf8"))).sort();
const ALL = sourceFiles(SOURCE);

for (const { concept, pattern, pending, scope } of VOCABULARY) {
  test(`${concept} is declared only in its plugin`, () => {
    assert.deepEqual(holders(ALL.filter((file) => isProduction(file) && (scope === undefined || file.startsWith(scope))), pattern), [ANGULAR_PLUGIN, ...pending].sort());
  });
}

test("framework code is imported only by the registry: never by a language adapter nor by another composition", () => {
  const outside = ALL.filter((file) => !file.startsWith(FRAMEWORKS));

  assert.deepEqual(holders(outside, /\b(?:from|import)\s*\(?\s*["'][^"']*\/frameworks\//), [REGISTRY]);
});

test("a reader a plugin wraps is built only by the registry", () => {
  assert.deepEqual(holders(ALL.filter(isProduction), /\bcreateAngularRoutesExtractor\b/), [REGISTRY, "core/adapters/typescript/angular-routes.adapter.ts"].sort());
  assert.deepEqual(holders(ALL.filter(isProduction), /\bcreateAngularConsumerSyntax\b/), [REGISTRY, "core/adapters/typescript/angular-consumer-syntax.ts"].sort());
});

type ArgumentRow = Extract<InvocationRow, { by: "argument" }>;

test("no export is both an argument row and a value cell", () => {
  const plugins = composeFrameworkPlugins();
  const cells = plugins.flatMap((plugin) => plugin.cells ?? []);
  const argumentRows = plugins.flatMap((plugin) => (plugin.invocations?.rows ?? []).filter((row): row is ArgumentRow => row.by === "argument"));

  assert.ok(argumentRows.length > 0);
  for (const row of argumentRows) for (const cell of cells) assert.equal(cell.runOf({ module: row.module, path: row.path }), undefined, `${row.module} ${row.path.join(".")}`);
});
