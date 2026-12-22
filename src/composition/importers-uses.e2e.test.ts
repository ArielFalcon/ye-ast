import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { composeQueries } from "./compose.ts";
import type { ImportedFile } from "../core/domain/impact/importers-fact.ts";

const J = "src/main/java/shop";
const WORD = `${J}/Word.java`;
/** Every form in which a file of the package writes the type `Word` without an import, each the only one of its file. */
const FORMS: Record<string, string> = {
  AnnotationLiteral: "@Marked(by = Word.class)\nclass AnnotationLiteral {}",
  ArgumentLiteral: "class ArgumentLiteral {\n  Object run() { return String.valueOf(Word.class); }\n}",
  Bound: "class Bound<T extends Word> {}",
  Argument: "class Argument {\n  java.util.List<Word> all;\n}",
  Array: "class Array {\n  Word[] all;\n}",
  Permits: "sealed class Permits permits Word {}",
  Component: "record Component(Word word) {}",
};
const component = (selector: string, name: string, template: string, imports = "") =>
  `import { Component } from "@angular/core";\n${imports}\n@Component({ selector: "${selector}", ${template}${imports === "" ? "" : ", imports: [Card]"} })\nexport class ${name} {}\n`;

const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture", dependencies: { "@angular/core": "21.0.0" } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "bundler" } }),
  [`${J}/Store.java`]: "package shop;\n\npublic interface Store {\n  int count();\n}\n",
  [`${J}/JdbcStore.java`]: "package shop;\n\npublic class JdbcStore implements Store {\n  public int count() {\n    return 1;\n  }\n}\n",
  [WORD]: "package shop;\n\npublic final class Word extends Permits {}\n",
  [`${J}/Marked.java`]: "package shop;\n\npublic @interface Marked {\n  Class<?> by() default Object.class;\n}\n",
  [`${J}/Fault.java`]: "package shop;\n\npublic class Fault extends Exception {}\n",
  [`${J}/Raises.java`]: "package shop;\n\nclass Raises {\n  void run(@Marked String text) throws Fault {}\n}\n",
  [`${J}/package-info.java`]: "@Marked\npackage shop;\n",
  [`${J}/Documented.java`]: "package shop;\n\n/** Unlike {@link Word}. */\nclass Documented {}\n",
  [`${J}/Outside.java`]: "package shop;\n\nclass Outside extends org.lib.Base {\n  Object run() { return String.valueOf(Word.class); }\n}\n",
  "src/main/java/other/Word.java": "package other;\n\npublic class Word {}\n",
  "src/main/java/other/Own.java": "package other;\n\nclass Own {\n  Object run() { return String.valueOf(Word.class); }\n}\n",
  ...Object.fromEntries(Object.entries(FORMS).map(([name, text]) => [`${J}/${name}.java`, `package shop;\n\n${text}\n`])),
  "src/app/card.ts": component("app-card", "Card", 'template: "<p></p>"'),
  "src/app/shown.ts": component("app-shown", "Shown", 'templateUrl: "./shown.html"', 'import { Card } from "./cards";\n'),
  "src/app/shown.html": "<h1></h1>\n<app-card></app-card>\n",
  "src/app/hidden.ts": component("app-hidden", "Hidden", 'templateUrl: "./hidden.html"'),
  "src/app/hidden.html": "<h1></h1>\n<!-- <app-card></app-card> -->\n",
  "src/app/cards.ts": 'export * from "./card";\n',
  "src/lazy/page.ts": "export class Page {}\nexport interface PageData { id: number }\nexport default Page;\n",
  "src/lazy/other.ts": "export const other = 1;\n",
  "src/lazy/inner.ts": 'export * from "./page";\nexport { other } from "./other";\n',
  "src/lazy/index.ts": 'export { Page as Renamed, type PageData } from "./inner";\nexport { default } from "./page";\nexport * from "./inner";\n',
  "src/use/then.ts": 'export const load = () => import("../lazy").then((m) => m.Page);\n',
  "src/use/renamed.ts": 'export const load = () => import("../lazy").then(({ Renamed }) => Renamed);\n',
  "src/use/awaited.ts": 'export async function load() {\n  const { default: page } = await import("../lazy");\n  return page;\n}\n',
  "src/use/variable.ts": 'export async function load() {\n  const lazy = await import("../lazy");\n  return new lazy.Page();\n}\n',
  "src/use/type.ts": 'export type Data = import("../lazy").PageData;\n',
  "src/use/another.ts": 'export const load = () => import("../lazy").then((m) => m.other);\n',
  "src/use/whole.ts": 'export const load = () => import("../lazy");\n',
  "src/use/namespace.ts": 'import * as lazy from "../lazy";\nexport const made = new lazy.Page();\n',
  "src/use/static.ts": 'import { Renamed } from "../lazy";\nexport const made = new Renamed();\n',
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

test("a Java file that writes a type of its package without an import is a user of the file that declares it, whatever the form", async () => {
  const { status, entry } = await importersOf(WORD);

  assert.equal(status, "complete");
  assert.deepEqual(entry.users, Object.keys(FORMS).map((name) => `${J}/${name}.java`).sort());
  assert.deepEqual(linesOf(entry, `${J}/AnnotationLiteral.java`), [3]);
});

test("an annotation of a parameter or a package and a thrown type are uses of the files that declare them", async () => {
  assert.deepEqual((await importersOf(`${J}/Marked.java`)).entry.users, [`${J}/AnnotationLiteral.java`, `${J}/Raises.java`, `${J}/package-info.java`]);
  assert.deepEqual((await importersOf(`${J}/Fault.java`)).entry.users, [`${J}/Raises.java`]);
});

test("a type name a supertype outside the sources may also bind makes a namer of the package's own type", async () => {
  assert.deepEqual((await importersOf(WORD)).entry.unresolvedNamers, [`${J}/Outside.java`]);
});

test("an import that takes a declaration by name through re-exports uses the file that declares it, static or not; one that takes another name does not, and one that hands the module on is a namer", async () => {
  const { entry } = await importersOf("src/lazy/page.ts");

  assert.deepEqual(entry.dynamicImporters, ["src/use/awaited.ts", "src/use/renamed.ts", "src/use/then.ts", "src/use/variable.ts"]);
  assert.deepEqual(entry.typeImporters, ["src/use/type.ts"]);
  assert.deepEqual(entry.users.filter((file) => file.startsWith("src/use/")), ["src/use/awaited.ts", "src/use/namespace.ts", "src/use/renamed.ts", "src/use/static.ts", "src/use/then.ts", "src/use/type.ts", "src/use/variable.ts"]);
  assert.deepEqual(entry.unresolvedNamers, ["src/use/whole.ts"]);

  const behindTwo = (await importersOf("src/lazy/other.ts")).entry;
  assert.deepEqual([behindTwo.dynamicImporters, behindTwo.unresolvedNamers], [["src/use/another.ts"], ["src/use/whole.ts"]]);
});
