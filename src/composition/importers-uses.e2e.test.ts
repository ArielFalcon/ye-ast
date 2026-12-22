import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { composeQueries } from "./compose.ts";
import type { ImportedFile } from "../core/domain/impact/importers-fact.ts";

const J = "src/main/java/shop";
const component = (selector: string, name: string, template: string, imports = "") =>
  `import { Component } from "@angular/core";\n${imports}\n@Component({ selector: "${selector}", ${template}${imports === "" ? "" : ", imports: [Card]"} })\nexport class ${name} {}\n`;

const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture", dependencies: { "@angular/core": "21.0.0" } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "bundler" } }),
  [`${J}/Store.java`]: "package shop;\n\npublic interface Store {\n  int count();\n}\n",
  [`${J}/JdbcStore.java`]: "package shop;\n\npublic class JdbcStore implements Store {\n  public int count() {\n    return 1;\n  }\n}\n",
  "src/app/card.ts": component("app-card", "Card", 'template: "<p></p>"'),
  "src/app/shown.ts": component("app-shown", "Shown", 'templateUrl: "./shown.html"', 'import { Card } from "./cards";\n'),
  "src/app/shown.html": "<h1></h1>\n<app-card></app-card>\n",
  "src/app/hidden.ts": component("app-hidden", "Hidden", 'templateUrl: "./hidden.html"'),
  "src/app/hidden.html": "<h1></h1>\n<!-- <app-card></app-card> -->\n",
  "src/app/cards.ts": 'export * from "./card";\n',
};

let root: string;
let queries: ReturnType<typeof composeQueries>;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "ye-ast-importers-uses-"));
  const repo = join(root, "repo");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env });
  await mkdir(join(root, "scratch"), { recursive: true });
  for (const [path, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "fixture");
  queries = composeQueries({ scratchRoot: join(root, "scratch"), indexCache: join(root, "cache") });
});

after(() => rm(root, { recursive: true, force: true }));

async function importersOf(file: string): Promise<{ status: string; entry: ImportedFile }> {
  const answer = await queries.impact.importers({ repo: join(root, "repo"), repoId: "importers-uses", revision: "HEAD", files: [file] });
  assert.ok(answer.ok && answer.value.status !== "unknown", JSON.stringify(answer));
  return { status: answer.value.status, entry: answer.value.value.files[0]! };
}

const linesOf = ({ places }: ImportedFile, file: string) => (places ?? []).filter((place) => place.file === file).map(({ line }) => line);

test("an interface is no user of the class that implements it", async () => {
  assert.deepEqual((await importersOf(`${J}/JdbcStore.java`)).entry.users, []);
  assert.deepEqual((await importersOf(`${J}/Store.java`)).entry.users, [`${J}/JdbcStore.java`]);
});

test("a template that renders a component makes a user at the template's line, and one that comments it out makes none", async () => {
  const { entry } = await importersOf("src/app/card.ts");

  assert.deepEqual(entry.users, ["src/app/cards.ts", "src/app/shown.ts"]);
  assert.deepEqual(linesOf(entry, "src/app/shown.html"), [2]);
});
