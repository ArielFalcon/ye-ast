import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { composeQueries } from "./compose.ts";
import type { ImpactValue } from "../core/domain/impact/impact-fact.ts";
import type { Fact } from "../core/domain/shared/fact.ts";

const java = (name: string, lines: readonly string[]): [string, string] => [`src/main/java/p/${name}.java`, `${["package p;", ...lines].join("\n")}\n`];

const FILES: Record<string, string> = Object.fromEntries([
  java("Money", ["public class Money {", "  Money(int cents) { round(); }", "  Money(int whole, int part) { }", "  Money(String text) { }", "  void round() { }", "  void print() { }", "}"]),
  java("Shop", ["public class Shop {", "  Money pair() { return new Money(5, 3); }", "  Money one() { return new Money(5); }", "  Object anonymous() { return new Money(1, 2) { }; }", "  final Money initial = new Money(7, 8);", "}"]),
  java("Built", ["@lombok.AllArgsConstructor", "public class Built {", "  int a; int b; int c;", "  Built(int a) { }", "}"]),
  java("Builds", ["public class Builds {", "  Object all() { return new Built(1, 2, 3); }", "}"]),
  java("Base", ["public class Base {", "  Base() { }", "  Base(int size) { }", "}"]),
  java("Plain", ["public class Plain extends Base { }"]),
  java("Deeper", ["public class Deeper extends Plain {", "  Deeper(String s) { }", "}"]),
  java("Written", ["public class Written extends Base {", "  Written(int n) { }", "  Written(int n, int m) { super(n); }", "  Written() { this(1); }", "}"]),
  java("Makes", ["public class Makes {", "  Object plain() { return new Plain(); }", "}"]),
  java("Color", ["public enum Color {", "  RED(1),", "  BLUE(2) { int more() { return 1; } };", "  Color(int code) { }", "}"]),
  java("Shade", ["public enum Shade {", "  DARK,", "  @Deprecated PALE(1),", "  @Deprecated ODD(2) { int more() { return 1; } },", "  WIDE(3, 4);", "  Shade() { }", "  Shade(int code) { }", "  Shade(int from, int to) { }", "}"]),
  ["src/log.ts", "export class Log {\n  constructor(public name: string) {}\n}\n"],
  ["src/sub.ts", "import { Log } from './log';\nexport class PlainLog extends Log {}\nexport class DeepLog extends PlainLog {}\nexport class FileLog extends Log {\n  constructor(path: string) {\n    super(path);\n  }\n}\n"],
  ["src/late.ts", "import { Log } from './log';\nexport class LateLog extends Log {\n  constructor() {\n    const start = () => {\n      super('late');\n    };\n    start();\n  }\n}\n"],
  ["src/use.ts", "import { Log } from './log';\nimport { DeepLog } from './sub';\nexport function make() {\n  return new Log('a');\n}\nexport function deep() {\n  return new DeepLog('c');\n}\n"],
  ["src/top.ts", "import { Log } from './log';\nnew Log('top');\nexport function other() {\n  return 1;\n}\n"],
  java("Veh", ["public class Veh {", "  public static class Builder { public Builder() { } }", "}"]),
  java("Car", ["public class Car extends Veh {", "  public static class Builder extends Veh.Builder {", "    public Builder() { }", "  }", "}"]),
  java("Builders", ["public class Builders {", "  Object veh() { return new Veh.Builder(); }", "  Object car() { return new Car.Builder(); }", "}"]),
  ["src/app/child.component.ts", "import { Component } from '@angular/core';\n@Component({ selector: 'app-child', template: '<p></p>' })\nexport class ChildComponent {\n  constructor() {}\n}\n"],
  ["src/app/parent.component.ts", "import { Component } from '@angular/core';\n@Component({ selector: 'app-parent', templateUrl: './parent.component.html' })\nexport class ParentComponent {}\n"],
  ["src/app/parent.component.html", "<div>\n  <!-- <app-child></app-child> -->\n</div>\n"],
  ["package.json", '{ "dependencies": { "@angular/core": "17.0.0" } }\n'],
  ["tsconfig.json", '{ "compilerOptions": { "strict": true, "module": "ESNext", "moduleResolution": "bundler" }, "include": ["src"] }\n'],
]);

let root: string;
let repo: string;
let scratchRoot: string;

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };

before(async () => {
  root = await mkdtemp(join(tmpdir(), "ye-ast-constructor-callers-"));
  repo = join(root, "repo");
  scratchRoot = join(root, "scratch");
  await mkdir(scratchRoot);
  for (const [path, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: ENV });
  execFileSync("git", ["add", "."], { cwd: repo, env: ENV });
  execFileSync("git", ["commit", "-qm", "fixture"], { cwd: repo, env: ENV });
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const path = (type: string): string => `src/main/java/p/${type}.java`;

async function ask(target: { file: string; symbol: string } | { file: string; start: number; end: number }, depth = 1): Promise<Fact<ImpactValue>> {
  const result = await composeQueries({ scratchRoot }).impact.callers({ repo, repoId: "constructor-callers", revision: "HEAD", targets: [target], budget: { depth } });
  assert.ok(result.ok && result.value.status !== "unknown", JSON.stringify(result));
  return result.value;
}

/** The dependents that run something, each with the line where it does. */
const runs = (fact: Fact<ImpactValue>): string[] => (fact.status === "unknown" ? [] : fact.value.symbols.flatMap(({ file, symbol, depth, via }) => (depth > 0 && via?.basis === "call" ? [`${basename(file)}:${symbol} L${via.lines?.join(",")}`] : [])));
/** The places a cut names as possible callers. */
const undecided = (fact: Fact<ImpactValue>): string[] => (fact.status === "partial" ? fact.cuts.filter(({ reason }) => reason === "hidden-caller").flatMap(({ at }) => at.slice(1).map((place) => basename(place))) : []);

test("a construction is a caller of the constructor its number of arguments selects, a field's and an anonymous subclass's included", async () => {
  const pair = await ask({ file: path("Money"), start: 4, end: 4 });

  assert.deepEqual(runs(pair), ["Shop.java:pair L3", "Shop.java:anonymous L5", "Shop.java:initial L6"]);
  assert.deepEqual(undecided(pair), []);
});

test("a construction several constructors accept is a cut for each of them, and a caller where all of them are asked", async () => {
  const one = await ask({ file: path("Money"), start: 5, end: 5 });
  assert.deepEqual([runs(one), undecided(one)], [[], ["Shop.java:4 Money"]]);

  const all = await ask({ file: path("Money"), symbol: "Money.Money" });
  assert.ok(runs(all).includes("Shop.java:one L4"), JSON.stringify(runs(all)));
  assert.deepEqual(undecided(all), []);
});

test("a construction no written constructor accepts is a cut, never a caller of the one the class writes", async () => {
  const fact = await ask({ file: path("Built"), symbol: "Built.Built" });

  assert.deepEqual([runs(fact), undecided(fact)], [[], ["Builds.java:3 Built"]]);
});

test("a constructor of no arguments is run by the subclass constructors that chain to nothing else and by whoever constructs a subclass that writes none", async () => {
  const fact = await ask({ file: path("Base"), start: 3, end: 3 });

  assert.deepEqual(runs(fact), ["Deeper.java:Deeper L3", "Makes.java:plain L3", "Written.java:Written L3"]);
  assert.deepEqual(runs(await ask({ file: path("Base"), start: 4, end: 4 })), ["Written.java:Written L4"]);
});

test("the constants of an enum are the callers of its constructor, one with a class body included", async () => {
  assert.deepEqual(runs(await ask({ file: path("Color"), symbol: "Color.Color" })), ["Color.java:RED L3", "Color.java:BLUE L4"]);
});

test("a constant is a caller of the constructor its number of arguments selects, and of no other of its enum", async () => {
  const asked = await Promise.all([7, 8, 9].map((line) => ask({ file: path("Shade"), start: line, end: line })));

  assert.deepEqual(asked.map(runs), [["Shade.java:DARK L3"], ["Shade.java:PALE L4", "Shade.java:ODD L5"], ["Shade.java:WIDE L6"]]);
  assert.deepEqual(asked.map(undecided), [[], [], []]);
});

test("a TypeScript constructor is run by its constructions, by super(...), in a function a constructor holds too, and by constructions of the subclasses that write none", async () => {
  const fact = await ask({ file: "src/log.ts", symbol: "Log.constructor" });

  assert.deepEqual(runs(fact), ["late.ts:start L5", "sub.ts:constructor L6", "use.ts:make L4", "use.ts:deep L7"]);
});

test("a constructor overrides none: whoever constructs the class above runs no constructor of the class below, in Java nor in TypeScript", async () => {
  assert.deepEqual(runs(await ask({ file: path("Car"), start: 4, end: 4 })), ["Builders.java:car L4"]);
  assert.deepEqual(runs(await ask({ file: "src/sub.ts", symbol: "FileLog.constructor" })), []);
});

test("a component a template names only in a comment is not constructed there: the index's guess is no edge", async () => {
  const fact = await ask({ file: "src/app/child.component.ts", symbol: "ChildComponent.constructor" });
  assert.ok(fact.status !== "unknown");

  assert.deepEqual(fact.value.symbols.filter(({ depth }) => depth > 0), []);
});

test("a construction in a file's top-level statements is the file's, not its declarations'", async () => {
  const fact = await ask({ file: "src/log.ts", symbol: "Log.constructor" });
  assert.ok(fact.status !== "unknown");

  assert.deepEqual(fact.value.symbols.filter(({ file }) => file === "src/top.ts").map(({ kind, via }) => [kind, via?.lines]), [["file", [2]]]);
});

test("a method a constructor calls reaches whoever constructs, and one it does not call never does (ADR-0017)", async () => {
  assert.deepEqual(undecided(await ask({ file: path("Money"), symbol: "Money.round" }, 2)), ["Shop.java:4 Money"]);
  const print = await ask({ file: path("Money"), symbol: "Money.print" }, 3);

  assert.deepEqual([print.status, runs(print)], ["complete", []]);
});
