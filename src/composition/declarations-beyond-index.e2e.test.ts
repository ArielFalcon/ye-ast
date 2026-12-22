import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { composeQueries } from "./compose.ts";
import type { OutlineDeclaration } from "../core/domain/outline/outline-fact.ts";

/**
 * A type or a member the sources write is a declaration of its file whether or not the index has a node for it
 * (ADR-0172): every family lists it, takes it as a target and binds to it, and what its body writes is its own.
 */
const java = (name: string, lines: readonly string[]): [string, string] => [`src/main/java/p/${name}.java`, `${["package p;", ...lines].join("\n")}\n`];

const FILES: Record<string, string> = Object.fromEntries([
  java("Visits", [
    "import java.util.List;",
    "public record Visits(List<Visit> items, int total) implements Sized {",
    "  static final int LIMIT = Util.limit();",
    "  public Visits { items = Util.copy(items); }",
    "  public Visits() { this(List.of(), 0); }",
    "  public int size() { return items.size(); }",
    "}",
  ]),
  java("Visit", ["public record Visit(String label) {}"]),
  java("Sized", ["public interface Sized {", "  int MAX = Util.limit(), MIN = 1;", "  int size();", "  int TWICE = MIN * 2;", "}"]),
  java("Check", ["public @interface Check {", "  String message() default \"no\";", "  int value() default 0;", "}"]),
  java("Pet", ["@Check(message = \"x\")", "public class Pet {", "  @Check(Sized.MIN) int age;", "  static final int BOTH = Sized.MIN + 1;", "  @Check void none() {}", "}"]),
  java("Level", ["public enum Level {", "  LOW,", "  HIGH { int code() { return 2; } };", "  int code() { return 1; }", "}"]),
  java("Util", ["import java.util.List;", "public class Util {", "  static int limit() { return 3; }", "  static <T> List<T> copy(List<T> all) { return List.copyOf(all); }", "}"]),
  java("Client", ["import java.util.List;", "public class Client {", "  Visits full() { return new Visits(List.of(), 3); }", "  Object one() { return new Visit(\"a\"); }", "  int count(Sized sized) { return sized.size(); }", "  Visits none() { return new Visits(); }", "  int own(Visits visits) { return visits.size(); }", "}"]),
  ["src/model.ts", "export interface Metrics {\n  count: number;\n  run(): void;\n}\nexport class Option {\n  constructor(public name: string, plain: number, private readonly made = make()) {}\n}\nexport function make(): number {\n  return 1;\n}\n"],
]);

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };

let root: string;
let repo: string;
let queries: ReturnType<typeof composeQueries>;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "ye-ast-declarations-beyond-index-"));
  repo = join(root, "repo");
  const scratchRoot = join(root, "scratch");
  await mkdir(scratchRoot);
  for (const [path, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: ENV });
  execFileSync("git", ["add", "."], { cwd: repo, env: ENV });
  execFileSync("git", ["commit", "-qm", "fixture"], { cwd: repo, env: ENV });
  queries = composeQueries({ scratchRoot, indexCache: join(root, "cache") });
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const AT = { repoId: "fixture", revision: "main" };
const fileOf = (name: string): string => (name.includes(".") ? name : `src/main/java/p/${name}.java`);

async function outline(name: string): Promise<{ status: string; paths: string[] }> {
  const result = await queries.outline.outline({ repo, ...AT, files: [fileOf(name)] });
  assert.ok(result.ok && result.value.status !== "unknown", JSON.stringify(result));
  const pathsOf = (declarations: readonly OutlineDeclaration[], around: string): string[] =>
    declarations.flatMap(({ kind, name, placement, children = [] }) => {
      const path = kind === "namespace" ? "" : `${around}${name}`;
      return [...(kind === "namespace" ? [] : [`${kind} ${path}${placement === undefined ? "" : " unplaced"}`]), ...pathsOf(children, path === "" ? "" : `${path}.`)];
    });
  return { status: result.value.status, paths: pathsOf(result.value.value.files![0]!.declarations, "") };
}

async function callers(name: string, symbol: string): Promise<{ status: string; seeds: string[]; at: string[] }> {
  const result = await queries.impact.callers({ repo, ...AT, targets: [{ file: fileOf(name), symbol }] });
  assert.ok(result.ok, JSON.stringify(result));
  assert.ok(result.value.status !== "unknown", JSON.stringify(result.value));
  const { seeds, symbols } = result.value.value;
  return {
    status: result.value.status,
    seeds: seeds.map(({ symbol, line }) => `${symbol}:${line}`),
    at: symbols.filter(({ via }) => via !== undefined && via.basis !== "contains").map((each) => `${each.depth} ${each.kind} ${each.symbol} ${basename(each.file)}:${each.via!.lines?.join(",") ?? ""} ${each.via!.basis}`).sort(),
  };
}

test("an outline lists each type and member the sources write under the declaration that holds it, the ones the index has no node for included", async () => {
  assert.deepEqual(await outline("Visits"), { status: "complete", paths: ["class Visits", "field Visits.items", "field Visits.total", "constant Visits.LIMIT", "method Visits.Visits", "method Visits.Visits", "method Visits.size"] });
  assert.deepEqual((await outline("Sized")).paths, ["interface Sized", "constant Sized.MAX", "constant Sized.MIN", "method Sized.size", "constant Sized.TWICE"]);
  assert.deepEqual((await outline("Check")).paths, ["interface Check", "method Check.message", "method Check.value"]);
  assert.deepEqual((await outline("Level")).paths, ["enum Level", "enum_member Level.LOW", "enum_member Level.HIGH", "method Level.HIGH.code", "method Level.code"]);
  assert.deepEqual((await outline("src/model.ts")).paths, ["interface Metrics", "property Metrics.count", "method Metrics.run", "class Option", "method Option.constructor", "property Option.name", "property Option.made", "function make"]);
});

test("a record is the target its name selects, and its users are those of the type, never those of one of its constructors", async () => {
  assert.deepEqual(await callers("Visits", "Visits"), {
    status: "complete",
    seeds: ["Visits:3", "Visits:5", "Visits:6"],
    at: ["1 method full Client.java:4 call", "1 method none Client.java:7 call", "1 method own Client.java:8 reference"],
  });
  assert.deepEqual((await callers("Visit", "Visit")).at.filter((at) => at.startsWith("1")), ["1 class Visits Visits.java:3 reference", "1 method one Client.java:5 call"]);
});

test("what a declaration without a node writes is its own: its calls make it a caller", async () => {
  const { status, at } = await callers("Util", "Util.copy");
  assert.deepEqual([status, at], ["complete", ["1 method Visits Visits.java:5 call", "2 method Visits Visits.java:6 call", "2 method full Client.java:4 call", "3 method none Client.java:7 call"]]);
  assert.deepEqual((await callers("Util", "Util.limit")).at, ["1 constant LIMIT Visits.java:4 call", "1 constant MAX Sized.java:3 call"]);
  assert.deepEqual((await callers("src/model.ts", "make")).at, ["1 method constructor model.ts:6 call"], "the default of a parameter runs in the constructor that writes it");
});

test("a constant of an interface and an element of an annotation type are used where the sources read or state them", async () => {
  assert.deepEqual(await callers("Sized", "Sized.MIN"), { status: "complete", seeds: ["MIN:3"], at: ["1 constant BOTH Pet.java:5 reference", "1 constant TWICE Sized.java:5 reference", "1 field age Pet.java:4 reference"] });
  assert.deepEqual(await callers("Check", "Check.message"), { status: "complete", seeds: ["message:3"], at: ["1 class Pet Pet.java:2 reference"] });
  assert.deepEqual((await callers("Check", "Check.value")).at, ["1 field age Pet.java:4 reference"], "a lone argument states the element `value`, and a marker states none");
});

test("a method of a record implements the method of the interface the record states", async () => {
  assert.deepEqual((await callers("Visits", "Visits.size")).at, ["0 method size Sized.java: dispatch", "1 method count Client.java:6 call", "1 method own Client.java:8 call"]);
});
