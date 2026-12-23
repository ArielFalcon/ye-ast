import { test } from "node:test";
import assert from "node:assert/strict";
import { SCHEMA, type Cut, type Fact, type FactBase, type WalkBounds } from "../core/domain/shared/fact.ts";
import type { ImpactValue } from "../core/domain/impact/impact-fact.ts";
import type { RepoImpact, WorkspaceImpactValue } from "../core/ports/workspace-impact-queries.port.ts";
import { renderImpact, renderImporters, renderWorkspaceImpact } from "./render.ts";
import type { ImportersValue } from "../core/domain/impact/importers-fact.ts";

const base: FactBase = { schema: SCHEMA, snapshot: { repo: "a", kind: "sha", sha: "abc" }, producer: { name: "test", version: "1" }, inputs: { trust: "untrusted", scope: "s", declaredScope: { languages: [], frameworks: [], include: [], exclude: [] }, content: "c", config: "c", declaredConfig: {}, engines: {} }, evidence: [] };
const impact = { seeds: [{ file: "first.ts", line: 2, symbol: "first", basis: "lines" }, { file: "second-origin-with-a-long-navigable-path-for-the-summary-comparison.ts", line: 8, symbol: "second", basis: "lines" }], symbols: [], entrypoints: [{ kind: "http-route", name: "GET /x", handler: { path: "route.ts", line: 9, symbol: "handler" }, depth: 1, confidence: 1, seeds: [0, 1] }], cost: { expansionsUsed: 0 } } satisfies ImpactValue;
const fact: Fact<ImpactValue> = { ...base, status: "complete", value: impact };

test("module importer forms remain distinct without repeating related file paths", () => {
  const value: ImportersValue = { files: [{ file: "target.ts", importers: ["static.ts", "shared.ts"], reexporters: ["barrel.ts", "shared.ts"], dynamicImporters: ["dynamic.ts"], typeImporters: ["type.ts"], users: ["static.ts", "shared.ts", "barrel.ts", "dynamic.ts", "type.ts", "other.ts"], unresolvedNamers: ["dynamic.ts", "unknown.ts"] }] };
  const original = structuredClone(value);
  const text = renderImporters({ ...base, status: "complete", value }, "details");
  assert.match(text, /barrel\.ts \(reexporters, users\)/);
  assert.match(text, /dynamic\.ts \(dynamic importers, users, also unresolved name matches\)/);
  assert.match(text, /type\.ts \(type importers, users\)/);
  for (const file of ["static.ts", "shared.ts", "barrel.ts", "dynamic.ts", "type.ts", "other.ts", "unknown.ts"]) assert.equal(text.split(file).length - 1, 1, text);
  assert.deepEqual(value, original);
});

test("workspace links locate handlers and preserve the recorded reach order", () => {
  const link = {
    id: "first", from: { repo: "a", file: "call.ts", line: 4, symbol: "call" },
    to: { repo: "b", kind: "http-route" as const, name: "GET /x", handler: { path: "route.ts", line: 9, symbol: "handler" } },
    transport: "http" as const, basis: "exact" as const, confidence: 1,
  };
  const next = { ...link, id: "next", from: { repo: "b", file: "forward.ts", line: 12, symbol: "forward" }, to: { ...link.to, repo: "c" } };
  const value: WorkspaceImpactValue = {
    workspace: { repos: [], gateways: [], unmatchedGateways: [], unserved: [], source: "request" },
    repositorySnapshots: [], trigger: { repo: "a" }, sections: {},
    links: [{ link: next, direction: "downstream", reach: ["first", "next"] }, { link, direction: "downstream", reach: ["first"] }],
  };
  const output = renderWorkspaceImpact({ ...base, status: "complete", value });
  assert.match(output, /b:forward\.ts[\s\S]*12 forward -> c GET \/x[^\n]*reach first, next/);
  assert.match(output, /\n {2}call\.ts\n {4}4 call -> b GET \/x[^\n]*reach first/);
  assert.match(output, /c:route\.ts:9 -> handler/);
  assert.match(output, /b:route\.ts:9 -> handler/);
});

test("the names no local repository serves are counted, since impact states them without the kind that tells a host from a library", () => {
  const value: WorkspaceImpactValue = { workspace: { repos: [], gateways: [], unmatchedGateways: [], unserved: ["geo-api", "rxjs"], source: "request" }, repositorySnapshots: [], trigger: { repo: "a" }, sections: {}, links: [] };
  for (const mode of ["summary", "details"] as const) {
    const text = renderWorkspaceImpact({ ...base, status: "complete", value }, mode);
    assert.match(text, /^no local repository serves: \+2 outward name: answer\.json value\.workspace\.unserved$/m);
    assert.doesNotMatch(text, /geo-api|rxjs/);
  }
});

test("workspace cut anchors and distinct limits stay with their owning repository", () => {
  const symbols = Array.from({ length: 8 }, (_, i) => ({ file: "same-relative-path.ts", line: i + 1, symbol: `use${i}`, kind: "function", depth: 0, confidence: 1, fanIn: 0 }));
  const section = (depth: number): Fact<RepoImpact> => ({
    ...base, status: "partial",
    cuts: [{ kind: "depth", at: ["same-relative-path.ts::use0"], limit: depth + 1, reason: "depth", reach: { kind: "anything" } }, ...symbols.slice(1).map((symbol) => ({ kind: "depth" as const, at: [`${symbol.file}::${symbol.symbol}`], limit: depth + 1, reason: "depth" as const, reach: { kind: "anything" as const } }))],
    value: { reads: [], callSites: [], unmatched: [], external: [], unresolved: [], impact: { ...impact, seeds: [], entrypoints: [], symbols: symbols.map((symbol) => ({ ...symbol, depth })) } },
  });
  const value: WorkspaceImpactValue = {
    workspace: { repos: ["a", "b"], gateways: [], unmatchedGateways: [], unserved: [], source: "request" },
    repositorySnapshots: [], trigger: { repo: "a" }, sections: { a: section(0), b: section(4) }, links: [],
  };
  const workspaceFact: Fact<WorkspaceImpactValue> = { ...base, status: "partial", cuts: [{ kind: "section", at: ["a", "b"], reason: "section-partial", reach: { kind: "anything" } }], value };
  for (const detail of ["summary", "details"] as const) {
    const output = renderWorkspaceImpact(workspaceFact, detail);
    const a = output.split("cuts for repository a:")[1]?.split("cuts for repository b:")[0] ?? "";
    const b = output.split("cuts for repository b:")[1] ?? "";
    if (detail === "details") {
      assert.match(a, /depth \(limit 1\)[\s\S]*same-relative-path\.ts::use0/);
      assert.match(b, /depth \(limit 5\)[\s\S]*same-relative-path\.ts::use0/);
    } else {
      assert.match(a, /8 depth \(limit 1\)/);
      assert.match(b, /8 depth \(limit 5\)/);
      assert.doesNotMatch(a + b, /::use0/);
    }
  }
});

test("sharing via context does not merge distinct dependency locations or reasons", () => {
  const via = { file: "dependency.ts", symbol: "dependency", lines: [11], basis: "reference" as const };
  const symbols = [
    { file: "consumer.ts", line: 3, symbol: "first", kind: "function", depth: 1, confidence: 1, fanIn: 0, via },
    { file: "consumer.ts", line: 5, symbol: "second", kind: "function", depth: 1, confidence: 1, fanIn: 0, via: { ...via, lines: [21], basis: "call" as const } },
    { file: "consumer.ts", line: 7, symbol: "third", kind: "function", depth: 1, confidence: 1, fanIn: 0, via },
  ];
  const output = renderImpact({ ...fact, value: { ...impact, entrypoints: [], symbols } }, "details");
  assert.match(output, /3 first[^\n]*via dependency\.ts:dependency at 11 \(reference\)/);
  assert.match(output, /5 second[^\n]*via dependency\.ts:dependency at 21/);
  assert.match(output, /7 third[^\n]*via dependency\.ts:dependency at 11 \(reference\)/);
});

test("impact detail localizes cut anchors and limits while counting their reference places", () => {
  const partial: Fact<ImpactValue> = { ...base, status: "partial", value: impact, cuts: [
    { kind: "unresolved-link", at: ["service.ts::Service.read", "consumer-a.ts:12", "consumer-b.ts:91"], reason: "hidden-caller", reach: { kind: "anything" } },
    { kind: "depth", at: ["route.ts::handler"], limit: 4, reason: "depth", reach: { kind: "anything" } },
  ] };
  const summary = renderImpact(partial);
  const detail = renderImpact(partial, "details");
  assert.match(summary, /unresolved-link/);
  assert.match(summary, /depth[^\n]*limit 4/);
  assert.doesNotMatch(summary, /consumer-a\.ts|Service\.read/);
  assert.match(detail, /service\.ts[\s\S]*Service\.read/);
  assert.match(detail, /consumer-a\.ts:12/);
  assert.match(detail, /consumer-b\.ts:91/);
  assert.match(detail, /depth \(limit 4\)[\s\S]*route\.ts::handler/);

});

test("impact detail says where the property a reassignable cut's calls run may have been replaced, in both layouts", () => {
  const reassignable: Cut = { kind: "unresolved-link", at: ["page.ts", "page.ts:16 this.wallet.balance"], reason: "reassignable", cause: ["overdraft.ts:2 reassignment", "wallet.ts:9 reassignment"], reach: { kind: "anything" } };
  const detail = renderImpact({ ...base, status: "partial", value: impact, cuts: [reassignable] }, "details");
  assert.match(detail, /reassignable[\s\S]*overdraft\.ts:2 (via )?reassignment[\s\S]*wallet\.ts:9 (via )?reassignment/);
  const many: Cut[] = Array.from({ length: 12 }, (_, line) => ({ ...reassignable, at: [`page-${line}.ts`, `page-${line}.ts:1 this.wallet.balance`] }));
  assert.match(renderImpact({ ...base, status: "partial", value: impact, cuts: many as [Cut, ...Cut[]] }, "details"), /reassignable[\s\S]*overdraft\.ts:2 (via )?reassignment[\s\S]*wallet\.ts:9 (via )?reassignment/);
});

test("the direct uses are every place that uses what was asked, those a surer path hides and those of another seed included, and the rest is apart", () => {
  const at = { kind: "method", line: 10, endLine: 40, fanIn: 0 };
  const uses = { file: "dto.ts", symbol: "getId", basis: "call" as const };
  const value: ImpactValue = { ...impact, symbols: [
    { ...at, file: "dto.ts", symbol: "sameId", depth: 0, confidence: 1, also: [{ ...uses, lines: [12], confidence: 1 }] },
    { ...at, file: "page.ts", symbol: "save", depth: 1, confidence: 0.9, via: { file: "service.ts", symbol: "update", lines: [20], basis: "call" }, also: [{ ...uses, lines: [14, 17], derivation: "name-match", confidence: 0.4 }] },
    { ...at, file: "view.ts", symbol: "show", depth: 1, confidence: 0.9, via: { ...uses, lines: [21], asked: true }, also: [{ ...uses, lines: [22], basis: "reference", confidence: 0.4 }] },
    { ...at, file: "far.ts", symbol: "open", depth: 2, confidence: 0.9, via: { file: "view.ts", symbol: "show", lines: [30], basis: "call" } },
  ] };
  const text = renderImpact({ ...base, status: "complete", value }, "details");
  assert.match(text, /^direct uses \(5 places in 3 declarations\) \(each call, of dto\.ts:getId\):\n {2}dto\.ts\n {4}10-40 sameId \[method\] \(at 12\)\n {2}page\.ts\n {4}10-40 save \[method\] \(at 14, 17, confidence 0\.4, name match\)\n {2}view\.ts\n {4}10-40 show \[method\] \(at 21, confidence 0\.9, also uses dto\.ts:getId at 22 \(reference, confidence 0\.4\)\)\nfurther dependents, through those or their type \(1\):\n {2}far\.ts\n {4}10-40 open /m);
});

test("a module both sides of the change reach is one row, with what only one side states under that side", () => {
  const module = (snapshot: "base" | "head", file: string, depth: number, line: number) => ({ file, snapshot, depth, origins: [0], via: { file: "src/origin.ts", line, specifier: "./origin", kind: "import" as const, typeOnly: false } });
  const modules = [module("base", "src/same.ts", 1, 4), module("base", "src/moved.ts", 1, 5), module("base", "src/gone.ts", 1, 6), module("head", "src/same.ts", 1, 4), module("head", "src/moved.ts", 2, 7)];
  const value: ImpactValue = { ...impact, seeds: [], entrypoints: [], modules: { origins: [{ file: "src/origin.ts", change: "modified" }], modules, cost: { expansionsUsed: 0 } } };
  const rows = renderImpact({ ...fact, value }, "details").split("\n").filter((line) => /^ {2}src\/(?:same|moved|gone)/.test(line));
  assert.deepEqual(rows, [
    "  src/same.ts base and head (depth 1, via import src/origin.ts at line 4)",
    "  src/moved.ts base and head (base depth 1, base via import src/origin.ts at line 5, head depth 2, head via import src/origin.ts at line 7)",
    "  src/gone.ts base (depth 1, via import src/origin.ts at line 6)",
  ]);
});

test("a type reached only because it contains a dependent is no dependent: it is counted apart, and a function that holds one and a type reached otherwise are rows", () => {
  const symbol = (name: string, kind: string, line: number, basis: "contains" | "call") => ({ file: "src/a.ts", symbol: name, kind, line, depth: 1, confidence: 1, fanIn: 0, via: { file: "src/a.ts", symbol: "A.used", basis } });
  const value: ImpactValue = { ...impact, seeds: [], entrypoints: [], symbols: [symbol("A", "class", 1, "contains"), symbol("A.used", "method", 2, "call"), symbol("outer", "function", 9, "contains"), symbol("B", "class", 20, "call")] };
  for (const mode of ["summary", "details"] as const) {
    const text: string = renderImpact({ ...fact, value }, mode);
    assert.deepEqual([...text.matchAll(/^ {4}(\d+) /gm)].map(([, line]) => line), ["2", "9", "20"]);
    assert.match(text, /^further dependents, through those or their type \(3\)/m);
    assert.match(text, /^types that only enclose the rows above \(1\): \+1 enclosing class: answer\.json value\.symbols$/m);
  }
});

test("a member keeps the counted type that declares it where its file has two members of that name", () => {
  const symbol = (name: string, kind: string, line: number, endLine: number, basis: "contains" | "call", file = "src/a.ts") => ({ file, symbol: name, kind, line, endLine, depth: 1, confidence: 1, fanIn: 0, via: { file, symbol: "used", basis } });
  const value: ImpactValue = { ...impact, seeds: [], entrypoints: [], symbols: [
    symbol("Outer", "class", 1, 90, "contains"), symbol("Inner", "class", 10, 40, "contains"), symbol("save", "method", 11, 12, "call"), symbol("save", "method", 50, 52, "call"), symbol("load", "method", 60, 61, "call"), symbol("save", "function", 95, 96, "call"),
    symbol("Other", "class", 1, 9, "contains", "src/b.ts"), symbol("save", "method", 2, 3, "call", "src/b.ts"),
  ] };
  assert.deepEqual([...renderImpact({ ...fact, value }).matchAll(/^ {4}(\d+)-\d+ (\S+) \[/gm)].map(([, line, name]) => `${line} ${name}`), ["11 Inner.save", "50 Outer.save", "60 load", "95 save", "2 save"]);
});

test("the status of callers and impact says how many reached entrypoints are undecided, whether the walk was cut or not", () => {
  const unknown = { kind: "unknown", handler: { path: "a.ts", line: 3, symbol: "a" }, depth: 1, confidence: 1, seeds: [], observations: [{ status: "unknown", reason: "no-extractor", evidence: [{ path: "a.ts", line: 3 }] }] } as const;
  const value: ImpactValue = { ...impact, entrypoints: [...impact.entrypoints, unknown, { ...unknown, handler: { path: "b.ts", line: 4, symbol: "b" } }] };
  const cuts = [{ kind: "depth" as const, reason: "depth" as const, at: ["a.ts::a"], limit: 1, reach: { kind: "anything" as const } }] as const;
  assert.match(renderImpact({ ...fact, value }), /^status: complete \(2 undecided\)$/m);
  assert.match(renderImpact({ ...base, status: "partial", cuts: [...cuts], value }), /^status: partial \(cuts: 1 depth; 2 undecided\)$/m);
  const section = { ...base, status: "complete" as const, value: { impact: value, callSites: [], unmatched: [], external: [], unresolved: [{ path: "c.ts", line: 1, symbol: "c", transport: "http" as const, reason: "unresolved" as const, evidence: [] }], reads: [] } };
  const joined = { workspace: { repos: ["a"], gateways: [], unmatchedGateways: [], unserved: [], source: "request" }, repositorySnapshots: [], trigger: { repo: "a" }, sections: { a: section }, links: [] } as unknown as WorkspaceImpactValue;
  assert.match(renderWorkspaceImpact({ ...base, status: "complete", value: joined }), /^status: complete \(3 undecided\)$/m);
});

test("rows name the seeds they start from and the full guide joins them to the recorded lists", () => {
  const value: ImpactValue = { ...impact, symbols: [{ file: "caller.ts", symbol: "use", kind: "function", line: 12, depth: 1, confidence: 1, fanIn: 0, via: { file: "first.ts", symbol: "first", lines: [15], basis: "reference" } }] };
  for (const detail of ["summary", "details"] as const) assert.match(renderImpact({ ...fact, value }, detail), /origins first, second/);
  const guide = renderImpact({ ...fact, value }, "full").split("Investigation guide:")[1] ?? "";
  assert.ok(guide.includes("value.entrypoints"));
  assert.ok(guide.includes("handler.path") && guide.includes("handler.symbol") && guide.includes("handler.line"));
  assert.ok(guide.includes("zero-based") && guide.includes("value.seeds"));
  assert.ok(guide.includes("value.symbols") && guide.includes("via.lines") && guide.includes("symbol's own file"));
  assert.ok(guide.includes("same snapshot"));
  assert.doesNotMatch(guide, /value\.links|value\.sections/);
});

test("workspace guidance qualifies repository payloads and joins reach entries to the link keys the text prints as numbers", () => {
  const link = { id: "link-a", from: { repo: "a", file: "call.ts", symbol: "send", line: 4 }, to: { repo: "b", kind: "http-route" as const, name: "GET /x", handler: { path: "route.ts", line: 9, symbol: "handler" } }, transport: "http" as const, basis: "route-overlap" as const, confidence: 0.6 };
  const value: WorkspaceImpactValue = {
    workspace: { repos: ["a", "b"], gateways: [], unmatchedGateways: [], unserved: ["missing-api"], source: "request" }, repositorySnapshots: [], trigger: { repo: "a" },
    sections: { a: { ...base, status: "complete", value: { reads: [], impact, callSites: [], unmatched: [], external: [], unresolved: [] } }, b: { ...base, status: "unknown", reason: "index-unavailable" } },
    links: [{ link, direction: "downstream", reach: ["link-a"] }],
  };
  const guide = renderWorkspaceImpact({ ...base, status: "complete", value }, "full").split("Investigation guide:")[1] ?? "";
  assert.ok(guide.includes('value.sections["a"].value.impact'));
  assert.ok(guide.includes("section.status") && guide.includes("value.reads"));
  assert.ok(guide.includes("value.links") && guide.includes("reach") && guide.includes("link.id"));
  assert.ok(guide.includes("link.id values") && guide.includes("link numbers the text prints"));
  assert.ok(guide.includes("value.workspace.unserved") && guide.includes("ye_ast_workspace"));
  assert.doesNotMatch(guide, /value\.entrypoints/);
});

test("unknown and verified-empty impact guidance distinguishes missing analysis from scoped emptiness", () => {
  const unknownFact: Fact<ImpactValue> = { ...base, status: "unknown", reason: "no-extractor", evidence: [{ path: "src/legacy.cob", line: 3 }] };
  for (const detail of ["summary", "details"] as const) {
    const unknown = renderImpact(unknownFact, detail);
    assert.match(unknown, /status: unknown \(no-extractor\)\n {2}evidence: src\/legacy\.cob:3/);
    assert.doesNotMatch(unknown, /no dependent recorded|^next:/m);
  }
  const unknownFull = renderImpact(unknownFact, "full");
  assert.match(unknownFull, /reason and evidence in the result JSON/);
  assert.doesNotMatch(unknownFull, /value\.[a-z]/);
  const emptyFact = { ...fact, value: { ...impact, seeds: [], symbols: [], entrypoints: [] } };
  assert.match(renderImpact(emptyFact, "details"), /^status: complete[\s\S]*no dependent recorded/);
  const full = renderImpact(emptyFact, "full");
  assert.match(full, /no recorded consequences/);
  assert.match(full, /declared scope/);
  assert.doesNotMatch(full, /value\.entrypoints|value\.symbols|value\.seeds|ye_ast_callers/);
});

test("full workspace guidance does not imply another walk when only the trigger has one", () => {
  const value: WorkspaceImpactValue = {
    workspace: { repos: ["a", "b"], gateways: [], unmatchedGateways: [], unserved: [], source: "request" },
    repositorySnapshots: [], trigger: { repo: "a" },
    sections: {
      a: { ...base, status: "complete", value: { reads: [], impact, callSites: [], unmatched: [], external: [], unresolved: [] } },
      b: { ...base, status: "unknown", reason: "index-unavailable" },
    }, links: [],
  };
  const guide = renderWorkspaceImpact({ ...base, status: "complete", value }, "full");
  assert.match(guide, /value\.sections\["a"\]\.value\.impact/);
  assert.doesNotMatch(guide, /Other repository walks/);
});

test("full guide shares base module revision while retaining each module in the source", () => {
  const modules = Array.from({ length: 33 }, (_, i) => ({ file: `src/base-${i}.ts`, snapshot: "base" as const, depth: 0, origins: [] }));
  const value: ImpactValue = { ...impact, mergeBase: "base-a", modules: { origins: [], modules, cost: { expansionsUsed: 0 } } };
  const before = structuredClone(value);
  const output = renderImpact({ ...fact, value }, "full");
  assert.equal((output.match(/Base modules:/g) ?? []).length, 1);
  assert.match(output, /repo "a", revision "base-a"/);
  assert.match(output, /modules\[\].*file/);
  assert.deepEqual(value, before);
});

test("local base module guidance reuses the recorded query base without repeating its coordinate", () => {
  const value: ImpactValue = { ...impact, mergeBase: "long-base-revision", modules: { origins: [], modules: [{ file: "base.ts", snapshot: "base", depth: 0, origins: [] }], cost: { expansionsUsed: 0 } } };
  const before = structuredClone(value);
  const text: string = renderImpact({ ...fact, value }, "full").split("Investigation guide:")[1]!;
  assert.equal((text.match(/long-base-revision/g) ?? []).length, 1);
  assert.match(text, /base recorded below/);
  assert.deepEqual(value, before);
  const live = { ...fact, snapshot: { repo: "a", kind: "live" as const, head: "h", stateId: "state" }, value };
  assert.match(renderImpact(live, "full"), /revision "long-base-revision"/);
  assert.match(renderImpact({ ...fact, value }, "full", { tool: "callers" }), /revision "long-base-revision"/);
});

test("workspace base guides retain each owner's own merge base", () => {
  const section = (mergeBase?: string): Fact<RepoImpact> => ({ ...base, status: "complete", value: { reads: [], callSites: [], unmatched: [], external: [], unresolved: [], impact: { ...impact, ...(mergeBase === undefined ? {} : { mergeBase }), modules: { origins: [], modules: Array.from({ length: 4 }, (_, i) => ({ file: `same-${i}.ts`, snapshot: "base" as const, depth: 0, origins: [] })), cost: { expansionsUsed: 0 } } } } });
  const value: WorkspaceImpactValue = { workspace: { repos: ["a", "b", "c"], gateways: [], unmatchedGateways: [], unserved: [], source: "request" }, repositorySnapshots: [], trigger: { repo: "a", mergeBase: "trigger-base" }, sections: { a: section("base-a"), b: section("base-b"), c: section() }, links: [] };
  const output = renderWorkspaceImpact({ ...base, status: "complete", value }, "full");
  assert.match(output, /Base modules: repo "a", revision "base-a"/);
  assert.match(output, /Base modules: repo "b", revision "base-b"/);
  assert.match(output, /Base modules: repo "c", revision unavailable/);
});

test("full mode keeps its base module guide", () => {
  const modules = Array.from({ length: 400 }, (_, i) => ({ file: `src/base-${i}.ts`, snapshot: "base" as const, depth: 0, origins: [] }));
  const local: ImpactValue = { ...impact, mergeBase: "base-a", modules: { origins: [], modules, cost: { expansionsUsed: 0 } } };
  const guide = renderImpact({ ...fact, value: local }, "full").split("Investigation guide:")[1]!;
  assert.match(guide, /Base modules: repo "a", revision "base-a"; inspect value\.modules\.modules\[\] for each base module's file/);
  assert.doesNotMatch(guide, /Base module: /);
});

test("callers guidance does not advertise module selectors even if reused impact data has modules", () => {
  const value: ImpactValue = { ...impact, modules: { origins: [{ file: "origin.ts", change: "modified" }], modules: [{ file: "consumer.ts", snapshot: "head", depth: 1, origins: [0] }], cost: { expansionsUsed: 1 } } };
  const text = renderImpact({ ...fact, value }, "full", { tool: "callers" });
  assert.doesNotMatch(text, /module lookup uses/);
  assert.match(text, /modules\.origins/);
});

test("callers guidance uses revision without unrelated impact base advice", () => {
  const text = renderImpact(fact, "full", { tool: "callers" });
  assert.doesNotMatch(text, /instead of impact base\/head|base-side modules/);
  assert.match(text, /revision "abc"/);
});

test("the full guide names the budget field of an established walk bound, and none for an ambiguous or unrecorded one", () => {
  const cuts: [Cut, ...Cut[]] = [{ kind: "depth", at: ["a.ts::a"], limit: 2, reason: "depth", reach: { kind: "anything" } }, { kind: "hub", at: ["b.ts::b"], limit: 40, reason: "hub", reach: { kind: "anything" } }, { kind: "caller-budget", at: ["c.ts::c"], limit: 9, reason: "caller-budget", reach: { kind: "anything" } }];
  const withWalk = (walk?: WalkBounds): Fact<ImpactValue> => ({ ...base, inputs: { ...base.inputs, declaredConfig: walk === undefined ? {} : { walk } }, status: "partial", cuts, value: { ...impact, entrypoints: [] } });
  const established = renderImpact(withWalk({ depth: 2, hubFanIn: 40, expansions: 9 }), "full");
  assert.match(established, /budget\.depth 2/);
  assert.match(established, /budget\.hubFanIn 40/);
  assert.doesNotMatch(established, /budget\.expansions/);
  assert.doesNotMatch(renderImpact(withWalk(), "full"), /budget\./);
  assert.doesNotMatch(renderImpact(withWalk({ depth: 3, hubFanIn: 41 }), "full"), /budget\./);
});

test("the full workspace guide names the recorded owner only where another repository was walked", () => {
  const section = (value: ImpactValue): Fact<RepoImpact> => ({ ...base, status: "complete", value: { reads: [], impact: value, callSites: [], unmatched: [], external: [], unresolved: [] } });
  const workspace = (sections: WorkspaceImpactValue["sections"]): Fact<WorkspaceImpactValue> => ({
    ...base, status: "complete",
    value: { workspace: { repos: Object.keys(sections), gateways: [], unmatchedGateways: [], unserved: [], source: "request" }, repositorySnapshots: [], trigger: { repo: "a" }, sections, links: [] },
  });
  assert.doesNotMatch(renderWorkspaceImpact(workspace({ a: section(impact) }), "full"), /recorded owner/);
  assert.match(renderWorkspaceImpact(workspace({ a: section(impact), b: section(impact) }), "full"), /recorded owner/);
});

test("a reached UI route names the place its route entry is declared at", () => {
  const value: ImpactValue = { ...impact, entrypoints: [{ kind: "ui-route", name: "/orders", handler: { path: "src/orders.page.ts", symbol: "OrdersPage", line: 5 }, depth: 1, confidence: 1, seeds: [0], declaredAt: { path: "src/routes.ts", line: 12 } }] };
  const output = renderImpact({ ...fact, value }, "details");
  assert.match(output, /ui-route \/orders -> OrdersPage \(depth 1, origins first, at src\/routes\.ts:12\)/);
});

test("a reached HTTP route names no declaration place", () => {
  const output = renderImpact({ ...fact, value: { ...impact, entrypoints: [{ ...impact.entrypoints[0]!, name: "GET /orders" }] } }, "details");
  assert.doesNotMatch(output, / at src\/routes\.ts/);
});

const dependent = (index: number, depth: number) => ({ file: `src/dep-${index}.ts`, symbol: `dep${index}`, kind: "function", line: index + 1, depth, confidence: 1, fanIn: 0 });

test("an answer says when nobody depends on what was asked, whatever rows name it and its type, and when nobody uses it directly", () => {
  const contains = { file: "src/owner.ts", symbol: "Owner", kind: "class", line: 1, depth: 0, confidence: 1, fanIn: 0, via: { file: "src/owner.ts", symbol: "Owner.find", lines: [], basis: "contains" as const } };
  for (const symbols of [[], [contains]]) {
    const text = renderImpact({ ...fact, value: { ...impact, seeds: [{ file: "src/owner.ts", symbol: "Owner.find", line: 3, basis: "requested" }], entrypoints: [], symbols } as ImpactValue });
    assert.match(text, /no dependent recorded/, JSON.stringify(symbols));
  }
  const absence = (...symbols: object[]) => /^no [^\n]*recorded$/m.exec(renderImpact({ ...fact, value: { ...impact, entrypoints: [], symbols } as ImpactValue }))?.[0];
  const seed = { ...dependent(0, 0), symbol: "seed" };
  assert.equal(absence(seed, contains), "no dependent recorded");
  assert.equal(absence(seed, dependent(1, 1)), "no direct use recorded");
  assert.equal(absence(seed, { ...dependent(1, 1), via: { file: "src/dep-0.ts", symbol: "seed", basis: "call", asked: true } }), undefined);
});

test("every changed path is a row, and a seed, a modified origin and a changed path are in the sum of their title whichever way they are stated", () => {
  const holder = { file: "src/holder.ts", symbol: "Holder", kind: "class", line: 1, depth: 0, confidence: 1, fanIn: 0, via: { file: "src/holder.ts", symbol: "Holder.find", lines: [], basis: "contains" as const } };
  const seed = (file: string, symbol: string, line: number, basis: "lines" | "top-level" = "lines") => ({ file, symbol, line, basis });
  const changedPaths: ImpactValue["changedPaths"] = [{ path: "src/dep-0.ts", disposition: "walked" }, { path: "src/dep-1.ts", disposition: "walked", deleted: true }, { path: "src/quiet.ts", disposition: "settled" }];
  const origins = [{ file: "src/dep-0.ts", change: "modified" as const }, { file: "src/dep-1.ts", change: "deleted" as const }, { file: "src/unlisted.ts", change: "modified" as const }];
  const value = { ...impact, entrypoints: [], symbols: [dependent(0, 0), dependent(1, 1), holder], seeds: [seed("src/dep-0.ts", "dep0", 1), seed("src/dep-1.ts", "dep1", 2, "top-level"), seed("src/holder.ts", "Holder", 1)], changedPaths, modules: { modules: [], origins } } as unknown as ImpactValue;
  for (const mode of ["summary", "details"] as const) {
    const text: string = renderImpact({ ...fact, value }, mode);
    const section = (title: string) => new RegExp(`^${title} \\((\\d+)\\):\\n((?: {2}.*\\n?)+)`, "m").exec(text)!.slice(1).map((part) => part.trimEnd());
    assert.deepEqual(section("changed paths"), ["3", "  src/dep-0.ts walked\n  src/dep-1.ts walked, deleted\n  src/quiet.ts settled"]);
    assert.deepEqual(section("module origins"), ["3", "  src/dep-1.ts deleted\n  src/unlisted.ts modified\n  +1 changed path: answer.json value.modules.origins"]);
    assert.deepEqual(section("seeds"), ["3", "  src/dep-1.ts\n    2 dep1 (top-level)\n  src/holder.ts\n    1 Holder (lines)\n  +1 starting declaration: answer.json value.seeds"]);
  }
});
