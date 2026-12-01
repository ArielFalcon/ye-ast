import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { composeCli } from "./compose.ts";

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };

test("advice at an unproven proxy entry is an explicit cut", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "ye-ast-"));
  const repo = join(workspace, "repo");
  mkdirSync(repo);
  mkdirSync(join(workspace, "scratch"));
  try {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
    const files: Record<string, string> = {
      "src/main/java/app/Use.java": "package app; class Use { Plain field; void entry() { field.save(); } void direct() { new Plain().save(); } }",
      "src/main/java/app/Plain.java": "package app; import org.springframework.stereotype.Component; @Component class Plain { void save() {} }",
      "src/main/java/app/Logging.java": `package app;
import org.aspectj.lang.annotation.*;
@Aspect class Logging { @Around("bean(any)") Object around() { return null; } }`,
    };
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), content); }
    execFileSync("git", ["add", "-A"], { cwd: repo, env });
    execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: repo, env });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await composeCli({ scratchRoot: join(workspace, "scratch"), indexCache: join(workspace, "cache") })(["trace", repo, "src/main/java/app/Use.java:entry"], { out: (line) => stdout.push(line), err: (line) => stderr.push(line) });
    assert.equal(code, 0, stderr.join("\n"));
    const answer = JSON.parse(stdout.join("\n"));
    assert.equal(answer.status, "partial");
    assert.ok(answer.cuts.some((cut: { reason: string; at: string[] }) => cut.reason === "advice-undecided" && cut.at[0] === "src/main/java/app/Logging.java:3 advice"));
    writeFileSync(join(repo, "src/main/java/app/Logging.java"), `package app;
import org.aspectj.lang.annotation.*;
import org.springframework.stereotype.Component;
@Aspect @Component class Logging { @Before("execution(* app.Plain.*(..))") void before() {} }`);
    execFileSync("git", ["add", "-A"], { cwd: repo, env });
    execFileSync("git", ["commit", "-q", "-m", "readable advice"], { cwd: repo, env });
    stdout.length = 0;
    stderr.length = 0;
    const nextCode = await composeCli({ scratchRoot: join(workspace, "scratch"), indexCache: join(workspace, "cache") })(["trace", repo, "src/main/java/app/Use.java:entry"], { out: (line) => stdout.push(line), err: (line) => stderr.push(line) });
    assert.equal(nextCode, 0, stderr.join("\n"));
    const next = JSON.parse(stdout.join("\n"));
    assert.ok(!next.value.steps.some((step: { via?: string }) => step.via === "advice"));
    assert.ok(next.cuts?.some((cut: { reason: string; at: string[] }) => cut.reason === "advice-undecided" && cut.at[0] === "src/main/java/app/Logging.java:4 advice"));
    stdout.length = 0;
    stderr.length = 0;
    const directCode = await composeCli({ scratchRoot: join(workspace, "scratch"), indexCache: join(workspace, "cache") })(["trace", repo, "src/main/java/app/Use.java:direct"], { out: (line) => stdout.push(line), err: (line) => stderr.push(line) });
    assert.equal(directCode, 0, stderr.join("\n"));
    const direct = JSON.parse(stdout.join("\n"));
    assert.ok(!direct.value.steps.some((step: { via?: string }) => step.via === "advice"));
    assert.ok(direct.cuts?.some((cut: { reason: string; at: string[] }) => cut.reason === "advice-undecided" && cut.at[0] === "src/main/java/app/Logging.java:4 advice"));
    stdout.length = 0;
    stderr.length = 0;
    const callersCode = await composeCli({ scratchRoot: join(workspace, "scratch"), indexCache: join(workspace, "cache") })(["callers", repo, "src/main/java/app/Logging.java:before"], { out: (line) => stdout.push(line), err: (line) => stderr.push(line) });
    assert.equal(callersCode, 0, stderr.join("\n"));
    const callers = JSON.parse(stdout.join("\n"));
    assert.ok(callers.value.symbols.some((symbol: { symbol: string; via?: { basis: string } }) => symbol.symbol === "save" && symbol.via?.basis === "relation"));
    assert.ok(callers.value.symbols.some((symbol: { symbol: string }) => symbol.symbol === "entry"));
    stdout.length = 0;
    stderr.length = 0;
    const impactCode = await composeCli({ scratchRoot: join(workspace, "scratch"), indexCache: join(workspace, "cache") })(["impact", repo, "--base", "HEAD~1"], { out: (line) => stdout.push(line), err: (line) => stderr.push(line) });
    assert.equal(impactCode, 0, stderr.join("\n"));
    const impact = JSON.parse(stdout.join("\n"));
    assert.ok(impact.value.symbols.some((symbol: { symbol: string; via?: { basis: string } }) => symbol.symbol === "save" && symbol.via?.basis === "relation"));
    assert.ok(impact.value.symbols.some((symbol: { symbol: string }) => symbol.symbol === "entry"));
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});
