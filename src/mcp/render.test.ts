import { test } from "node:test";
import assert from "node:assert/strict";
import { LISTED_ITEMS } from "./render-budget.ts";
import { BASE_UNDECIDED, renderContractConsequences as renderContractConsequencesText, renderEntrypointMap, renderImpact, renderTrace as renderTraceText, renderWorkspaceImpact, ROOT_PATH_TEXT } from "./render.ts";
import { readInFull, withFullPlaces } from "./presentation/migration.testing.ts";
import type { Fact } from "../core/domain/shared/fact.ts";
import type { EntrypointMap } from "../core/domain/map/entrypoint-map.ts";
import type { ImpactValue } from "../core/domain/impact/impact-fact.ts";
import type { WorkspaceImpactValue } from "../core/ports/workspace-impact-queries.port.ts";
import type { TraceValue } from "../core/domain/trace/trace-fact.ts";
import type { ConsequencesValue } from "../core/domain/contracts/consequence-fact.ts";

const renderTrace = readInFull(renderTraceText);
const renderContractConsequences = readInFull(renderContractConsequencesText);

const base = { schema: "0.12.0", snapshot: { repo: "shop", kind: "sha", sha: "a".repeat(40) }, producer: { name: "ye-ast", version: "1" }, inputs: { trust: "untrusted", scope: "s", declaredScope: { languages: [], frameworks: [], include: [], exclude: [] }, content: "c", config: "k", declaredConfig: {}, engines: {} }, evidence: [] };
const cut = { kind: "depth", at: ["anchor", "place"], limit: 2 };
const impact = { seeds: [], symbols: [], cost: { expansionsUsed: 0 }, entrypoints: [{ kind: "job", name: "job", handler: { path: "src/h.ts", symbol: "run", line: 7 }, depth: 1, confidence: 1, seeds: [] }], modules: { origins: [], modules: [{ file: "src/m.ts", snapshot: "base", depth: 0, origins: [] }], cost: { expansionsUsed: 0 } } };

test("finding positions distinguish repeated object references in grouped text", () => {
  const finding = { ...base, status: "complete", value: { kind: "ui-route", name: "a very long route name", path: "/route", component: "unknown", guards: [] } };
  const fact = { ...base, status: "complete", value: { entrypoints: { ...base, status: "partial", cuts: [cut], value: [finding, finding] } } } as unknown as Fact<EntrypointMap>;
  for (const mode of ["summary", "details"] as const) {
    const text = renderEntrypointMap(fact, mode);
    assert.match(text, /^ {2}0\. ui-route a very long route name -> component unknown$/m); assert.match(text, /^ {2}1\. ui-route a very long route name -> component unknown$/m);
  }
});

test("a workspace link prints the linkId a selection takes", () => {
  const link = { id: "actual-id", from: { repo: "other", file: "f", line: 1, symbol: "s" }, to: { repo: "shop", kind: "job", name: "job", handler: impact.entrypoints[0]!.handler }, transport: "nats", basis: "exact", confidence: 1 };
  const workspace = { ...base, status: "complete", value: { workspace: { repos: ["shop"], gateways: [], unmatchedGateways: [], unserved: [], source: "request" }, repositorySnapshots: [], trigger: { repo: "shop" }, sections: {}, links: [{ link, direction: "upstream", reach: [] }] } } as unknown as Fact<WorkspaceImpactValue>;
  assert.match(renderWorkspaceImpact(workspace), /linkId "actual-id"/);
});

test("each cut list of a workspace answer numbers its own cuts under the owner its title names, and a read adds none", () => {
  const cutsOf = (owner: string, count: number) => Array.from({ length: count }, (_, index) => ({ kind: "depth", at: [`${owner}-${index}`], limit: 2, reason: "depth" }));
  const read = { kind: "trigger", fact: { ...base, status: "partial" } };
  const section = { ...base, status: "partial", cuts: cutsOf("section", 12), value: { reads: [read, read], callSites: [], unmatched: [], external: [], unresolved: [] } };
  const fact = { ...base, status: "partial", cuts: cutsOf("fact", 3), value: { workspace: { repos: ['a"b'], gateways: [], unmatchedGateways: [], unserved: [], source: "request" }, repositorySnapshots: [], trigger: { repo: 'a"b' }, sections: { ['a"b']: section }, links: [] } } as unknown as Fact<WorkspaceImpactValue>;
  const lists = renderWorkspaceImpact(fact, "details", { tool: "impact" }).split(/^(?=\S.*:$)/m);
  const rowsUnder = (title: string) => [...lists.filter((list) => list.startsWith(`${title}:\n`)).join("").matchAll(/^ {2}(\d+)\. depth \(limit 2\)\n {4}(\S+)$/gm)].map(([, index, place]) => [Number(index), place]);
  assert.deepEqual(rowsUnder('cuts for repository a"b'), section.cuts.map(({ at }, index) => [index, at[0]]));
  assert.deepEqual(rowsUnder("cuts"), fact.status === "partial" ? fact.cuts.map(({ at }, index) => [index, at[0]]) : []);
});

test("unknown findings share a file and reason without losing indices and ranges", () => {
  const findings = Array.from({ length: 20 }, (_, i) => ({ status: "unknown" as const, reason: "unresolved", evidence: [{ path: "src/really-long-repeated-path.ts", line: i + 1, endLine: i + 2 }] }));
  const fact = { ...base, status: "complete", value: { entrypoints: { ...base, status: "complete", value: findings } } } as unknown as Fact<EntrypointMap>;
  for (const mode of ["summary", "details"] as const) {
    const text = renderEntrypointMap(fact, mode);
    assert.equal(text.split("src/really-long-repeated-path.ts").length - 1, 1);
    for (let i = 0; i < 20; i++) assert.match(text, new RegExp(`^ {4}${i}\\. ${i + 1}-${i + 2} unknown \\(unresolved\\)$`, "m"));
  }
});

test("a name no local repository serves says so on its own row, and is a row apart only when no record of a section is exactly it", async () => {
  const { renderWorkspace } = await import("./render.ts");
  const names = Array.from({ length: 8 }, (_, i) => ({ kind: "http-host", name: `service-${i}.example`, evidence: [{ path: "src/long-service-file.ts", line: i + 1 }] }));
  const unserved = names.map(name => ({ ...name, evidence: name.evidence.map(evidence => ({ ...evidence, repo: "a" })) }));
  const snapshot = { ...base.snapshot, repo: "a" };
  const value = { workspace: { repos: ["a"], gateways: [], source: "request" }, repositorySnapshots: [{ repo: "a", snapshot }], candidates: [], links: [], internalLinks: [], unlinked: [], sections: { a: { ...base, snapshot, status: "complete", value: { names, unresolved: [] } } }, unserved };
  const render = (v: typeof value) => renderWorkspace({ ...base, status: "complete", value: v } as never, "details");
  assert.match(render(value), /^outward names in a \(each unserved\):$/m);
  assert.doesNotMatch(render(value), /no local repository serves/);
  assert.match(render({ ...value, unserved: unserved.slice(1) }), /0\. http-host service-0\.example \(1 place\)\n {2}1\. http-host service-1\.example \(unserved, 1 place\)/);
  assert.match(render({ ...value, unserved: [{ ...unserved[0]!, evidence: [{ ...unserved[0]!.evidence[0]!, line: 100 }] }, ...unserved.slice(1)] }), /no local repository serves:\n {2}http-host service-0\.example \(1 place\)$/m);
});

test("decision evidence and free text sharing keeps each option and policy association", async () => {
  const { renderDecisions } = await import("./render.ts");
  const evidence = [{ repo: "shop", path: "src/a-long-repeated-supporting-evidence-location.ts", line: 7 }];
  const decisions = [
    { id: "gateway:one", kind: "gateway", subject: "one", evidence, options: [{ value: "first", basis: "exact-name", evidence: [], recommended: true }], allowsFreeText: true, required: true },
    { id: "repository:two", kind: "repository", subject: "two", evidence, options: [{ value: "second", evidence: [], recommended: false }], allowsFreeText: false, required: false },
    { id: "repository:three", kind: "repository", subject: "three", evidence, options: [], allowsFreeText: true, required: false },
  ];
  const text = renderDecisions({ ...base, status: "complete", value: { repositories: [], source: "request", decisions } } as never, "details");
  assert.equal(text.split(evidence[0]!.path).length - 1, 1);
  assert.match(text, /one[\s\S]*first \(exact-name, recommended\)[\s\S]*two[\s\S]*second[\s\S]*three/);
  assert.match(text, /one[\s\S]*free text/);
  assert.match(text, /three[\s\S]*free text/);
});

test("a decisions answer prints the names whose base is undecided beside its decisions and raises none for them (ADR-0107)", async () => {
  const { renderDecisions } = await import("./render.ts");
  const undecidedBase = [{ kind: "path-prefix", name: "auth", evidence: [{ repo: "shop", path: "src/app/auth.api.ts", line: 3 }, { repo: "shop", path: "src/app/auth.api.ts", line: 4 }] }];
  const value = { repositories: [], source: "request", decisions: [], undecidedBase };

  const summary = renderDecisions({ ...base, status: "complete", value } as never, "summary");
  assert.doesNotMatch(summary, /^decisions/m);
  assert.match(summary, /names whose base is undecided:/);
  assert.match(summary, /path-prefix auth \(2 places\)/);
  assert.match(renderDecisions({ ...base, status: "complete", value } as never, "details"), /path-prefix auth \(2 places\)/);
  assert.doesNotMatch(renderDecisions({ ...base, status: "complete", value: { ...value, undecidedBase: undefined } } as never, "summary"), /undecided/);
});

test("an option resting on exactly the places its decision prints says so once, and one resting on other places lists them", async () => {
  const { renderDecisions } = await import("./render.ts");
  const place = (line: number) => ({ repo: "shop", path: "src/a-long-repeated-supporting-evidence-location.ts", line });
  const evidence = [place(7), place(9)];
  const decisions = [{ id: "membership:name:orders", kind: "membership", subject: "orders", evidence, options: [{ value: "orders", basis: "link", evidence, recommended: false }, { value: "orders-core", basis: "artifact", evidence: [place(11)], recommended: false }], allowsFreeText: false, required: false }];
  const text = renderDecisions({ ...base, status: "complete", value: { repositories: [], source: "request", decisions } } as never, "details");
  assert.equal(text.split("evidence-location.ts:7").length - 1, 1);
  assert.match(text, /orders \(link\)/);
  assert.match(text, /orders-core \(artifact\)\n +evidence: src\/a-long-repeated-supporting-evidence-location\.ts:11/);
});

test("repeated free-text policy applies only to decisions that allow it", async () => {
  const { renderDecisions } = await import("./render.ts");
  const decisions = Array.from({ length: 8 }, (_, i) => ({ id: `gateway:${i}`, kind: "gateway", subject: `subject-${i}`, evidence: [], options: [], allowsFreeText: i !== 3, required: i === 0 }));
  const text = renderDecisions({ ...base, status: "complete", value: { repositories: [], source: "request", decisions } } as never, "details");
  assert.equal((text.match(/free text allowed/g) ?? []).length, 7);
  assert.match(text, /subject-0 \(required, free text allowed\)/);
  assert.doesNotMatch(text, /subject-3[^\n]*free text allowed/);
});

test("workspace exact matching preserves multiple owners in the shared listing", async () => {
  const { renderWorkspace } = await import("./render.ts");
  const snapshot = (repo: string) => ({ ...base.snapshot, repo });
  const name = (repo: string) => ({ name: `service-${repo}`, kind: "http-host" as const, evidence: [{ path: "src/shared.ts", line: 1 }] });
  const value = { workspace: { repos: ["a", "b"], gateways: [], source: "request" }, repositorySnapshots: ["a", "b"].map(repo => ({ repo, snapshot: snapshot(repo) })), sections: Object.fromEntries(["a", "b"].map(repo => [repo, { ...base, snapshot: snapshot(repo), status: "complete", value: { names: [name(repo)], unresolved: [] } }])), candidates: [], links: [], internalLinks: [], unlinked: [], unserved: ["a", "b"].map(repo => ({ ...name(repo), evidence: [{ ...name(repo).evidence[0]!, repo }] })) };
  const text = renderWorkspace({ ...base, status: "complete", value } as never, "details");
  assert.match(text, /outward names in a:\n {2}0\. http-host service-a \(unserved, 1 place\)\noutward names in b:\n {2}0\. http-host service-b \(unserved, 1 place\)/);
});

test("workspace does not infer the owner of evidence-free names", async () => {
  const { renderWorkspace } = await import("./render.ts");
  const snapshot = (repo: string) => ({ ...base.snapshot, repo });
  const name = { name: "same-service-with-an-extremely-long-name-to-demonstrate-unqualified-ownership.example", kind: "http-host" as const, evidence: [] };
  const value = { workspace: { repos: ["a", "b"], gateways: [], source: "request" }, repositorySnapshots: ["a", "b"].map(repo => ({ repo, snapshot: snapshot(repo) })), sections: Object.fromEntries(["a", "b"].map(repo => [repo, { ...base, snapshot: snapshot(repo), status: "complete", value: { names: [name], unresolved: [] } }])), candidates: [], links: [], internalLinks: [], unlinked: [], unserved: [name, name] };
  const text = renderWorkspace({ ...base, status: "complete", value } as never, "details");
  assert.doesNotMatch(text, /outward [ab]\[/);
});

test("entrypoint guidance does not advertise selection when recovery is unavailable", () => {
  const fact = { ...base, status: "complete", value: { entrypoints: { ...base, status: "complete", value: [] } } } as unknown as Fact<EntrypointMap>;
  const text = renderEntrypointMap(fact, "full", { tool: "entrypoints", recovery: { version: 1, status: "unavailable", reason: "deadline" } });
  assert.match(text, /deadline/);
  assert.doesNotMatch(text, /Selection lookup:/);
  assert.match(text, /findingIndex/);
});

test("importer summary lists every related file for every target", async () => {
  const { renderImporters } = await import("./render.ts");
  const paths = Array.from({length: 30}, (_, i) => `src/long/dependency/path/${i}.ts`);
  const fact = { ...base, status: "complete", value: { files: ["a.ts", "b.ts"].map(file => ({file, importers: paths, users: [], unresolvedNamers: []})) } };
  const text = withFullPlaces(renderImporters(fact as never));
  assert.equal(text.includes("File paths omitted;"), false);
  assert.ok(text.includes("a.ts") && text.includes("b.ts"));
  for (const path of paths) assert.equal(text.split(path).length - 1, 2);
});

test("a dependence placed in a component's template names the template beside its lines", () => {
  const symbol = { file: "src/report.page.ts", symbol: "ReportPage", kind: "class", line: 3, endLine: 9, depth: 1, confidence: 1, fanIn: 0, via: { file: "src/archive.api.ts", symbol: "archive", resource: "src/report.page.html", lines: [2], basis: "call" } };
  const fact = { ...base, status: "complete", cuts: [], value: { ...impact, symbols: [symbol] } } as unknown as Fact<ImpactValue>;
  assert.ok(renderImpact(fact, "details").includes("via src/archive.api.ts:archive at src/report.page.html 2"), renderImpact(fact, "details"));
});

test("a use that gives the member its value names the lines that write it after the ones that name it, and a reader names none", () => {
  const user = (symbol: string, line: number, writes?: readonly number[]) => ({ file: "src/pet.service.ts", symbol, kind: "method", line, endLine: line + 9, depth: 1, confidence: 1, fanIn: 0, via: { file: "src/pet.ts", symbol: "name", lines: [line + 1, line + 2], ...(writes === undefined ? {} : { writes }), basis: "reference" } });
  const fact = { ...base, status: "complete", cuts: [], value: { ...impact, symbols: [user("rename", 10, [12]), user("label", 30)] } } as unknown as Fact<ImpactValue>;
  const text = renderImpact(fact, "details");
  assert.match(text, /rename[^\n]*via src\/pet\.ts:name at 11, 12 \(reference, writes 12\)/, text);
  assert.match(text, /label[^\n]*via src\/pet\.ts:name at 31, 32 \(reference\)/, text);
});

function traceFact(cuts: readonly unknown[] = []): Fact<TraceValue> {
  const value: TraceValue = {
    roots: [{ target: "src/order.ts:1-30", steps: [0] }],
    steps: [
      { id: 0, depth: 0, file: "src/order.ts", symbol: "Order", kind: "class", line: 1, endLine: 30 },
      { id: 1, parent: 0, depth: 1, file: "src/order.ts", symbol: "total", kind: "method", line: 12, endLine: 20, at: { line: 5 }, via: "own-member", leaves: [{ symbol: "round", file: "src/math.ts", start: 1, end: 3 }, { symbol: "log", file: "src/log.ts", start: 2, end: 4, deferred: true }], external: [{ kind: "import", module: "lodash", names: ["sum", "map"] }, { kind: "unnamed", names: ["lines.at", "lines.flat"] }] },
      { id: 2, parent: 1, depth: 2, file: "src/tax.ts", symbol: "tax", kind: "function", line: 4, endLine: 9, at: { line: 14 }, deferred: true, alternatives: [{ symbol: "tax", file: "src/flat-tax.ts", start: 3, end: 6 }] },
      { id: 3, parent: 0, depth: 1, file: "src/order.ts", symbol: "total", kind: "method", line: 12, endLine: 20, at: { line: 7 }, seen: 1 },
    ],
    readingPlan: { ranges: [{ file: "src/order.ts", start: 1, end: 30, steps: [0, 1, 3] }, { file: "src/tax.ts", start: 4, end: 9, steps: [2] }, { file: "src/order.ts", start: 40, end: 40, steps: [1] }], lines: 37 },
    cost: { expanded: 3 },
  };
  const reasoned = cuts.map((cut) => ({ reason: "callee-unknown", reach: { kind: "anything" }, ...(cut as object) }));
  return { ...base, status: cuts.length === 0 ? "complete" : "partial", cuts: reasoned, value } as unknown as Fact<TraceValue>;
}

test("a trace opens with the step its target selected, and leaves the target and the reading plan to answer.json", () => {
  const fact = traceFact();
  const text = renderTrace(fact);
  assert.ok(text.includes("  src/order.ts:1-30 #0 Order (class)"), text);
  assert.doesNotMatch(text, /reading plan|roots|matches/);
});

test("a trace in details keeps every place of a cut, without an omission line", () => {
  const fact = traceFact([{ kind: "unresolved-link", at: ["src/order.ts:15 this.handler.handle", "src/a.ts:handle"] }]);
  const text = renderTrace(fact, "details");
  assert.ok(text.includes("cuts:\n  unresolved-link callee-unknown\n    src/order.ts:15 this.handler.handle\n    src/a.ts:handle"), text);
  assert.equal(text.includes("places omitted"), false);
});

test("a trace tree states the call line, a foreign span, the seen and deferred notes, leaves, external calls whether or not a declaration names them, and dispatch alternatives", () => {
  const text = renderTrace(traceFact(), "details");
  assert.match(text, /^ +external unnamed: lines\.at, lines\.flat$/m);
  assert.ok(text.includes("    src/order.ts:12-20 #1 total (at 5, own-member)"), text);
  assert.ok(text.includes("      src/math.ts:1-3 leaf round\n      src/log.ts:2-4 leaf log (deferred)\n      external lodash: sum, map"), text);
  assert.ok(text.includes("      src/tax.ts:4-9 #2 tax (at 14, deferred)\n        src/flat-tax.ts:3-6 dispatch tax"), text);
  assert.ok(text.includes("    src/order.ts:12-20 #3 total (at 7, seen #1)"), text);
});

function effectsFact(): Fact<TraceValue> {
  const fact = traceFact();
  const steps = fact.status === "unknown" ? [] : fact.value.steps.map((step) =>
    step.id === 1 ? { ...step, effects: [{ kind: "http" as const, line: 15, target: { method: "POST" as const, path: "/orders/checkout", base: "https://api" } }] }
      : step.id === 2 ? { ...step, effects: [{ kind: "message" as const, line: 7, target: { protocol: "nats" as const, destination: "orders.created", role: "publish" as const } }] }
        : step);
  return { ...fact, value: { ...(fact as { value: TraceValue }).value, steps } } as Fact<TraceValue>;
}

test("a trace lists every effect at its place with the step it belongs to", () => {
  const text = renderTrace(effectsFact());
  assert.ok(text.includes("effects:\n  src/order.ts\n    15 http POST /orders/checkout base https://api (step #1)\n  src/tax.ts\n    7 message nats orders.created (step #2)"), text);
});

test("a trace summary marks an effect whose route is stated after an undecided base, so a relative path is never read as a proven destination", () => {
  const fact = traceFact();
  const steps = fact.status === "unknown" ? [] : fact.value.steps.map((step) => (step.id === 1 ? { ...step, effects: [{ kind: "http" as const, line: 15, target: { method: "POST" as const, path: "/orders/checkout" }, authority: "undecided" as const }] } : step));
  const text = renderTrace({ ...fact, value: { ...(fact as { value: TraceValue }).value, steps } } as Fact<TraceValue>);
  assert.ok(text.includes("15 http POST /orders/checkout base-url undecided (step #1)"), text);
});

test("a trace with no effect states that no effects were recorded", () => {
  assert.ok(renderTrace(traceFact()).includes("no recorded effects"));
  assert.ok(renderTrace(effectsFact()).includes("effects:"));
});

function requestsFact(placed: boolean): Fact<TraceValue> {
  const fact = effectsFact();
  const site = (line: number, stated: object, deferred?: true) => ({ path: "src/api.service.ts", line, symbol: "get", transport: "http" as const, reason: "unresolved" as const, evidence: [], stated, ...(deferred === undefined ? {} : { deferred }) });
  const steps = (fact as { value: TraceValue }).value.steps.map((step) =>
    step.id === 3 ? { ...step, unresolvedEffects: [site(20, { method: "GET", path: "/orders" }), site(30, { method: "POST", expressions: [[{ kind: "runtime" }, { kind: "text", text: "/x" }]] }, true)] }
      : placed ? step : { ...step, effects: undefined });
  return { ...fact, value: { ...(fact as { value: TraceValue }).value, steps } } as Fact<TraceValue>;
}

test("a trace of only unplaced requests states no effects section and each request's place, spelling and destination", () => {
  const text = renderTrace(requestsFact(false));
  assert.equal(text.includes("effects:"), false);
  assert.ok(text.includes('unresolved requests (each unresolved, step #3):\n  src/api.service.ts\n    20 get (http) GET /orders unknown\n    30 get (http) POST; URL expression: runtime + "/x" (destination unresolved) unknown (deferred)'), text);
});

test("a mixed trace lists its effects before its unplaced requests", () => {
  const text = renderTrace(requestsFact(true));
  assert.ok(text.includes("effects:"), text);
  assert.ok(text.includes("unresolved requests ("), text);
  assert.ok(text.indexOf("effects:") < text.indexOf("unresolved requests ("), text);
});

test("the links of a trace are named for placed requests, never executed effects", () => {
  const fact = requestsFact(false);
  const link = { id: "l1", from: { repo: "shop", file: "src/api.service.ts", line: 20, symbol: "get" }, to: { repo: "api", kind: "http-route", name: "POST /orders", handler: { path: "src/OrderController.java", line: 30, symbol: "OrderController.create" } }, transport: "http", basis: "exact", confidence: 1 };
  const value = { ...(fact as { value: TraceValue }).value, repositorySnapshots: [{ repo: "shop", snapshot: base.snapshot }], links: [link], unlinked: [] };
  const text = renderTrace({ ...fact, value } as unknown as Fact<TraceValue>);
  assert.ok(text.includes("links from placed trace requests:"), text);
  assert.ok(text.includes("20 get -> api POST /orders (http, exact)"), text);
  assert.equal(text.includes("executed trace effects"), false);
});

test("an unresolved trace call states its place, spelling and every candidate in details, counted in summary", () => {
  const candidates = ["src/a.ts:handle", "src/b.ts:handle", "src/c.ts:handle"];
  const fact = traceFact([{ kind: "unresolved-link", at: ["src/order.ts:15 this.handler.handle", ...candidates] }]);
  const summary = renderTrace(fact);
  const details = renderTrace(fact, "details");
  for (const place of ["src/order.ts:15 this.handler.handle", ...candidates]) assert.ok(details.includes(`    ${place}`), place);
  assert.ok(summary.includes("  unresolved-link callee-unknown"), summary);
  assert.equal(summary.includes("src/a.ts:handle"), false, "a summary counts the cut and leaves its places to details");
});

test("a trace summary counts every cut by kind and cause, most cuts first, and details states every place", () => {
  const unplanned = ["dirty", "invalid", "errors", "typeId"].flatMap((name, index) => [
    { reason: "page-unplanned", kind: "unresolved-link", at: [`src/pet-edit.html:${index + 3} ${name}`] },
    { reason: "page-unplanned", kind: "unresolved-link", at: [`src/pet-form.html:${index + 9} ${name}`] },
  ]);
  const receivers = [
    { reason: "receiver-unproven", kind: "unresolved-link", at: ["src/a.ts:3 x.replace", "src/s.ts::Store.replace"] },
    { reason: "receiver-unproven", kind: "unresolved-link", at: ["src/b.ts:5 y.format", "src/f.ts::Fmt.format", "src/g.ts::Gmt.format"] },
    { reason: "receiver-unproven", subReason: "capability-absent", kind: "unresolved-link", at: ["src/c.ts:7 z.save", "src/s.ts::Store.save"] },
  ];
  const fact = traceFact([...unplanned, ...receivers, { reason: "function-value", kind: "unresolved-link", at: ["src/d.ts:2 handler"] }, { reason: "function-value", kind: "unresolved-link", at: ["src/d.ts:4 other"] }]);
  const summary = renderTrace(fact).split("\n");
  const start = summary.indexOf("cuts:");
  assert.deepEqual(summary.slice(start + 1, start + 5), [
    "  8 unresolved-link page-unplanned",
    "  2 unresolved-link function-value",
    "  2 unresolved-link receiver-unproven",
    "  unresolved-link receiver-unproven (capability-absent)",
  ]);
  assert.equal(summary.join("\n").includes("page-unplanned: dirty"), false, "a summary counts the places and leaves them to details");
  const details = renderTrace(fact, "details");
  assert.ok(details.includes("    src/pet-edit.html:3 dirty"), details);
  assert.ok(details.includes("    src/s.ts::Store.save"), details);
});

test("a trace summary prints a call cut's cause after its reason and counts each cause on its own line", () => {
  const cut = (at: string, subReason: string, candidate: string) => ({ reason: "receiver-unproven", kind: "unresolved-link", at: [at, candidate], subReason });
  const summary = renderTrace(traceFact([
    cut("src/a.ts:3 x.open", "hierarchy-open", "src/s.ts::Store.open"),
    cut("src/b.ts:5 y.save", "receiver-untyped", "src/s.ts::Store.save"),
    cut("src/c.ts:7 z.load", "receiver-untyped", "src/s.ts::Store.load"),
  ])).split("\n");
  assert.ok(summary.includes("  2 unresolved-link receiver-unproven (receiver-untyped)"), summary.join("\n"));
  assert.ok(summary.includes("  unresolved-link receiver-unproven (hierarchy-open)"), summary.join("\n"));
});

test("an unresolved trace call keeps its whole place when the path and the spelling hold spaces", () => {
  const fact = traceFact([{ kind: "unresolved-link", at: ["src/my dir/a.ts:15 (async (x) => x)().run", "src/b.ts:run"] }]);
  const details = renderTrace(fact, "details");
  assert.ok(details.includes("    src/my dir/a.ts:15 (async (x) => x)().run"), details);
  assert.ok(details.includes("    src/b.ts:run"), details);
});

const HYPOTHESIS = { method: "GET", path: "/owners/{id}", target: "response", property: "name", change: "nullable" };
const handler = { repo: "api", path: "src/OwnerController.java", symbol: "OwnerController.show", line: 30 };
const useAt = (n: number, verdict: object) => ({ status: "complete", value: { repo: "web", link: { id: `l${n}`, basis: "exact", call: { file: "src/client.ts", line: 3, symbol: "load" }, handler }, verdict, operation: { steps: [], end: { kind: "none" } }, path: "name", changed: "name", chain: [] }, evidence: [{ repo: "web", path: `src/use-${n}.ts`, line: n }] });

/** Every hypothesis unknown but one, a change with no derived hypothesis for it, and a derivation cut: nothing here may read as safe. */
function consequences(findings: object[]): Fact<ConsequencesValue> {
  const derivation = { ...base, status: "partial", cuts: [{ kind: "deadline", at: ["src/Gone.java"], reason: "deadline", reach: { kind: "anything" } }], value: { differences: [
    { rule: "operation-added", level: "compatible", target: "operation", operation: "GET /new", delta: "added", places: { head: { repo: "api", path: "openapi.yaml", line: 30 } } },
    { rule: "response-property-became-nullable", level: "breaking", target: "response", operation: "GET /pets", property: "name", delta: "introduced-null", places: { base: { repo: "api", path: "openapi.yaml", line: 12 }, head: { repo: "api", path: "openapi.yaml", line: 12 } } },
    { rule: "response-property-constraint-narrowed", level: "compatible", target: "response", operation: "GET /pets", property: "name", delta: "constraint-narrowed", subject: "maxLength", base: 9, head: 3, places: { base: { repo: "api", path: "openapi.yaml", line: 12 }, head: { repo: "api", path: "openapi.yaml", line: 14 } } },
  ], frontiers: [
    { status: "unknown", reason: "unresolved", kind: "unserved-operation", operation: "GET /pets", evidence: [{ repo: "api", path: "openapi.yaml", line: 12 }] },
    { status: "unknown", reason: "source-unreadable", kind: "unreadable-contract", side: "base", evidence: [{ repo: "api", path: "openapi.yaml", line: 1 }] },
    { status: "unknown", reason: "unresolved", kind: "unsupported-delta", target: "request", operation: "POST /pets", property: "", evidence: [{ repo: "api", path: "openapi.yaml", line: 20 }] },
  ] } };
  const value = {
    repositorySnapshots: [{ repo: "api", snapshot: base.snapshot }, { repo: "web", snapshot: { ...base.snapshot, repo: "web" } }],
    answers: [
      { hypothesis: HYPOTHESIS, oldContract: "present-and-non-null", status: "complete", findings },
      { hypothesis: { ...HYPOTHESIS, path: "/vets" }, oldContract: "present-and-non-null", status: "unknown", reason: "no-project", detail: "no repository serves GET /vets", findings: [] },
    ],
    change: { base: "main", head: "feature", snapshots: { base: "b".repeat(40), head: "c".repeat(40) }, derivation },
  };
  return { ...base, status: "partial", cuts: [{ kind: "section", at: ["change.derivation"], reason: "section-partial", reach: { kind: "anything" } }], value } as unknown as Fact<ConsequencesValue>;
}

test("shared findings are stated once and every evidence place remains available", () => {
  const places = Array.from({ length: LISTED_ITEMS + 30 }, (_, index) => ({ repo: "web", path: `src/auth/use-${index}.ts`, line: index + 1 }));
  const shared = { status: "unknown", reason: "unresolved", evidence: places };
  const fact = consequences([shared]);
  if (fact.status === "unknown") throw new Error("fixture has no value");
  const answer = fact.value.answers[0]!;
  const duplicated = { ...fact, value: { ...fact.value, answers: [answer, { ...answer, hypothesis: { ...answer.hypothesis, path: "/vets" } }] } };
  const details = renderContractConsequences(duplicated, "details");
  assert.equal(details.split("src/auth/use-0.ts:1").length - 1, 1);
  assert.match(details, /same as answer 1, finding 1/);
  assert.ok(details.includes(`src/auth/use-${LISTED_ITEMS + 29}.ts:${LISTED_ITEMS + 30}`));
});

const answersOf = (fact: Fact<ConsequencesValue>, mode: "summary" | "details") => renderContractConsequences(fact, mode).split(/^answers:$/m)[1]!.split(/^\S/m)[0]!;

test("what an answer could not follow is one line per cause, with its count and every place it stopped at", () => {
  const stop = (path: string, line: number, via?: string) => ({ repo: "web", path, line, ...(via === undefined ? {} : { via }) });
  const lost = (...evidence: object[]) => ({ status: "unknown", reason: "unresolved", evidence });
  const requests = lost(stop("src/a.ts", 1, "unresolved-call-site"), stop("src/b.ts", 2, "unresolved-call-site"), stop("src/why.ts", 9));
  const fact = consequences([requests, lost(stop("src/client.ts", 3, "basis:exact"), stop("src/c.ts", 4, "unmodelled-sink:open")), lost(stop("src/client.ts", 3, "basis:exact"), stop("src/d.ts", 5, "unmodelled-sink:keep"))]);
  for (const mode of ["summary", "details"] as const) {
    const lines = answersOf(fact, mode).split("\n").filter((line) => line.includes("unknown (unresolved)"));
    assert.equal(lines.length, 2, mode);
    assert.match(lines[0]!, /2 unresolved-call-site.*src\/a\.ts:1.*src\/b\.ts:2/);
    assert.doesNotMatch(lines[0]!, /why\.ts/);
    assert.match(lines[1]!, /2 unmodelled-sink.*src\/c\.ts:4.*src\/d\.ts:5/);
  }
  const details = answersOf(fact, "details");
  for (const part of ["src/why.ts:9", "unmodelled-sink:open", "unmodelled-sink:keep"]) assert.ok(details.includes(part), part);
});

test("a use reached in several ways is one row, and the other ways are counted", () => {
  const review = { kind: "review", reason: "consumed" };
  const another = useAt(1, review);
  const way = { ...another, value: { ...another.value, chain: [{ step: "return", evidence: { repo: "web", path: "src/way.ts", line: 8 } }] } };
  const elsewhere = { ...another, evidence: [{ repo: "web", path: "src/use-2.ts", line: 2 }] };
  const fact = consequences([another, way, elsewhere]);
  for (const mode of ["summary", "details"] as const) {
    const answers = answersOf(fact, mode);
    assert.equal(answers.split("use review").length - 1, 2, mode);
    assert.match(answers, /\+1 other way to a use below/);
  }
});

test("an answer names the client functions its value ends at because nobody calls them", () => {
  const fact = consequences([]);
  if (fact.status === "unknown") throw new Error("fixture has no value");
  const [answer] = fact.value.answers;
  Object.assign(answer!, { uncalled: [{ repo: "web", path: "src/pet.service.ts", line: 47 }, { repo: "web", path: "src/owner.service.ts", line: 71 }] });
  for (const mode of ["summary", "details"] as const) assert.match(answersOf(fact, mode), /complete; no findings; no given repository calls .*src\/pet\.service\.ts:47, .*src\/owner\.service\.ts:71/);
});

test("consequences retain verdicts, places, frontiers and unknown statuses", () => {
  const verdicts = [{ kind: "incompatible", witness: "null", at: 1, failing: {}, capability: "member" }, { kind: "admits", guards: [] }, { kind: "review", reason: "consumed" }];
  const findings = [...Array.from({ length: 12 }, (_, index) => useAt(index + 1, verdicts[index % 3]!)), { status: "unknown", reason: "source-unreadable", evidence: [{ repo: "web", path: "src/broken.ts", line: 99 }] }];
  const fact = consequences(findings);
  for (const mode of ["summary", "details"] as const) {
    const text = renderContractConsequences(fact, mode);
    assert.match(text, /unknown \(no-project\)/);
    assert.match(text, /unserved-operation \(unresolved\)/);
    assert.match(text, /unreadable-contract \(source-unreadable\)/);
    assert.match(text, /section section-partial: change.derivation/);
    for (let n = 1; n <= 12; n++) assert.ok(text.includes(`src/use-${n}.ts:${n}`));
    assert.ok(text.includes("src/broken.ts:99"));
    assert.ok(text.includes("src/client.ts:3"));
    assert.ok(text.includes("src/OwnerController.java:30"));
    assert.equal(text.split("src/client.ts:3").length - 1, 1);
    assert.equal(text.split("src/OwnerController.java:30").length - 1, 1);
    assert.ok(text.includes("response-property-became-nullable"));
  }
  assert.match(renderContractConsequences(fact, "details"), /src\/Gone\.java/);
});

test("a difference retains equal base and head coordinates from distinct snapshots", () => {
  const fact = consequences([]);
  if (fact.status === "unknown" || fact.value.change === undefined || fact.value.change.derivation.status === "unknown") throw new Error("fixture has no derivation");
  const difference = fact.value.change.derivation.value.differences[1]!;
  assert.deepEqual(difference.places.base, difference.places.head);
  const details = renderContractConsequences(fact, "details");
  assert.match(details, /^ {2}@head api:openapi\.yaml$/m);
  assert.match(details, /evidence: @base api:openapi\.yaml:12$/m);
  fact.value.change.snapshots.base = fact.value.change.snapshots.head;
  const same = renderContractConsequences(fact, "details");
  assert.doesNotMatch(same, /@base (?:api:)?openapi\.yaml/);
});

test("a compatible difference is counted and one that breaks is a row, in both modes", () => {
  for (const mode of ["summary", "details"] as const) {
    const differences = renderContractConsequences(consequences([]), mode).split(/^differences:$/m)[1]!.split(/^\S/m)[0]!;
    assert.match(differences, /12 breaking response-property-became-nullable/);
    assert.doesNotMatch(differences, /\d compatible [\w]+-/);
    assert.match(differences, /^ {4}\+2 compatible difference: answer\.json value\.change\.derivation\.value\.differences$/m);
  }
});

test("derivation frontier places retain the revision side", () => {
  const fact = consequences([]);
  if (fact.status === "unknown" || fact.value.change === undefined || fact.value.change.derivation.status === "unknown") throw new Error("fixture has no derivation");
  const derivation = fact.value.change.derivation.value;
  const evidence = [{ repo: "api", path: "openapi.yaml", line: 42 }];
  derivation.differences = [];
  derivation.frontiers = [
    { status: "unknown", reason: "unresolved", kind: "unknown-shape", side: "base", evidence },
    { status: "unknown", reason: "unresolved", kind: "unknown-shape", side: "head", evidence },
  ];
  const details = renderContractConsequences(fact, "details");
  assert.match(details, /^ {2}@base api:openapi\.yaml$/m);
  assert.match(details, /^ {2}@head api:openapi\.yaml$/m);
  fact.value.change.snapshots.base = fact.value.change.snapshots.head;
  const same = renderContractConsequences(fact, "details");
  assert.doesNotMatch(same, /@base (?:api:)?openapi\.yaml/);
});

test("body root, empty answers and unavailable derivations remain explicit", () => {
  const root = useAt(1, { kind: "review", reason: "consumed" });
  const { operation: _operation, ...sent } = root.value;
  const producer = { ...root, value: { ...sent, path: "", verdict: { kind: "admits" } } };
  delete (producer.value as { operation?: unknown }).operation;
  const details = renderContractConsequences(consequences([{ ...root, value: { ...root.value, path: "", changed: "" } }, producer]), "details");
  assert.ok(details.includes(`reads ${ROOT_PATH_TEXT}, changed ${ROOT_PATH_TEXT}`));
  assert.ok(details.includes(`writes ${ROOT_PATH_TEXT}`));
  const empty = consequences([]);
  assert.match(renderContractConsequences(empty, "summary"), /no findings/);
  const unknown = { ...base, status: "unknown", reason: "index-unavailable", evidence: [] } as unknown as Fact<ConsequencesValue>;
  assert.match(renderContractConsequences(unknown, "details"), /status: unknown \(index-unavailable\)/);
  const change = (empty as unknown as { value: { change: { derivation: unknown } } }).value.change;
  change.derivation = { ...base, status: "unknown", reason: "revision-unavailable", evidence: [] };
  const text = renderContractConsequences(empty, "summary");
  assert.match(text, /derivation unknown \(revision-unavailable\)/);
  assert.match(text, /unknown \(no-project\)/);
});

test("data effects render access and operation with optional proven targets in summaries and step details", () => {
  const fact = traceFact();
  assert.notEqual(fact.status, "unknown");
  if (fact.status === "unknown") return;
  fact.value.steps[0]!.effects = [
    { kind: "data", line: 4, operation: "findById", access: "read", target: { kind: "entity", name: "shop.Order" } },
    { kind: "data", line: 5, operation: "update", access: "write", deferred: true },
  ];
  for (const mode of ["summary", "details"] as const) {
    const text = renderTrace(fact, mode);
    assert.ok(text.includes("data read findById entity shop.Order"));
    assert.ok(text.includes("data write update (deferred)"));
    assert.ok(!text.includes("shop.Order (deferred)"));
    assert.ok(!text.includes("undefined"));
  }
});

test("a trace whose requested ranges held no token says so in one line", () => {
  const fact = traceFact();
  const value = { ...fact.status === "unknown" ? {} : fact.value, settled: [{ basis: "range", file: "src/order.ts", start: 8, end: 9, reason: "no-token", candidates: ["Order"] }] };
  const text = renderTrace({ ...fact, value } as unknown as Fact<TraceValue>);
  assert.ok(text.includes("src/order.ts:8-9 no-token (candidates Order)"), text);
});

test("a call site the join linked through a path stated after an undecided base prints that request, not unknown", () => {
  const stated = { repo: "web", file: "src/api.ts", line: 4, symbol: "Api.load", transport: "http", target: { status: "unknown", reason: "unresolved", evidence: [] }, stated: { method: "POST", expressions: [[{ kind: "unknown", cause: "destination-undecidable", evidence: [] }, { kind: "text", text: "/api/orders" }]] } };
  const bare = { ...stated, line: 9, stated: undefined };
  const section = { ...base, status: "complete", value: { reads: [], callSites: [stated, bare], unmatched: [], external: [], unresolved: [] } };
  const fact = { ...base, status: "complete", value: { workspace: { repos: ["web"], gateways: [], unmatchedGateways: [], unserved: [], source: "request" }, repositorySnapshots: [], trigger: { repo: "web" }, sections: { web: section }, links: [] } } as unknown as Fact<WorkspaceImpactValue>;

  const lines = renderWorkspaceImpact(fact).split("\n");

  assert.ok(lines.some(line => line.includes("src/api.ts")));
  assert.ok(lines.some((line) => /^\s*4 /.test(line) && line.includes("POST /api/orders") && line.includes(BASE_UNDECIDED) && !line.includes("-> unknown")));
  assert.ok(lines.some((line) => /^\s*9 /.test(line) && line.endsWith("-> unknown")));
});
