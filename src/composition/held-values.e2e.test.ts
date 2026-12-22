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
export declare class Token<T> { constructor(name: string); private held: T }
export declare function debounce(run: () => void): () => void;
export interface Request<T> { value(): T; reload(): void; readonly [BRAND]: T }
export declare function request<T>(read: () => T, options?: unknown): Request<T>;
export declare class Control { constructor(value: string, rules?: ((value: string) => boolean)[]); reset(): void }
export declare const required: (value: string) => boolean;
export declare class Client { get(path: string): string }
export declare function inject<T>(token: (new () => T) | Token<T>): T;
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
    "export class Counter { readonly named = derived(one); constructor() {} }",
    "export function countTwice(): void { const counter = new Counter(); counter.named(); }",
    "export function read(value: Cell<number>): number { return value(); }",
    "",
  ].join("\n"),
  "src/requests.ts": [
    "import { Client, Control, derived, inject, request, required } from 'kit';",
    "import { one } from './lib';",
    "const isLong = (value: string): boolean => value.length > one();",
    "const counted = () => derived(() => one());",
    "export class Requests {",
    "  readonly all = request(() => { void fetch('/api/all'); return one(); });",
    "  private readonly client = inject(Client);",
    "  private readonly name = new Control('', [required]);",
    "  private readonly long = new Control('', [isLong]);",
    "  readonly count = counted();",
    "  get fresh() { return derived(() => one()); }",
    "}",
    "export class Reader {",
    "  private readonly requests = new Requests();",
    "  readonly view = derived(() => this.requests.all.value());",
    "  readAll(): number { return this.requests.all.value(); }",
    "  readCount(): number { return this.requests.count(); }",
    "  readFresh(): number { return this.requests.fresh(); }",
    "}",
    "export class Own extends Requests {",
    "  reload(): void {",
    "    this.all.reload();",
    "    this.all.value();",
    "  }",
    "}",
    "export class Form {",
    "  private readonly client = inject(Client);",
    "  private readonly name = new Control('', [required]);",
    "  private readonly long = new Control('', [isLong]);",
    "  load(): string { return this.client.get('a'); }",
    "  clear(): void { this.name.reset(); }",
    "  clearLong(): void { this.long.reset(); }",
    "  clearLater(): void { [1].forEach(() => { this.long.reset(); }); }",
    "}",
    "",
  ].join("\n"),
  "src/getters.ts": [
    "import { one } from './lib';",
    "export class Feed {",
    "  private rows: string[] = []; constructor(from: object) { Object.assign(this, from); }",
    "  get all(): Promise<Response> { return fetch('/api/feed'); }",
    "  get names(): string[] { one(); return this.rows; }",
    "  set names(rows: string[]) { this.rows = rows; }",
    "  load(): void { void this.all.then(() => undefined); }",
    "  get last(): string[] { one(); return this.rows; }",
    "  join(): string { return this.last.join(','); }",
    "  joinNames(): string { return this.names.join(','); }",
    "}",
    "export function count(): number { const count = one(); return count; }",
    "export function recount(): number { return count(); }",
    "",
  ].join("\n"),
  "src/stands.ts": [
    "import { cell, derived, inject, Token, type Cell } from 'kit';",
    "import { one, two } from './lib';",
    "export class Quiet {",
    "  warn(): void { one(); }",
    "}",
    "export const LOG = new Token<Quiet>('log');",
    "export function logWarn(): void { inject(LOG).warn(); }",
    "export class Task {",
    "  private brand = 1;",
    "  run(): void { one(); }",
    "}",
    "export function Loud<B extends new (...args: any[]) => object>(Above: B) {",
    "  return class extends Above {",
    "    run(): void { two(); }",
    "  };",
    "}",
    "export const LoudTask = Loud(Task);",
    "export function start(task: Task): void { task.run(); }",
    ...(["List", "Given", "Fixed", "Made"] as const).flatMap((name) => [
      `export class ${name} {`,
      `  readonly total${name}: Cell<number> = ${name === "Made" ? "derived(() => one())" : "cell(1)"};`,
      `  read${name}(): number { return this.total${name}(); }`,
      "}",
    ]),
    "export class BelowList extends List {",
    "  override readonly totalList = derived(() => two());",
    "}",
    "export class BelowGiven extends Given {",
    "  constructor(override readonly totalGiven: Cell<number>) { super(); }",
    "}",
    "export class BelowFixed extends Fixed {",
    "  override get totalFixed(): Cell<number> { return cell(two()); }",
    "}",
    "export class BelowMade extends Made {",
    "  override readonly totalMade = derived(() => two());",
    "}",
    "",
  ].join("\n"),
  "src/built.ts": [
    "import { derived, request } from 'kit';",
    "import { one, two } from './lib';",
    "function reader(): () => number { void fetch('/api/reader'); return () => one(); }",
    "function flag(): boolean { void fetch('/api/flag'); return true; }",
    "export class Built {",
    "  readonly made = derived(reader());",
    "  readonly rows = request(flag() ? () => one() : () => two());",
    "  readonly live = request(() => one(), fetch('/api/live'));",
    "  readonly pick = flag() ? () => { one(); } : () => { two(); };",
    "  constructor() {}",
    "  readMade(): number { return this.made(); }",
    "  readRows(): number { return this.rows.value(); }",
    "  readLive(): number { return this.live.value(); }",
    "  choose(): void { this.pick(); }",
    "}",
    "export class Shelf {",
    "  private readonly built = new Built();",
    "  reload(): void { this.built.live.value(); new Built(); }",
    "}",
    "export function buildAndChoose(): void { const built = new Built(); built.choose(); }",
    "",
  ].join("\n"),
  "shelf/Shelf.java": [
    "package shelf;",
    "public class Shelf {",
    "  private static final long serialVersionUID = 1L;",
    "  private final Object own = Maker.make();",
    "  public Shelf() {}",
    "}",
    "class Maker {",
    "  static Object make() { return null; }",
    "  static Object build() { return new Shelf(); }",
    "}",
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
  "src/writes.ts": [
    "import { one } from './lib';",
    "function Input(): PropertyDecorator { return () => {}; }",
    "export class Named { private run = (): void => { one(); }; constructor(run: () => void) { this.run = run; } go(): void { this.run(); } }",
    "export class Taken { private run = (): void => { one(); }; constructor(from: { run: () => void }) { ({ run: this.run } = from); } go(): void { this.run(); } }",
    "export class Joined { private run(): void { one(); } constructor(from: object) { Object.assign(this, from); } go(): void { this.run(); } }",
    "export class Keyed { private run = (): void => { one(); }; constructor(key: string, value: unknown) { (this as any)[key] = value; } go(): void { this.run(); } }",
    "export class Bound { @Input() run = (): void => { one(); }; go(): void { this.run(); } }",
    "export class Patched { run = (): void => { one(); }; go(): void { this.run(); } }",
    "export function patch(patched: Patched, from: object): void { Object.assign(patched, from); }",
    "export class Base { run(): void { one(); } go(): void { this.run(); } }",
    "export class Below extends Base { constructor(from: object) { super(); Object.assign(this, from); } }",
    "export let held = (): void => { one(); };",
    "export function replace(run: () => void): void { held = run; }",
    "export function goHeld(): void { held(); }",
    "export class Kept { title = ''; private run = (): void => { one(); }; constructor(key: string) { this.title = key; const other: Record<string, unknown> = {}; other[key] = 1; } go(): void { this.run(); } }",
    "export class Holder { user = { name: '' }; constructor(from: { name: string }) { this.user.name = from.name; } name(): void { one(); } go(): void { this.name(); } }",
    "export class Swapped { tag = { label: '' }; constructor(from: { label: string }) { this.tag = from; this.tag.label = from.label; } label(): void { one(); } go(): void { this.label(); } }",
    "export const table = { load: (): void => { one(); } };",
    "export function relay(load: () => void): void { table.load = load; }",
    "export function goTable(): void { table.load(); }",
    "export function goLocal(): void { let load = (): void => { one(); }; load(); }",
    "export class Sorter { sort(): void { one(); } go(): void { this.sort(); } }",
    "export function order(query: any): void { query.sort = 'name'; query.sort = one; }",
    "export class Names { names = { en: 1 }; constructor(key: 'en', value: number) { this.names[key] = value; } }",
    "",
  ].join("\n"),
  "src/page.ts": [
    "import { derived } from 'kit';",
    "import { one, two } from './lib';",
    "export class Page {",
    "  readonly ready = derived(() => { void fetch('/api/ready'); return one(); });",
    "  constructor() {}",
    "  load = (): void => { one(); void fetch('/api/load'); [1].forEach(() => { two(); }); };",
    "  start(): void { this.load(); }",
    "}",
    "export function build(): Page { return new Page(); }",
    "export function buildAndRead(): void { const page = new Page(); page.ready(); }",
    "export function poll(): void { void (async () => { await fetch('/api/poll'); one(); })(); }",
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

/** The steps, requests and leaves below the root as `name` or `name later`, each under its caller, then the cuts by reason and place. */
async function traced(file: string, symbol: string, queries = ask): Promise<string[]> {
  const result = await queries.trace.walk({ repo, repoId: "held-values", revision: "HEAD", targets: [{ file, symbol }] });
  assert.ok(result.ok && result.value.status !== "unknown", JSON.stringify(result));
  const { steps } = result.value.value;
  const nameOf = (id: number | undefined): string => (id === undefined || steps[id]!.parent === undefined ? "" : `${nameOf(steps[id]!.parent)}${steps[id]!.symbol} > `);
  const mark = (deferred: true | undefined): string => (deferred ? " later" : "");
  return [
    ...steps.flatMap(({ id, parent, symbol: name, deferred, leaves = [], effects = [] }) => [...(parent === undefined ? [] : [`${nameOf(parent)}${name}${mark(deferred)}`]), ...effects.flatMap((effect) => (effect.kind === "http" ? [`${nameOf(id)}${effect.target.path}${mark(effect.deferred)}`] : [])), ...leaves.map((leaf) => `${nameOf(id)}${leaf.symbol}${mark(leaf.deferred)}`)]),
    ...(result.value.status === "partial" ? result.value.cuts : []).map(({ reason, at }) => `CUT ${reason} ${at[0]!}`),
  ];
}

const shows = (lines: readonly string[], name: string): boolean => lines.some((line) => new RegExp(`(^|> )${name}( later)?$`).test(line));

test("a function of the repository a library was handed is shown or cut wherever the value the library made of it is called", async () => {
  for (const symbol of ["View.readTotal", "View.readNamed", "View.save"]) assert.ok(shows(await traced("src/store.ts", symbol), "one"), symbol);
  assert.deepEqual((await traced("src/store.ts", "saveAll")).map((line) => line.split(" ").slice(0, 2).join(" ")), ["CUT receiver-unproven"]);
  assert.deepEqual((await traced("src/store.ts", "read")).map((line) => line.split(" ").slice(0, 2).join(" ")), ["CUT callee-unknown"]);
});

test("a call of a member of a value a library made shows what the library was handed, which it may run later, and nothing where it was handed none", async () => {
  assert.deepEqual(await traced("src/requests.ts", "Reader.readAll"), ["all", "all > /api/all later", "all > one later"]);
  assert.equal((await traced("src/requests.ts", "Form.clearLater"))[0], "long later");
  assert.deepEqual(await traced("src/requests.ts", "Own.reload"), ["all", "all > /api/all later", "all > one later", "all"]);
  assert.deepEqual(await traced("src/requests.ts", "Form.clearLong"), ["long", "long > isLong later", "long > isLong > one"]);
  for (const symbol of ["Form.load", "Form.clear"]) assert.deepEqual(await traced("src/requests.ts", symbol), [], symbol);
});

test("a function of the repository a library was handed where a function returns the value is a cut at the declaration that holds the value, and one handed in a getter is the getter's", async () => {
  assert.deepEqual(await traced("src/requests.ts", "Reader.readCount"), ["count", "CUT function-value src/requests.ts:10 count"]);
  assert.deepEqual(await traced("src/requests.ts", "Reader.readFresh"), ["fresh", "fresh > one later"]);
});

test("a value read from another object is a step at each declaration it is read through, down to the one that has the library make it", async () => {
  assert.deepEqual((await traced("src/store.ts", "View.readTotal")).slice(0, 2), ["total", "total > total"]);
  assert.deepEqual(await traced("src/store.ts", "View.readCount"), ["count"]);
});

test("a read of an accessor runs its body, whatever its reader does with the value it returned, and is never settled as the library's code alone", async () => {
  for (const queries of [ask, askPlain]) {
    assert.deepEqual(await traced("src/getters.ts", "Feed.load", queries), ["all", "all > /api/feed"]);
    assert.deepEqual(await traced("src/getters.ts", "Feed.join", queries), ["last", "last > one"]);
    assert.deepEqual(await traced("src/returned.ts", "Late.runGetter", queries), ["go"]);
    assert.deepEqual(await traced("src/getters.ts", "Feed.joinNames", queries), ["CUT receiver-unproven src/getters.ts:10 this.names.join"]);
  }
});

test("a function is not the constant of its name that it holds", async () => {
  assert.deepEqual(await traced("src/getters.ts", "recount", askPlain), ["count", "count > one"]);
});

test("the type checker states no step: a call whose receiver a token, a mixin or a parameter may give is a cut", async () => {
  assert.deepEqual(await traced("src/stands.ts", "logWarn"), ["CUT receiver-unproven src/stands.ts:7 inject().warn"]);
  assert.deepEqual((await traced("src/stands.ts", "start")).map((line) => line.split(" ").slice(0, 2).join(" ")), ["CUT receiver-unproven"]);
});

test("a value a class below declares again is a cut naming both, never the code of the library that made it", async () => {
  for (const name of ["List", "Given", "Fixed", "Made"]) {
    const result = await ask.trace.walk({ repo, repoId: "held-values", revision: "HEAD", targets: [{ file: "src/stands.ts", symbol: `read${name}` }] });
    assert.ok(result.ok && result.value.status === "partial", JSON.stringify(result));
    assert.deepEqual(result.value.cuts.map(({ reason, at }) => [reason, at[0]!.replace(/^.* /, ""), at.slice(1)]), [["function-value", `total${name}`, [`src/stands.ts::Below${name}.total${name}`]]], name);
    assert.deepEqual(result.value.value.steps.flatMap(({ external = [] }) => external.flatMap(({ names }) => names)).filter((called) => called.includes("total")), [], name);
  }
});

test("a call of a value runs nothing of what built it: what the initializer calls outside the functions it hands over belongs to the construction", async () => {
  assert.deepEqual(await traced("src/built.ts", "Built.readMade"), ["made", "CUT function-value src/built.ts:6 made"]);
  assert.deepEqual(await traced("src/built.ts", "Built.readRows"), ["rows", "rows > one later", "rows > two later"]);
  assert.deepEqual(await traced("src/built.ts", "Built.readLive"), ["live", "live > one later"]);
  const read = await ask.trace.walk({ repo, repoId: "held-values", revision: "HEAD", targets: [{ file: "src/built.ts", symbol: "Built.readLive" }] });
  assert.ok(read.ok && read.value.status === "complete", JSON.stringify(read));
  assert.deepEqual(read.value.value.steps.filter(({ symbol, external }) => symbol === "live" && external !== undefined), []);
  assert.deepEqual((await traced("src/built.ts", "Shelf.reload")).filter((line) => line.includes("/api/live")), ["constructor > live > /api/live"]);
  for (const queries of [ask, askPlain]) assert.deepEqual(await traced("src/built.ts", "Built.choose", queries), ["pick", "pick > one", "pick > two"]);
  const both = await traced("src/built.ts", "buildAndChoose", askPlain);
  assert.deepEqual(both.filter((line) => line.includes("/api/") || line.startsWith("choose")), ["constructor > made > reader > /api/reader", "constructor > rows > flag > /api/flag", "constructor > live > /api/live", "choose", "choose > pick", "choose > pick > one", "choose > pick > two"]);
});

test("a call of a member also runs what its factory or its expression returned, which the declaration does not show", async () => {
  for (const [symbol, member, line] of [["Late.runWrapped", "wrapped", 5], ["Late.runEither", "either", 6]] as const) {
    assert.deepEqual((await traced("src/returned.ts", symbol, askPlain)).filter((entry) => entry.startsWith("CUT function-value")), [`CUT function-value src/returned.ts:${line} ${member}`]);
  }
});

test("a call of a member that holds a function runs what the function does, whose own function values run later", async () => {
  assert.deepEqual(await traced("src/page.ts", "Page.start"), ["load", "load > /api/load", "load > one", "load > two later"]);
  assert.deepEqual((await traced("src/page.ts", "Page.load")).filter((line) => line.includes("later")), ["two later"]);
});

test("building an object makes what its members hold: a value whose function runs later, and nothing of a member that is a function or a constant", async () => {
  assert.deepEqual(await traced("src/page.ts", "build"), ["constructor", "constructor > ready", "constructor > ready > /api/ready later", "constructor > ready > one later"]);
  assert.deepEqual(await traced("shelf/Shelf.java", "Maker.build"), ["Shelf", "Shelf > own", "Shelf > own > make"]);
});

test("one trace that builds a member and calls it states both runs, with a request at the run that makes it", async () => {
  assert.deepEqual(await traced("src/page.ts", "buildAndRead"), ["constructor", "constructor > ready", "constructor > ready > one later", "ready", "ready > /api/ready", "ready > one"]);
});

test("the function a library makes a value of runs with a call of the value", async () => {
  assert.deepEqual(await traced("src/store.ts", "View.readTotal"), ["total", "total > total", "total > total > one"]);
});

test("a call of a value an earlier step made names the library's code it runs", async () => {
  const result = await ask.trace.walk({ repo, repoId: "held-values", revision: "HEAD", targets: [{ file: "src/store.ts", symbol: "countTwice" }] });
  assert.ok(result.ok && result.value.status !== "unknown", JSON.stringify(result));
  assert.deepEqual(result.value.value.steps.filter(({ symbol, seen }) => symbol === "named" && seen !== undefined).map(({ external }) => external), [[{ kind: "import", module: "kit", names: ["counter.named"] }]]);
});

test("an async function called where it is written runs as its body does", async () => {
  assert.deepEqual(await traced("src/page.ts", "poll", askPlain), ["/api/poll", "one"]);
});

test("a member or a variable something else writes is a step with a cut naming each write, wherever its name or the class it is written on reaches", async () => {
  const cutsOf = async (symbol: string): Promise<string[]> => {
    const result = await askPlain.trace.walk({ repo, repoId: "held-values", revision: "HEAD", targets: [{ file: "src/writes.ts", symbol }] });
    assert.ok(result.ok && result.value.status !== "unknown", JSON.stringify(result));
    return result.value.status === "partial" ? result.value.cuts.flatMap(({ reason, cause = [] }) => cause.map((at) => `${reason} ${at.replace("src/writes.ts:", "")}`)) : [];
  };
  const written = { "Named.go": [3], "Taken.go": [4], "Joined.go": [5], "Keyed.go": [6], "Bound.go": [7], "Patched.go": [9], "Base.go": [11], goHeld: [13], "Kept.go": [], "Holder.go": [], "Swapped.go": [], "Sorter.go": [], goTable: [19], goLocal: [] };
  for (const [symbol, lines] of Object.entries(written)) assert.deepEqual(await cutsOf(symbol), lines.map((line) => `function-value ${line} reassignment`), symbol);
});
