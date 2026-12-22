import assert from "node:assert/strict";
import { test } from "node:test";
import type { SnapshotRef } from "../../domain/shared/fact.ts";
import type { LibrarySignatureSource } from "../../ports/library-signatures.port.ts";
import type { CodeGraphReader, GraphNodeId } from "../../ports/code-graph.port.ts";
import type { DeclaredCallable } from "../../ports/declared-member-names.port.ts";
import type { ImportOrigins } from "../../ports/import-origins.port.ts";
import type { LibraryReading } from "../../ports/library-signatures.port.ts";
import type { ModuleDependenciesReader } from "../../ports/module-dependencies.port.ts";
import { fakeCodeGraph, fakeNode } from "../navigation/fake-code-graph.testing.ts";
import type { RelationExtractor } from "../relations/relation-extractor.ts";
import type { RevisionSources } from "../../ports/revision-sources.port.ts";
import type { TypeBindingsAnswer } from "../../ports/type-bindings.port.ts";
import type { WorkspaceFault } from "../../ports/workspace-repos.port.ts";
import type { DerivedFacts } from "../../ports/derived-facts.port.ts";
import { createBaseReadings } from "./base-reading.ts";
import { prepareCommit } from "./prepared-snapshot.ts";
import { declaredScope } from "../../domain/map/entrypoint-map.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import { createSnapshotDataCache } from "./snapshot-data-cache.ts";
import type { PreparedCommit, SnapshotDataCache, SnapshotReaderDeps } from "./read-snapshot.ts";
import type { ParseHold } from "../../ports/parse-holds.port.ts";
import type { TrustMode } from "../../domain/shared/fact.ts";
import type { EdgeTargets } from "../navigation/edge-targets.ts";
import { NOTHING_DECLARED } from "../navigation/edge-targets.ts";
import type { SourceReading } from "../../domain/change/source-tokens.ts";
import type { SourceTokens } from "../../ports/source-tokens.port.ts";

const NO_RELATIONS = { language: { reads: () => true }, extract: async () => ({ relations: [], fields: [], locals: [] }) } as unknown as RelationExtractor;

const SHA: SnapshotRef = { repo: "shop", kind: "sha", sha: "a".repeat(40) };
const LIVE: SnapshotRef = { repo: "shop", kind: "live", head: "h", stateId: "s" };
const OUTPUTS = [{ kind: "node-modules" as const, at: "", path: "/host/node_modules" }];
const SOURCES = [{ kind: "java-sources" as const, at: "target/generated-sources/openapi", path: "/host/generated" }];

async function typedOf(snapshot: SnapshotRef, answer: TypeBindingsAnswer, inputs: "read" | "fault" = "read") {
  const checkerInputs: RevisionSources = {
    resolve: async () => ({ ok: true, value: SHA.kind === "sha" ? SHA.sha : "" }),
    filesAt: async () => (inputs === "read" ? { ok: true, value: { files: [], cuts: [] } } : { ok: false, fault: { kind: "unreadable" } as unknown as WorkspaceFault }),
  };
  const readings = createBaseReadings({ relations: NO_RELATIONS, typeBindings: { of: async () => answer, membersOf: async () => ({ members: [], places: [] }) }, checkerInputs });
  const source = { tree: { export: { files: [], skipped: [] }, sources: [] }, prepared: undefined, store: {} as CodeGraphReader, snapshot, request: { repo: "/work/shop", buildOutputs: OUTPUTS } };
  return (await readings.of(source, {})).typed();
}

test("a declared generated-source directory never reaches the type bindings, and the node-modules declaration beside it does", async () => {
  const asked: (readonly { kind: string }[])[] = [];
  const checkerInputs: RevisionSources = {
    resolve: async () => ({ ok: true, value: "a".repeat(40) }),
    filesAt: async () => ({ ok: true, value: { files: [], cuts: [] } }),
  };
  const readings = createBaseReadings({
    relations: NO_RELATIONS,
    typeBindings: { of: async (_sources, outputs) => { asked.push(outputs); return { status: "unused", outputs: [] }; }, membersOf: async () => ({ members: [], places: [] }) },
    checkerInputs,
  });
  const source = { tree: { export: { files: [], skipped: [] }, sources: [] }, prepared: undefined, store: {} as CodeGraphReader, snapshot: SHA, request: { repo: "/work/shop", buildOutputs: [...OUTPUTS, ...SOURCES] } };

  await (await readings.of(source, {})).typed();

  assert.deepEqual(asked, [OUTPUTS]);
});

test("a reading that declares only generated sources answers as one that declares none, and node-modules alone answers byte-identically", async () => {
  const asked: (readonly { kind: string }[])[] = [];
  const checkerInputs: RevisionSources = {
    resolve: async () => ({ ok: true, value: "a".repeat(40) }),
    filesAt: async () => ({ ok: true, value: { files: [], cuts: [] } }),
  };
  const answer: TypeBindingsAnswer = { status: "unused", outputs: [{ kind: "node-modules", at: "", stale: [{ path: "kit" } as never] }] };
  const readings = createBaseReadings({ relations: NO_RELATIONS, typeBindings: { of: async (_sources, outputs) => (asked.push(outputs), answer), membersOf: async () => ({ members: [], places: [] }) }, checkerInputs });
  const readOf = async (buildOutputs: readonly { kind: "node-modules" | "java-sources"; at: string; path: string }[] | undefined) =>
    (await readings.of({ tree: { export: { files: [], skipped: [] }, sources: [] }, prepared: undefined, store: {} as CodeGraphReader, snapshot: SHA, request: { repo: "/work/shop", ...(buildOutputs === undefined ? {} : { buildOutputs }) } }, {})).typed();

  const none = await readOf(undefined);
  assert.deepEqual(none, { inputsLeftOut: [] });
  assert.deepEqual(await readOf(SOURCES), none);
  assert.deepEqual(asked, [], "a generated-sources-only declaration never reaches the checker");

  const nodeModules = await readOf(OUTPUTS);
  assert.deepEqual(await readOf([...OUTPUTS, ...SOURCES]), nodeModules);
  assert.deepEqual(asked, [OUTPUTS, OUTPUTS], "node-modules alone is asked of the checker exactly as before");
});

test("the typed reading answers evidence and builds no cut, whatever kept it from reading the declared outputs", async () => {
  const answers: [SnapshotRef, TypeBindingsAnswer, ("read" | "fault")?][] = [
    [LIVE, { status: "fault", fault: { kind: "checker-failed", detail: "x" } }],
    [SHA, { status: "fault", fault: { kind: "checker-failed", detail: "x" } }, "fault"],
    [SHA, { status: "unused", outputs: [{ kind: "node-modules", at: "", stale: [{ path: "kit" } as never] }] }],
    [SHA, { status: "fault", fault: { kind: "unreadable", outputs: [{ kind: "node-modules", at: "", paths: ["kit"] }] } }],
    [SHA, { status: "fault", fault: { kind: "checker-failed", detail: "x" } }],
    [SHA, { status: "bound", members: { members: [], places: [] }, bindings: [], unowned: [], refused: ["node_modules/link"], outputs: [] }],
  ];
  for (const [snapshot, answer, inputs] of answers) {
    const reading = await typedOf(snapshot, answer, inputs);
    assert.ok(reading !== "aborted");
    assert.equal("cuts" in reading, false, JSON.stringify(reading));
  }
});

test("every reading redirects an edge by the module statements composition hands the line, without a family naming a reader", async () => {
  const store = fakeCodeGraph(
    [fakeNode("file-b", "file", "src/b.ts", 1, 3), fakeNode("run", "function", "src/a.ts", 2, 4), fakeNode("helper-a", "function", "src/a.ts", 6, 8, "helper"), fakeNode("helper-b", "function", "src/b.ts", 1, 3, "helper")],
    [{ from: "run", to: "helper-a", kind: "calls", line: 3, column: 2 }, { from: "file-b", to: "helper-b", kind: "contains" }],
  );
  const origins = () => ({ rootOrigins: async (sites: readonly unknown[]) => sites.map(() => ({ status: "complete", value: { kind: "repository", file: "src/b.ts" }, bare: true, evidence: [] })) }) as unknown as ImportOrigins;
  const modules: ModuleDependenciesReader = {
    extract: async () => ({ files: [], unread: [], dependencies: [{ file: "src/a.ts", line: 1, endLine: 1, specifier: "./b", kind: "import", typeOnly: false, target: { kind: "repository", file: "src/b.ts" }, bindings: [{ local: "helper", imported: "helper", line: 1, column: 10, typeOnly: false, exportedAs: "helper" }] }] }),
  };
  const readings = createBaseReadings({ relations: {} as RelationExtractor, importOrigins: origins, modules });
  const tree = { export: { files: [], skipped: [] }, sources: [{ path: "src/a.ts", content: "" }, { path: "src/b.ts", content: "" }] };
  const [run] = store.symbolsByIds(["run" as GraphNodeId]);
  const [edge] = store.outgoingEdges([run!.id], ["calls"]);

  const [verdict] = await (await readings.of({ tree, prepared: undefined, store, snapshot: SHA, request: { repo: "/work/shop" } })).edgeTargets()!.verdictsOf([{ edge: edge!, source: run!, target: store.symbolsByIds([edge!.target])[0]! }]);

  assert.deepEqual(verdict?.kind === "redirect" && verdict.to.file, "src/b.ts");
});

test("the calls through origins are derived once per index and relations' scope, and again for another index", async () => {
  const file = "src/cmp.ts";
  const graph = fakeCodeGraph([fakeNode("Owner", "class", file, 1, 20), fakeNode("caller", "method", file, 5, 9), fakeNode("list", "method", "src/svc.ts", 2, 4)], [{ from: "Owner", to: "caller", kind: "contains" }], [{ from: "caller", name: "this.svc.list", kind: "calls", file, line: 7, column: 4 }]);
  let reads = 0;
  const store: CodeGraphReader = { ...graph, unresolvedReferences: (files) => (reads++, graph.unresolvedReferences(files)) };
  const relations = { language: { reads: () => true }, extract: async () => ({ relations: [], fields: [{ owner: { path: file, symbol: "Owner", line: 1 }, field: "svc", holds: { class: { path: "src/svc.ts", symbol: "Svc", line: 1 } } }], locals: [], memberUses: [] }) } as unknown as RelationExtractor;
  const kept = new Map<string, unknown>();
  const retained = async <T>(slot: string, produce: () => Promise<T>): Promise<T> => (kept.has(slot) ? (kept.get(slot) as T) : (kept.set(slot, JSON.parse(JSON.stringify(await produce()))), kept.get(slot) as T));
  const asked: string[][] = [];
  const targets = { bindings: { boundCalls: async (calls: readonly { reference: { name: string } }[]) => (asked.push(calls.map(({ reference }) => reference.name)), calls.map(() => ({ kind: "unbound", form: "member", candidates: [], attributed: [], cause: "unproven" }))) } } as unknown as EdgeTargets;
  const readings = createBaseReadings({ relations });
  const [list] = store.symbolsInFiles(["src/svc.ts"]);
  const into = async (digest: string, scope?: { exclude: string[] }) => (await readings.of({ tree: { export: { files: [], skipped: [] }, sources: [] }, prepared: { retained } as never, store, digest, snapshot: SHA, request: { repo: "/work/shop", ...(scope && { scope }) } }, {})).originCalls(targets)!.into([list!]);

  await into("index-1");
  await into("index-1");
  assert.equal(reads, 1);
  await into("index-2");
  await into("index-1", { exclude: ["gen/"] });
  assert.equal(reads, 3);
  assert.deepEqual(asked, [["this.svc.list"], ["this.svc.list"], ["this.svc.list"], ["this.svc.list"]]);
});

const EMPTY_TREE = { export: { files: [], skipped: [] }, sources: [] };

/** The content-keyed retention of one snapshot read, shared by two reads of the same source. */
function derivedFacts(): DerivedFacts {
  const kept = new Map<string, unknown>();
  return {
    ofFile: <T>(slot: string, file: { path: string; content: string }, derive: () => T): T => {
      const key = `${slot}:${file.path}:${file.content}`;
      if (!kept.has(key)) kept.set(key, derive());
      return kept.get(key) as T;
    },
    ofInputs: async <T>(slot: string, inputs: object, derive: () => Promise<T>): Promise<T> => {
      const key = `${slot}:${JSON.stringify(inputs)}`;
      if (!kept.has(key)) kept.set(key, await derive());
      return kept.get(key) as T;
    },
    ofReads: (_slot, _subject, _answerNow, derive) => derive(() => undefined),
    fingerprint: () => "fingerprint",
    drain: () => ({ hits: 0, misses: 0, diskHits: 0, admitted: 0, admittedBytes: 0, evicted: 0, skipped: 0, factBytes: 0, retainedBytes: 0 }),
  } as DerivedFacts;
}

test("the tokens stage reads one file once per read and a second read retains it", async () => {
  let calls = 0;
  const reading: SourceReading = { status: "read", language: "typescript", tokens: [{ start: 1, end: 1, text: "const", startOffset: 0, endOffset: 0 }], imports: [], importOrder: "significant" };
  const tokens: SourceTokens = { tokensOf: async () => (calls++, reading) };
  const facts = derivedFacts();
  const readings = createBaseReadings({ relations: {} as RelationExtractor, tokens });
  const file = { path: "src/a.ts", content: "const a = 1;\n" };
  const prepared = { facts } as never;
  const source = { tree: EMPTY_TREE, prepared, store: {} as CodeGraphReader, snapshot: SHA, request: { repo: "/work/shop" } };

  const first = await readings.of(source);
  assert.deepEqual(await first.tokensOf(file), reading);
  assert.deepEqual(await first.tokensOf(file), reading);
  assert.equal(calls, 1);

  const second = await readings.of(source);
  assert.deepEqual(await second.tokensOf(file), reading);
  assert.deepEqual(await readings.tokensOf(file, prepared), reading);
  assert.equal(calls, 1);

  assert.deepEqual(await readings.tokensOf({ path: "src/b.ts", content: "const b = 2;\n" }, prepared), reading);
  assert.deepEqual(await readings.tokensOf(file, prepared), reading);
  assert.equal(calls, 2);
});

test("a file no pack tokenizes answers unread through both entry points", async () => {
  const tokens: SourceTokens = { tokensOf: async () => ({ status: "unread", reason: "no-language" }) };
  const readings = createBaseReadings({ relations: {} as RelationExtractor, tokens });
  const file = { path: "src/A.kt", content: "fun main() {}" };
  const prepared = { facts: derivedFacts() } as never;

  assert.deepEqual(await readings.tokensOf(file, prepared), { status: "unread", reason: "no-language" });
  assert.deepEqual(await (await readings.of({ tree: EMPTY_TREE, prepared, store: {} as CodeGraphReader, snapshot: SHA, request: { repo: "/work/shop" } })).tokensOf(file), { status: "unread", reason: "no-language" });
});

function rememberingFacts(): DerivedFacts {
  const kept = new Map<string, string>();
  return {
    ofFile: (_slot, _file, derive) => derive(),
    async ofInputs(slot, inputs, derive) {
      const key = JSON.stringify([slot, inputs]);
      if (!kept.has(key)) kept.set(key, JSON.stringify(await derive()));
      return JSON.parse(kept.get(key)!);
    },
    ofReads: (_slot, _subject, _answerNow, derive) => derive(() => undefined),
    fingerprint: (inputs) => JSON.stringify(inputs),
    drain: () => ({ hits: 0, misses: 0, diskHits: 0, admitted: 0, admittedBytes: 0, evicted: 0, skipped: 0, factBytes: 0, retainedBytes: 0 }),
  };
}

test("declarations and bindings share B1, and a changed file or index containment rebuilds only its model", async () => {
  const file = { path: "src/a.ts", content: "class A { run() {} }" };
  let reads = 0;
  const written = { name: "run", kind: "method" as const, invoked: true, span: { start: { line: 1, column: 10 }, end: { line: 1, column: 18 } }, container: { line: 1, column: 0 } };
  const memberNames = { memberNames: async () => (reads++, { ...NOTHING_DECLARED, declarations: [written], calls: [] }) };
  let derivations = 0;
  const retained = rememberingFacts();
  const facts: DerivedFacts = { ...retained, ofInputs: (slot, inputs, derive) => retained.ofInputs(slot, inputs, async () => (derivations++, derive())) };
  const graph = (contains: boolean) => fakeCodeGraph([
    fakeNode("file", "file", file.path, 1, 1),
    { ...fakeNode("A", "class", file.path, 1, 1), endColumn: 21 },
    { ...fakeNode("run", "method", file.path, 1, 1), startColumn: 10, endColumn: 18 },
  ], [{ from: "file", to: "A", kind: "contains" }, ...(contains ? [{ from: "A", to: "run", kind: "contains" }] : [])]);
  const readings = createBaseReadings({ relations: {} as RelationExtractor, memberNames, importOrigins: () => ({} as ImportOrigins) });
  const reading = (contains: boolean, content = file.content) => readings.of({ tree: { export: { files: [], skipped: [] }, sources: [{ ...file, content }] }, prepared: { facts } as never, store: graph(contains), snapshot: SHA, request: { repo: "/work/repo" } });
  const first = await reading(true);
  const [[holder]] = await Promise.all([first.declarations.select(file.path, "A"), first.syntaxOf!(file.path)]);
  const target = await first.edgeTargets()!.binder!.memberOfDeclaration(holder!, "run", { file: "src/use.ts", line: 20, column: 1 });
  assert.equal(target?.path, "A.run");
  assert.equal(reads, 1);
  await (await reading(true)).declarations.list(file.path);
  assert.equal(derivations, 1);
  assert.equal((await (await reading(false)).declarations.select(file.path, "run"))[0]?.path, "A.run");
  assert.equal((await (await reading(true, "class A { run() {} }\n")).declarations.select(file.path, "run"))[0]?.path, "A.run");
  assert.equal(derivations, 3);
});

test("a file's contradiction alignment is kept between readings by its content and index, and another index aligns again", async () => {
  const file = "src/b.ts";
  const graph = fakeCodeGraph([fakeNode("f", "function", "src/a.ts", 1, 3), fakeNode("g", "function", file, 1, 3)], [{ from: "g", to: "f", kind: "calls", line: 2, column: 4 }]);
  let reads = 0;
  const memberNames = { memberNames: async () => (reads++, { ...NOTHING_DECLARED, calls: [] }) };
  const facts = rememberingFacts();
  const readings = createBaseReadings({ relations: {} as RelationExtractor, memberNames });
  const targets = { importedDeclarations: async () => new Map() } as unknown as EdgeTargets;
  const [g] = graph.symbolsInFiles([file]);
  const read = async (digest: string) => (await readings.of({ tree: { export: { files: [], skipped: [] }, sources: [{ path: file, content: "export function g(): void {\n  return;\n}\n" }] }, prepared: { facts } as never, store: graph, digest, snapshot: SHA, request: { repo: "/work/shop" } }, { declaredIn: [] })).contradictedCalls(targets)!;

  const found = await (await read("index-1"))([g!]);
  const again = await (await read("index-1"))([g!]);
  assert.deepEqual([...again.keys()], [...found.keys()]);
  assert.equal(reads, 1);
  await (await read("index-2"))([g!]);
  assert.equal(reads, 2);
});

test("the Java pack receives the signatures of a declared JDK by path, and reads none when no JDK is declared", async () => {
  const signatures = { basis: { version: "25", feature: 25, basis: "declared-jdk", digest: "d" }, typeOf: () => undefined } as const;
  const received: (LibraryReading | undefined)[] = [];
  const readings = createBaseReadings({
    relations: {} as RelationExtractor,
    importOrigins: (_sources, _paths, _facts, _hold, _context, libraries) => (received.push(libraries), {} as ImportOrigins),
    libraries: { open: () => ({ kind: "used", signatures }) },
  });
  const readOf = async (buildOutputs: readonly { kind: "jdk" | "node-modules"; at: string; path: string }[]) =>
    (await readings.of({ tree: { export: { files: [], skipped: [] }, sources: [] }, prepared: undefined, store: {} as CodeGraphReader, snapshot: SHA, request: { repo: "/work/shop", buildOutputs } }, {})).origins();

  await readOf(OUTPUTS);
  await readOf([{ kind: "jdk", at: "ms-orders", path: "/host/jdk" }]);

  assert.equal(received[0], undefined);
  assert.equal(received[1]?.of("ms-orders/src/Use.java"), signatures);
  assert.equal(received[1]?.of("ms-users/src/Use.java"), undefined);
});

test("each structural overload set of one owner reads its one implementation, parsing only the files that repeat a name in one owner", async () => {
  const JAVA = "src/main/java/p/Svc.java";
  const callables: Record<string, readonly DeclaredCallable[]> = {
    "src/client.ts": [callable("post", 2, false), callable("post", 3, false), callable("post", 4, true), callable("get", 7, true)],
    "src/many.ts": [callable("save", 2, true), callable("save", 3, true)],
    "src/none.ts": [callable("load", 2, false), callable("load", 3, false)],
    "src/plain.ts": [callable("run", 2, true)],
    [JAVA]: [callable("find", 2, false), callable("find", 3, true)],
  };
  const owned = (owner: string, file: string, members: readonly [string, string, number][]) => ({
    nodes: [fakeNode(owner, "class", file, 1, 20), ...members.map(([id, name, line]) => fakeNode(id, "method", file, line, line, name))],
    edges: members.map(([id]) => ({ from: owner, to: id, kind: "contains" })),
  });
  const parts = [
    owned("Client", "src/client.ts", [["post2", "post", 2], ["post3", "post", 3], ["post4", "post", 4], ["get7", "get", 7]]),
    owned("Many", "src/many.ts", [["save2", "save", 2], ["save3", "save", 3]]),
    owned("None", "src/none.ts", [["load2", "load", 2], ["load3", "load", 3]]),
    owned("Plain", "src/plain.ts", [["run2", "run", 2]]),
    owned("Svc", JAVA, [["find2", "find", 2], ["find3", "find", 3]]),
  ];
  const parsed: string[] = [];
  const memberNames = { memberNames: async (file: { path: string }) => (parsed.push(file.path), { ...NOTHING_DECLARED, callables: callables[file.path] ?? [] }) };
  const readings = createBaseReadings({ relations: {} as RelationExtractor, memberNames });
  const sources = Object.keys(callables).map((path) => ({ path, content: "" }));
  const store = fakeCodeGraph(parts.flatMap(({ nodes }) => nodes), parts.flatMap(({ edges }) => edges));
  const reading = await readings.of({ tree: { export: { files: [], skipped: [] }, sources }, prepared: undefined, store, snapshot: SHA, request: { repo: "/work/shop" } }, { declaredIn: [] });

  assert.deepEqual([...(await reading.overloadImplementations())], [["post2", "post4"], ["post3", "post4"], ["post4", "post4"]]);
  assert.deepEqual(parsed.sort(), ["src/client.ts", "src/many.ts", "src/none.ts"]);
});

function callable(name: string, start: number, body: boolean): DeclaredCallable {
  return { name, start, nameLine: start, body, overridable: true };
}

/**
 * One query's read of a commit through the snapshot cache (ADR-0143), prepared as a family prepares it: its own
 * retention over the shared cache, its own sources, and its own parse hold, released once the query answered.
 */
async function queryRead(cache: SnapshotDataCache, files: readonly { path: string; content: string }[], trust: TrustMode = "untrusted"): Promise<{ prepared: PreparedCommit; hold: ParseHold; sources: readonly SourceFile[] }> {
  let open = true;
  const hold: ParseHold = { keep: (sources) => sources.map((file) => ({ ...file })), open: () => open, release: () => void (open = false) };
  const deps = {
    vcs: { exportCommit: async (_repo: string, _sha: string, _root: string, plan: { write(path: string): boolean }) => ({ ok: true, value: { files: files.map(({ path, content }) => ({ path, blob: content, written: plan.write(path) })), skipped: [] } }) },
    reader: { read: async () => files.map((file) => ({ ...file })) },
    snapshotCache: cache,
    digest: { of: (text: string) => text },
  } as unknown as SnapshotReaderDeps;
  const prepared = await prepareCommit(deps, "/work/shop", "a".repeat(40), { directory: async () => "/scratch", keep: hold.keep, hold }, () => true, { scope: declaredScope(undefined), trust });
  assert.ok(prepared.ok);
  const read = await prepared.value.sources();
  assert.ok(read.ok);
  return { prepared: prepared.value, hold, sources: read.value.sources };
}

const READ_FILES = [{ path: "src/Svc.java", content: "class Svc extends Base {}" }, { path: "src/Base.java", content: "class Base {}" }];

const JDK = { kind: "jdk" as const, at: "", path: "/host/jdk" };

function indexLine() {
  const file = "src/Svc.java";
  const store = fakeCodeGraph(
    [fakeNode("Base", "class", "src/Base.java", 1, 9), fakeNode("Svc", "class", file, 1, 20), fakeNode("run", "method", file, 3, 5)],
    [{ from: "Svc", to: "run", kind: "contains" }, { from: "Svc", to: "Base", kind: "extends", line: 1, column: 20 }],
    [{ from: "run", name: "List", kind: "references", file, line: 4, column: 8 }],
  );
  let asked = 0;
  const origins = () => ({
    origins: async (sites: readonly unknown[]) => (asked++, sites.map(() => ({ status: "complete", occurrence: true, value: { kind: "external", module: "java.util" }, evidence: [] }))),
    implementedDeclarations: async (sites: readonly unknown[]) => (asked++, sites.map(() => ({ kind: "declarations", declarations: [{ file: "src/Base.java", start: 2, name: "run" }] }))),
  }) as unknown as ImportOrigins;
  const jdk = { digest: "ct-1" };
  const libraries = { open: () => ({ kind: "used", signatures: { basis: { version: "21", feature: 21, basis: "declared-jdk", digest: jdk.digest }, typeOf: () => undefined } }) } as unknown as LibrarySignatureSource;
  const readings = createBaseReadings({ relations: {} as RelationExtractor, importOrigins: origins, libraries, declaredOutputs: () => [JDK] });
  const read = async ({ prepared, hold, sources }: { prepared: PreparedCommit; hold: ParseHold; sources: readonly SourceFile[] }, options: { digest?: string; signal?: AbortSignal; originPaths?: readonly string[]; open?: true } = {}) => {
    const source = { tree: { export: { files: [], skipped: [] }, sources }, prepared, hold, store, digest: options.digest ?? "index-1", snapshot: SHA, request: { repo: "/work/shop", ...(options.signal && { signal: options.signal }) } };
    const narrowing = options.originPaths === undefined ? {} : { originPaths: options.originPaths };
    const reading = options.open ? await readings.open(source, narrowing) : await readings.of(source, narrowing);
    const proofs = await reading.referenceProofs();
    return { external: [...proofs.external], implemented: [...(await reading.implementedContracts())].map(([id, answer]) => [id, answer]) };
  };
  return { read, asked: () => asked, jdk };
}

test("B6 and the implemented contracts are asked once across two queries of one kept index, a second query after the first released its hold answers as a cold read, and another index asks again", async () => {
  const line = indexLine();
  const cache = createSnapshotDataCache(1 << 20);

  const firstRead = await queryRead(cache, READ_FILES);
  const first = await line.read(firstRead);
  firstRead.hold.release();
  const second = await line.read(await queryRead(cache, READ_FILES));

  assert.equal(line.asked(), 2, "one question per stage over both queries");
  assert.deepEqual(second, first);
  assert.deepEqual(second, await indexLine().read(await queryRead(createSnapshotDataCache(1 << 20), READ_FILES)));
  await line.read(await queryRead(cache, READ_FILES), { digest: "index-2" });
  assert.equal(line.asked(), 4);
});

test("another trust, another content, another narrowing of the origins, or a hierarchy completed before the stages misses the kept index stages", async () => {
  const line = indexLine();
  const cache = createSnapshotDataCache(1 << 20);

  await line.read(await queryRead(cache, READ_FILES));
  await line.read(await queryRead(cache, READ_FILES), { originPaths: ["src/Svc.java"] });
  assert.equal(line.asked(), 4, "the origin paths are in the key");
  await line.read(await queryRead(cache, READ_FILES), { open: true });
  assert.equal(line.asked(), 6, "the completed hierarchy is in the key");
  await line.read(await queryRead(cache, READ_FILES, "trusted"));
  assert.equal(line.asked(), 8, "the trust is in the key");
  await line.read(await queryRead(cache, READ_FILES.map((file) => ({ ...file, content: `${file.content}\n` }))));
  assert.equal(line.asked(), 10, "an edit is another content");
});

test("a declared JDK whose content changed at the same path misses the kept reference proofs", async () => {
  const line = indexLine();
  const cache = createSnapshotDataCache(1 << 20);

  await line.read(await queryRead(cache, READ_FILES));
  line.jdk.digest = "ct-2";
  await line.read(await queryRead(cache, READ_FILES));

  assert.equal(line.asked(), 4);
});

test("a stage whose query was aborted is never kept for the next query", async () => {
  const line = indexLine();
  const cache = createSnapshotDataCache(1 << 20);
  const aborted = new AbortController();
  aborted.abort();

  await line.read(await queryRead(cache, READ_FILES), { signal: aborted.signal });
  await line.read(await queryRead(cache, READ_FILES));

  assert.equal(line.asked(), 4);
});

test("B8's module statements of a file are read once across two queries of one content, also on a store without a digest, and again for another content or after an aborted query", async () => {
  const store = fakeCodeGraph(
    [fakeNode("file-b", "file", "src/b.ts", 1, 3), fakeNode("run", "function", "src/a.ts", 2, 4), fakeNode("helper-a", "function", "src/a.ts", 6, 8, "helper"), fakeNode("helper-b", "function", "src/b.ts", 1, 3, "helper")],
    [{ from: "run", to: "helper-a", kind: "calls", line: 3, column: 2 }, { from: "file-b", to: "helper-b", kind: "contains" }],
  );
  const origins = () => ({ rootOrigins: async (sites: readonly unknown[]) => sites.map(() => ({ status: "complete", value: { kind: "repository", file: "src/b.ts" }, bare: true, evidence: [] })) }) as unknown as ImportOrigins;
  const extracted: (readonly string[] | undefined)[] = [];
  const modules: ModuleDependenciesReader = {
    extract: async (_sources, options) => (extracted.push(options?.files), { files: [], unread: [], dependencies: [{ file: "src/a.ts", line: 1, endLine: 1, specifier: "./b", kind: "import", typeOnly: false, target: { kind: "repository", file: "src/b.ts" }, bindings: [{ local: "helper", imported: "helper", line: 1, column: 10, typeOnly: false, exportedAs: "helper" }] }] }),
  };
  const readings = createBaseReadings({ relations: {} as RelationExtractor, importOrigins: origins, modules });
  const [run] = store.symbolsByIds(["run" as GraphNodeId]);
  const [edge] = store.outgoingEdges([run!.id], ["calls"]);
  const files = [{ path: "src/a.ts", content: "a" }, { path: "src/b.ts", content: "b" }];
  const verdict = async ({ prepared, hold, sources }: Awaited<ReturnType<typeof queryRead>>, signal?: AbortSignal) => {
    const reading = await readings.of({ tree: { export: { files: [], skipped: [] }, sources }, prepared, hold, store, snapshot: SHA, request: { repo: "/work/shop", ...(signal && { signal }) } });
    const [answer] = await reading.edgeTargets()!.verdictsOf([{ edge: edge!, source: run!, target: store.symbolsByIds([edge!.target])[0]! }]);
    hold.release();
    return answer?.kind === "redirect" ? answer.to.file : answer?.kind;
  };
  const cache = createSnapshotDataCache("working-set");

  assert.equal(await verdict(await queryRead(cache, files)), "src/b.ts");
  assert.equal(await verdict(await queryRead(cache, files)), "src/b.ts");
  assert.deepEqual(extracted, [["src/a.ts"]], "the second query reads no statement");
  await verdict(await queryRead(cache, files.map((file) => ({ ...file, content: `${file.content}\n` }))));
  assert.equal(extracted.length, 2, "an edit is another content");
  const aborted = new AbortController();
  aborted.abort();
  const edited = files.map((file) => ({ ...file, content: `${file.content}!` }));
  await verdict(await queryRead(cache, edited), aborted.signal);
  await verdict(await queryRead(cache, edited));
  assert.equal(extracted.length, 4, "an aborted query keeps nothing");
});
