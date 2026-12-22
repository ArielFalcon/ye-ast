import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { composeQueries } from "./compose.ts";
import type { TraceValue } from "../core/domain/trace/trace-fact.ts";
import type { PartialFact } from "../core/domain/shared/fact.ts";

const component = (name: string, template: string, body: string, base = ""): string =>
  `import { Component, Input, signal } from '@angular/core';\nimport { FormGroup } from '@angular/forms';\nimport { Base, makeHook } from './base';\n\n@Component({ selector: 'app-${name.toLowerCase()}', ${template} })\nexport class ${name}${base} {\n${body}\n}\n`;

const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture", dependencies: { "@angular/core": "20.0.0", "@angular/forms": "20.0.0", "@angular/router": "20.0.0", "@angular/platform-browser": "20.0.0" } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, target: "es2022", module: "es2022", moduleResolution: "bundler", experimentalDecorators: true }, include: ["src"] }),
  "src/main.ts": "import { bootstrapApplication } from '@angular/platform-browser';\nimport { provideRouter } from '@angular/router';\nimport { routes } from './routes';\nimport { Panel } from './panel';\n\nbootstrapApplication(Panel, { providers: [provideRouter(routes)] });\n",
  "src/routes.ts": "import { Routes } from '@angular/router';\nimport { Panel } from './panel';\nimport { Locals } from './locals';\nimport { Fields } from './fields';\nimport { Host } from './host';\nimport { Live } from './live';\n\nexport const routes: Routes = [\n  { path: 'panel', component: Panel },\n  { path: 'live', component: Live },\n  { path: 'locals', component: Locals },\n  { path: 'fields', component: Fields },\n  { path: 'host', component: Host },\n];\n",
  "src/base.ts": "export function remove(): void {\n  console.log('remove');\n}\n\nexport function makeHook(): () => void {\n  return remove;\n}\n\nexport class Base {\n  inherited(): void {\n    remove();\n  }\n}\n",
  "src/panel.ts": component("Panel", "templateUrl: './panel.html'", "  protected form = new FormGroup();\n  loading = signal(false);", " extends Base"),
  "src/panel.html": "<p>{{ form.get('name')?.hasError('required') }}</p>\n<p>{{ loading() }}</p>\n<button (click)=\"inherited()\">Remove</button>\n",
  "src/locals.ts": component("Locals", "templateUrl: './locals.html'", "  form = new FormGroup();\n  row = new FormGroup();"),
  "src/locals.html": [
    '<i *ngFor="let row of form.rows()">{{ row.get(\'a\') }}</i>',
    "@for (item of form.rows(); track $index) { {{ item.get('b') }}{{ $index.toFixed() }} }",
    "@if (form.get('c'); as control) { {{ control.hasError('d') }} }",
    "@let last = form; {{ last.get('e') }}",
    '<input #box (click)="box.focus(); $event.stopPropagation()" />',
    "<p>{{ form.rows().some((row) => row.has('f')) }}</p>",
    "<p>{{ (form | async).get('g') }}</p>",
    "<p>{{ this.row.get('h') }}</p>",
    "",
  ].join("\n"),
  "src/fields.ts": component("Fields", "templateUrl: './fields.html'", "  hook = makeHook();\n  arrow = (): void => {\n    makeHook();\n  };"),
  "src/fields.html": '<button (click)="hook()">Hook</button>\n<button (click)="arrow()">Arrow</button>\n',
  "src/host.ts": component("Host", "template: '{{ kept.load() }}{{ kept.count() }}'", "  @Input() kept!: Kept;").replace("\n@Component", "import { type Kept } from '@angular/forms';\n\n@Component"),
  "src/live.ts": component("Live", "templateUrl: './live.html'", "  total = computed(() => remove());\n  list = resource(() => remove());\n  clear = (): void => { remove(); };").replace("signal }", "computed, resource }").replace("makeHook }", "remove }"),
  "src/live.html": '<p>{{ total() }}</p>\n<p>{{ list.value() }}</p>\n<button (click)="clear()">Clear</button>\n',
  "src/outer.ts": component("Outer", `template: '<app-host [kept]="{ load: load, count: 1 }" />'`, "  load = (): string => '';"),
};

const MODULES: Record<string, string> = {
  "@angular/core/package.json": JSON.stringify({ name: "@angular/core", version: "20.0.0", types: "index.d.ts" }),
  "@angular/core/index.d.ts": "export declare function Component(options: unknown): ClassDecorator;\nexport declare function Input(): PropertyDecorator;\nexport declare const SIGNAL: unique symbol;\nexport interface ResourceRef<T> {\n  readonly [SIGNAL]: T;\n  value(): T;\n}\nexport declare function resource<T>(read: () => T): ResourceRef<T>;\nexport declare function computed<T>(read: () => T): WritableSignal<T>;\nexport interface WritableSignal<T> {\n  (): T;\n  readonly [SIGNAL]: T;\n  set(value: T): void;\n}\nexport declare function signal<T>(value: T): WritableSignal<T>;\n",
  "@angular/forms/package.json": JSON.stringify({ name: "@angular/forms", version: "20.0.0", types: "index.d.ts" }),
  "@angular/forms/index.d.ts": "export declare class AbstractControl {\n  hasError(code: string): boolean;\n  get<P extends string>(path: P): AbstractControl | null;\n  has(name: string): boolean;\n}\nexport declare class FormGroup extends AbstractControl {\n  rows(): FormGroup[];\n}\nexport declare class Kept {\n  load(): string;\n  count(): number;\n}\n",
};

let root: string;
let repo: string;
let scratchRoot: string;
let modules: string;

async function writeAll(at: string, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(at, path)), { recursive: true });
    await writeFile(join(at, path), text);
  }
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), "ye-ast-template-calls-"));
  repo = join(root, "repo");
  scratchRoot = join(root, "scratch");
  modules = join(root, "install", "node_modules");
  await mkdir(repo);
  await mkdir(scratchRoot);
  await writeAll(repo, FILES);
  await writeAll(modules, MODULES);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };
  for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-qm", "fixture"]]) execFileSync("git", args, { cwd: repo, env });
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** What the page of a route runs and leaves open at its template. */
async function pageOf(route: string, typed = true): Promise<{ steps: string[]; external: string[]; cuts: string[] }> {
  const { trace } = composeQueries({ scratchRoot, buildOutputs: (at) => (typed && at === repo ? [{ kind: "node-modules", at: "", path: modules }] : undefined) });
  const answer = await trace.walk({ repo, repoId: "template-calls", revision: "HEAD", targets: [{ kind: "ui-route", name: route }] });
  assert.ok(answer.ok && answer.value.status !== "unknown", JSON.stringify(answer));
  const { value, cuts = [] } = answer.value as PartialFact<TraceValue>;
  return {
    steps: value.steps.slice(1).map(({ symbol, via, deferred }) => `${via} ${symbol}${deferred ? " later" : ""}`),
    external: (value.steps[0]!.external ?? []).map((call) => `${call.kind === "import" ? call.module : call.kind} ${call.names.join(", ")}`),
    cuts: cuts.filter(({ reason }) => reason === "page-unplanned" || reason === "function-value").map(({ at, subReason }) => `${at[0]!.replace(/^.*:/, "")}${subReason === undefined ? "" : ` (${subReason})`}`),
  };
}

test("a template call is typed as the class would write it: what a member of the component, inherited or not, runs is stated", async () => {
  assert.deepEqual(await pageOf("/panel"), {
    steps: ["member form", "member loading", "template inherited", "call remove"],
    external: ["@angular/core Component, loading", "@angular/forms form.get, form.get('name')?.hasError"],
    cuts: [],
  });
});

test("a call that needs a name only the template holds is a cut that says so, whatever member of the class shares the name", async () => {
  assert.deepEqual(await pageOf("/locals"), {
    steps: ["member form", "member row"],
    external: ["@angular/core Component", "@angular/forms form.get, form.rows, this.row.get", "global form.rows().some"],
    cuts: [
      "1 row.get (template-local)", "2 $index.toFixed (template-local)", "2 item.get (template-local)", "3 control.hasError (template-local)", "4 last.get (template-local)",
      "5 $event.stopPropagation (template-local)", "5 box.focus (template-local)", "6 row.has (template-local)", "7 (form | async).get",
    ],
  });
});

test("a call of a field that holds what a function of the repository returned is a step at the field with a cut, and one of a field that is the function runs it", async () => {
  assert.deepEqual(await pageOf("/fields"), { steps: ["member hook", "template hook", "member arrow"], external: ["@angular/core Component"], cuts: ["7 hook"] });
});

test("a function a member holds runs with the template's call of the member, and one a library was handed runs later when only a member of its value is called", async () => {
  assert.deepEqual(await pageOf("/live"), {
    steps: ["member total", "call remove", "member clear", "call remove", "member list", "call remove later"],
    external: ["@angular/core Component, list.value"],
    cuts: [],
  });
});

test("a member an object of a template supplies is not the library's where a value of its type is called", async () => {
  assert.deepEqual(await pageOf("/host"), { steps: ["member kept"], external: ["@angular/core Component", "@angular/forms kept.count"], cuts: ["6 kept.load"] });
});

test("without a declared install a template call no relation proves is a cut", async () => {
  assert.deepEqual((await pageOf("/panel", false)).cuts, ["1 form.get", "1 form.get('name')?.hasError", "2 loading", "3 inherited"]);
});
