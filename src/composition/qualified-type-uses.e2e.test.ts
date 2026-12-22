import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { composeQueries } from "./compose.ts";
import type { ImpactValue } from "../core/domain/impact/impact-fact.ts";
import type { Fact } from "../core/domain/shared/fact.ts";

const java = (name: string, lines: readonly string[], pack = "p"): [string, string] => [`src/main/java/${pack}/${name}.java`, `${[`package ${pack};`, ...lines].join("\n")}\n`];

const FILES: Record<string, string> = Object.fromEntries([
  java("Util", ["public class Util {", "  static int twice(int x) { return 2 * x; }", "  static int thrice(int x) { return Util.twice(x) + x; }", "}"]),
  java("Kind", ["public enum Kind {", "  A, B;", "}"]),
  java("Calls", ["public class Calls {", "  int call() {", "    return Util.twice(1);", "  }", "  Object reference() {", "    java.util.function.IntUnaryOperator op = Util::twice;", "    return op;", "  }", "  private int field = Util.twice(3);", "}"]),
  java("Names", ["public class Names {", "  String constant() { return Kind.A.name(); }", "  Object[] all() { return Kind.values(); }", "  // Kind.values() is only spoken of here, and \"Kind.A\" too", "  String text() { return \"Kind.A\"; }", "}"]),
  java("Holds", ["public class Holds {", "  Calls calls;", "}"]),
  java("Util", ["public class Util {", "  static int twice(int x) { return x; }", "}"], "q"),
  java("Other", ["public class Other {", "  int own() { return Util.twice(1); }", "}"], "q"),
  java("Wild", ["import p.*;", "public class Wild {", "  int wild() { return Util.thrice(1); }", "}"], "r"),
  java("Torn", ["import p.*;", "import q.*;", "public class Torn {", "  int torn() { return Util.thrice(1); }", "}"], "s"),
  java("Util", ["public class Util {", "}"], "t"),
  java("Point", ["public record Point(int x) {", "  static final int ZERO = Kind.A.ordinal();", "}"], "p"),
]);

let root: string;
let repo: string;
let scratchRoot: string;

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };

before(async () => {
  root = await mkdtemp(join(tmpdir(), "ye-ast-qualified-type-uses-"));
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

async function ask(file: string, symbol: string, depth: number): Promise<Exclude<Fact<ImpactValue>, { status: "unknown" }>> {
  const result = await composeQueries({ scratchRoot }).impact.callers({ repo, repoId: "qualified-type-uses", revision: "HEAD", targets: [{ file: `src/main/java/${file}`, symbol }], budget: { depth } });
  assert.ok(result.ok && result.value.status !== "unknown", JSON.stringify(result));
  return result.value;
}

/** What uses a type or runs a member, each with the lines where it does; never what only contains such a use. */
const uses = ({ value }: { value: ImpactValue }): string[] => value.symbols.flatMap(({ file, symbol, depth, via }) => (depth > 0 && via !== undefined && via.basis !== "contains" ? [`${basename(file)}:${symbol} ${via.derivation} L${via.lines?.join(",")}`] : []));
const undecided = (fact: Awaited<ReturnType<typeof ask>>): string[] => (fact.status === "partial" ? fact.cuts.filter(({ reason }) => reason === "hidden-caller").flatMap(({ at }) => at.slice(1).map((place) => basename(place))) : []);

test("whoever calls or references a static member names its type, and a homonym type's users and the type's own code do not", async () => {
  const fact = await ask("p/Util.java", "Util", 1);

  assert.deepEqual(uses(fact), ["Calls.java:call proven L4", "Calls.java:reference proven L7", "Calls.java:field proven L10", "Wild.java:wild proven L4"]);
});

test("a name two imports on demand may supply is a cut at each of the types they offer, never a proven use, and nothing at a homonym the file cannot see", async () => {
  assert.deepEqual(undecided(await ask("p/Util.java", "Util", 1)), ["Torn.java:5 Util"]);
  const other = await ask("q/Util.java", "Util", 1);
  assert.deepEqual([undecided(other), uses(other)], [["Torn.java:5 Util"], ["Other.java:own proven L3"]]);
  const unseen = await ask("t/Util.java", "Util", 1);
  assert.deepEqual([unseen.status, uses(unseen)], ["complete", []]);
});

test("a member called on an enum's constant and one the language supplies name the enum, and a comment or a text does not", async () => {
  const fact = await ask("p/Kind.java", "Kind", 1);

  assert.deepEqual(uses(fact), ["Names.java:constant proven L3", "Names.java:all proven L4"]);
});

test("a use the index holds no declaration around is a cut at the type, never silence", async () => {
  assert.deepEqual(undecided(await ask("p/Kind.java", "Kind", 1)), ["Point.java:3 Kind"]);
});

test("a caller of one member is no dependent of another: the type a member enters follows no qualified use (ADR-0017)", async () => {
  assert.deepEqual(uses(await ask("p/Util.java", "Util.thrice", 2)).filter((use) => use.startsWith("Calls.java")), []);
});
