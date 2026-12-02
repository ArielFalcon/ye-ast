import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EXIT_CODE } from "../cli/main.ts";
import type { TraceValue } from "../core/domain/trace/trace-fact.ts";
import type { Cut } from "../core/domain/shared/fact.ts";
import { composeCli } from "./compose.ts";

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

let workspace: string;
let repo: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "ye-ast-"));
  repo = join(workspace, "shop");
  mkdirSync(repo);
  mkdirSync(join(workspace, "scratch"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: GIT_ENV });
});

afterEach(() => rmSync(workspace, { recursive: true, force: true }));

function commit(files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  execFileSync("git", ["add", "-A"], { cwd: repo, env: GIT_ENV });
  execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: repo, env: GIT_ENV });
}

async function trace(target: string): Promise<{ status: string; value: TraceValue; cuts?: readonly Cut[] }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await composeCli({ scratchRoot: join(workspace, "scratch"), indexCache: join(workspace, "cache") })(["trace", repo, target], { out: (line) => stdout.push(line), err: (line) => stderr.push(line) });
  assert.equal(code, EXIT_CODE.ok, stderr.join("\n"));
  return JSON.parse(stdout.join("\n"));
}

test("a body in a source no syntax reader parses keeps the index's calls instead of cutting them as unplaced", async () => {
  commit({
    "src/main/java/shop/Pricing.java": `package shop;

public class Pricing {
  public int total(int a, int b) {
    return a + b;
  }
}
`,
    "src/main/java/shop/Check.java": `package shop;

public class Check {
  private final Pricing pricing = new Pricing();

  public boolean run() {
    return pricing.total(1, 2) == 3;
  }

  public void broken() {
    int x = ;
  }
}
`,
  });

  const fact = await trace("src/main/java/shop/Check.java:run");

  assert.equal(fact.status, "partial");
  assert.deepEqual(fact.cuts?.map(({ reason, at }) => [reason, at[0]]), [["advice-undecided", "src/main/java/shop/Pricing.java:4 total"]]);
  assert.deepEqual(fact.value.steps.flatMap((step) => [step.symbol, ...(step.leaves ?? []).map((leaf) => leaf.symbol)]), ["run", "total"]);
});
