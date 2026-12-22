import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { composeQueries } from "./compose.ts";

const KIT = `export declare const BRAND: unique symbol;
export interface Cell<T> { (): T; readonly [BRAND]: T }
export declare function cell<T>(value: T): Cell<T>;
export declare function derived<T>(read: () => T): Cell<T>;
export declare function debounce(run: () => void): () => void;
`;
const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture", dependencies: { kit: "1.0.0" } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, target: "es2022", module: "es2022", moduleResolution: "bundler", types: [] }, include: ["src"] }),
  "src/lib.ts": "export function one(): number { return Math.random(); }\nexport function two(): number { return Math.random(); }\n",
  "src/store.ts": [
    "import { cell, debounce, derived, type Cell } from 'kit';",
    "import { one } from './lib';",
    "export class Store {",
    "  private own = 1;",
    "  readonly total = derived(() => one());",
    "  readonly named = derived(this.sum);",
    "  readonly count = cell(0);",
    "  readonly save = debounce(() => { one(); });",
    "  sum(): number { return one(); }",
    "}",
    "export class View {",
    "  private readonly store = new Store();",
    "  readonly total = this.store.total;",
    "  readCount(): number { return this.store.count(); }",
    "  readTotal(): number { return this.total(); }",
    "  readNamed(): number { return this.store.named(); }",
    "  save(): void { this.store.save(); }",
    "}",
    "export const actions = { save: debounce(() => { one(); }) };",
    "export function saveAll(): void { actions.save(); }",
    "export function read(value: Cell<number>): number { return value(); }",
    "",
  ].join("\n"),
  "src/returned.ts": [
    "import { one } from './lib';",
    "function wrap(run: () => void): () => void { return () => { run(); }; }",
    "export class Late {",
    "  constructor(private readonly callback: () => void) {}",
    "  readonly wrapped = wrap(() => { one(); });",
    "  readonly either = Math.random() > 1 ? () => { one(); } : this.callback;",
    "  get go(): () => void { return this.callback; }",
    "  runGetter(): void { this.go(); }",
    "  runWrapped(): void { this.wrapped(); }",
    "  runEither(): void { this.either(); }",
    "}",
    "",
  ].join("\n"),
};
const INSTALL: Record<string, string> = { "kit/package.json": JSON.stringify({ name: "kit", version: "1.0.0", types: "index.d.ts" }), "kit/index.d.ts": KIT };

let root: string;
let repo: string;
let ask: ReturnType<typeof composeQueries>;
let askPlain: ReturnType<typeof composeQueries>;

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };

before(async () => {
  root = await mkdtemp(join(tmpdir(), "ye-ast-held-values-"));
  repo = join(root, "repo");
  const modules = join(root, "install", "node_modules");
  for (const [at, files] of [[repo, FILES], [modules, INSTALL]] as const) {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(at, path)), { recursive: true });
      await writeFile(join(at, path), text);
    }
  }
  for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-qm", "fixture"]]) execFileSync("git", args, { cwd: repo, env: ENV });
  for (const scratch of ["scratch", "plain"]) await mkdir(join(root, scratch));
  ask = composeQueries({ scratchRoot: join(root, "scratch"), buildOutputs: (at) => (at === repo ? [{ kind: "node-modules", at: "", path: modules }] : undefined) });
  askPlain = composeQueries({ scratchRoot: join(root, "plain") });
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The steps and leaves below the root as `name` or `name later`, each under its caller, then the cuts by reason and place. */
async function traced(file: string, symbol: string, queries = ask): Promise<string[]> {
  const result = await queries.trace.walk({ repo, repoId: "held-values", revision: "HEAD", targets: [{ file, symbol }] });
  assert.ok(result.ok && result.value.status !== "unknown", JSON.stringify(result));
  const { steps } = result.value.value;
  const nameOf = (id: number | undefined): string => (id === undefined || steps[id]!.parent === undefined ? "" : `${nameOf(steps[id]!.parent)}${steps[id]!.symbol} > `);
  const mark = (deferred: true | undefined): string => (deferred ? " later" : "");
  return [
    ...steps.flatMap(({ id, parent, symbol: name, deferred, leaves = [] }) => [...(parent === undefined ? [] : [`${nameOf(parent)}${name}${mark(deferred)}`]), ...leaves.map((leaf) => `${nameOf(id)}${leaf.symbol}${mark(leaf.deferred)}`)]),
    ...(result.value.status === "partial" ? result.value.cuts : []).map(({ reason, at }) => `CUT ${reason} ${at[0]!}`),
  ];
}

const shows = (lines: readonly string[], name: string): boolean => lines.some((line) => new RegExp(`(^|> )${name}( later)?$`).test(line));

test("a function of the repository a library was handed is shown or cut wherever the value the library made of it is called", async () => {
  for (const symbol of ["View.readTotal", "View.readNamed", "View.save"]) assert.ok(shows(await traced("src/store.ts", symbol), "one"), symbol);
  assert.deepEqual((await traced("src/store.ts", "saveAll")).map((line) => line.split(" ").slice(0, 2).join(" ")), ["CUT receiver-unproven"]);
  assert.deepEqual((await traced("src/store.ts", "read")).map((line) => line.split(" ").slice(0, 2).join(" ")), ["CUT callee-unknown"]);
});

test("a value read from another object is a step at each declaration it is read through, down to the one that has the library make it", async () => {
  assert.deepEqual((await traced("src/store.ts", "View.readTotal")).filter((line) => line.startsWith("total")).map((line) => line.replace(" later", "")), ["total", "total > total", "total > total > one"]);
  assert.deepEqual(await traced("src/store.ts", "View.readCount"), ["count"]);
});

test("a call of a member also runs what its getter, its factory or its expression returned, which the declaration does not show", async () => {
  for (const [symbol, member, line] of [["Late.runGetter", "go", 7], ["Late.runWrapped", "wrapped", 5], ["Late.runEither", "either", 6]] as const) {
    assert.deepEqual((await traced("src/returned.ts", symbol, askPlain)).filter((entry) => entry.startsWith("CUT function-value")), [`CUT function-value src/returned.ts:${line} ${member}`]);
  }
});
