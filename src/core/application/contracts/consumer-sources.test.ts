import { test } from "node:test";
import assert from "node:assert/strict";
import { type Hypothesis, parseHypothesis } from "../../domain/contracts/hypothesis.ts";
import type { Entrypoint } from "../../domain/entrypoints/entrypoint.ts";
import type { HttpRoute } from "../../domain/entrypoints/http-route.ts";
import type { CallSite } from "../../domain/topology/call-site.ts";
import type { SummaryCause } from "../../domain/topology/call-site-diagnostic.ts";
import type { Carrier } from "../../domain/contracts/consumer-flow.ts";
import type { HypothesisAnswer } from "../../domain/contracts/consequence-fact.ts";
import type { MemberUseOrigin } from "../../domain/relations/member-use.ts";
import type { DeclaredBuildOutput } from "../../domain/shared/build-outputs.ts";
import type { DeclaredMemberNames } from "../../ports/declared-member-names.port.ts";
import type { ImportOrigins, ImportOriginsReader } from "../../ports/import-origins.port.ts";
import type { ParseHold, ParseHolds } from "../../ports/parse-holds.port.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import { withSnapshotPreparation } from "../snapshot/prepared-snapshot.ts";
import type { CodeGraphReader } from "../../ports/code-graph.port.ts";
import type { TypeBindingsAnswer } from "../../ports/type-bindings.port.ts";
import type { ConsumerCallers, ConsumerSession, ConsumerSources, ServingWorkspace } from "../../ports/consumer-sources.port.ts";
import type { WorkspaceRepository } from "../../ports/workspace-repos.port.ts";
import type { ReadScope } from "../snapshot/read-snapshot.ts";
import { NOTHING_DECLARED } from "../navigation/edge-targets.ts";
import { fakeCodeGraph, fakeNode, type FakeEdge, type FakeNode } from "../navigation/fake-code-graph.testing.ts";
import type { RelationExtractor } from "../relations/relation-extractor.ts";
import { createConsumerSources, isCallOf } from "./consumer-sources.ts";
import { createContractConsequencesQueries } from "./contract-consequences-queries.ts";

const sha = "a".repeat(40);

const route = (name: string, path: string): Entrypoint => ({
  kind: "http-route",
  name,
  method: "GET",
  path,
  handler: { path: "src/Controller.java", symbol: "handle", line: 10 },
  basePath: { status: "complete", value: { prefix: "", sources: [] }, evidence: [] } as never,
});

const call = (repo: string, path: string, line: number): CallSite => ({
  repo,
  file: "src/client.ts",
  line,
  symbol: "load",
  transport: "http",
  target: { status: "complete", value: { method: "GET", path }, evidence: [] },
});

function hypothesis(path: string): Hypothesis {
  const parsed = parseHypothesis({ method: "GET", path, target: "response", property: "total", change: "nullable" });
  assert.ok(parsed.ok);
  return parsed.value;
}

interface Workbench {
  withWorkspace<T>(use: (workspace: ServingWorkspace) => Promise<T>): Promise<T>;
  exported: string[];
  flowReads: string[];
  callSiteReads: () => number;
}

function workbench(layout: { routes: Record<string, Entrypoint[]>; calls: Record<string, CallSite[]>; texts?: Record<string, Record<string, string>>; scope?: { include: string[]; exclude: string[] }; skipped?: readonly unknown[] }): Workbench {
  const exported: string[] = [];
  const flowReads: string[] = [];
  const written = new Map<string, Record<string, string>>();
  let scratches = 0;
  let callSiteReads = 0;
  const repos = [...new Set([...Object.keys(layout.routes), ...Object.keys(layout.calls)])].sort();
  const repositories = repos.map((repo) => ({
    repo,
    entrypoints: (layout.routes[repo] ?? []).map((value) => ({ status: "complete", value, evidence: [] })),
    get callSites() {
      if (repo === "web") callSiteReads++;
      return layout.calls[repo] ?? [];
    },
  })) as unknown as WorkspaceRepository[];
  const fact = {
    status: "complete",
    schema: "0",
    snapshot: { repo: "api", kind: "sha", sha },
    producer: { name: "test", version: "0" },
    inputs: { engines: {}, declaredConfig: {} },
    evidence: [],
    value: { repositories, workspace: { repos, gateways: [], source: "request" }, sections: {} },
  };
  const context = {
    plans: repos.map((repo) => ({ kind: "read", at: { source: `/${repo}`, declared: `/${repo}`, repoId: repo, revision: "HEAD" } })),
    scope: layout.scope ?? { include: [], exclude: [] },
    selection: () => true,
    preparation: { obtain: (_key: string, _deps: unknown, build: (root: string, keep: ReadScope["keep"]) => Promise<unknown>) => build("/root", (sources) => [...sources]) },
    signal: undefined,
  };
  const sources = createConsumerSources({
    operation: {
      withRead: async (_request: unknown, use: (read: unknown, context: unknown) => Promise<{ ok: boolean; value?: unknown }>) => {
        const result = await use({ fact }, context);
        return result.ok ? { ok: true, value: { value: result.value } } : result;
      },
    } as never,
    heads: {
      vcs: {
        exportCommit: async (repo: string, _sha: string, destination: string, plan: { write(path: string): boolean }) => {
          exported.push(repo);
          written.set(destination, layout.texts?.[repo.slice(1)] ?? {});
          return { ok: true, value: { files: Object.keys(layout.texts?.[repo.slice(1)] ?? {}).map((path) => ({ path, blob: path, written: plan.write(path) })), skipped: layout.skipped ?? [] } };
        },
      },
      reader: { read: async (root: string, paths: readonly string[]) => paths.map((path) => ({ path, content: written.get(root)![path]! })) },
      scratch: { create: async () => `/scratch-${++scratches}`, remove: async () => undefined },
      graph: { index: async () => ({ ok: false, fault: { kind: "stage-failed", detail: "" } }) },
      digest: { of: () => "d" },
      matcher: { matches: () => true },
      producer: { name: "test", version: "0" },
    } as never,
    digest: { of: () => "d" },
    consumerReaders: async (_files, repo) => {
      flowReads.push(repo);
      return { flow: { follow: () => ({ uses: [], next: [], frontiers: [] }) }, origins: { ofBody: async () => [], ofArgument: async () => ({ kind: "omitted" }) } };
    },
    metadata: { read: async () => ({ classes: [] }) } as never,
    templateFlow: { follow: () => ({ uses: [], next: [], frontiers: [] }) },
    relations: { extract: async () => assert.fail("the code graph is unavailable here") } as never,
    engines: {},
    writtenNames: { placesOf: (files, name) => files.flatMap(({ path, content }) => content.split("\n").flatMap((text, index) => (text === name ? [{ path, line: index + 1 }] : []))) },
  });
  return { withWorkspace: async (use) => { const answered = await sources.withWorkspace({ repo: { path: "/api", id: "api" } }, use); assert.ok(answered.ok); return answered.value; }, exported, flowReads, callSiteReads: () => callSiteReads };
}

const settled = async (session: Promise<{ ok: boolean; value?: ConsumerSession }>): Promise<ConsumerSession> => {
  const answered = await session;
  assert.ok(answered.ok && answered.value !== undefined);
  return answered.value;
};

const carrierIn = (repo: string): Carrier => ({ site: { kind: "return", repo, file: "src/client.ts", symbol: "load", line: 1 }, path: [] as never });

const SERVED = { api: [route("GET /orders", "/orders"), route("GET /items", "/items")] };

test("a function's name is looked for in the text of every given repository, reached or not, and nothing is said where one could not be read whole", async () => {
  const texts: Record<string, Record<string, string>> = {
    api: { "src/main/java/Load.java": "load", "src/main/resources/static/app.js": "x\nload" },
    web: { "src/client.ts": "load", "src/client.spec.ts": "load\nload", "src/page.html": "load", "README.md": "load", "node_modules/a/index.js": "load" },
  };
  const elsewhere = async (scope: { include: string[]; exclude: string[] } = { include: [], exclude: [] }, skipped: readonly unknown[] = []) => {
    const bench = workbench({ routes: SERVED, calls: { web: [call("web", "/orders", 3)] }, texts, scope, skipped });
    return bench.withWorkspace(async (workspace) => (await settled(workspace.session(hypothesis("/orders")))).writtenElsewhere({ repo: "web", file: "src/client.ts", symbol: "Client.load", line: 1 }));
  };
  assert.deepEqual(await elsewhere(), [
    { repo: "api", path: "src/main/resources/static/app.js", line: 2 },
    { repo: "web", path: "src/client.spec.ts", line: 1 },
    { repo: "web", path: "src/page.html", line: 1 },
  ]);
  assert.equal(await elsewhere({ include: ["src/**"], exclude: [] }), "not-read");
  assert.equal(await elsewhere(undefined, [{ path: "vendor", reason: "submodule" }]), "not-read");
});

test("hypotheses asked at once on a prepared workspace read each repository once", async () => {
  const bench = workbench({ routes: SERVED, calls: { web: [call("web", "/orders", 3), call("web", "/items", 5)] } });
  await bench.withWorkspace((workspace) => Promise.all([workspace.session(hypothesis("/orders")), workspace.session(hypothesis("/items"))]));
  assert.deepEqual(bench.exported, ["/web"]);
  assert.deepEqual(bench.flowReads, ["web"]);
});

test("a later hypothesis reads only the repositories no earlier one reached", async () => {
  const bench = workbench({ routes: SERVED, calls: { web: [call("web", "/orders", 3), call("web", "/items", 5)], mobile: [call("mobile", "/items", 7)] } });
  await bench.withWorkspace(async (workspace) => {
    await settled(workspace.session(hypothesis("/orders")));
    assert.deepEqual(bench.flowReads, ["web"]);
    await settled(workspace.session(hypothesis("/items")));
  });
  assert.deepEqual(bench.flowReads, ["web", "mobile"]);
});

test("a session follows values only through the repositories its own hypothesis reaches", async () => {
  const bench = workbench({ routes: SERVED, calls: { web: [call("web", "/orders", 3), call("web", "/items", 5)], mobile: [call("mobile", "/items", 7)] } });
  const followed = await bench.withWorkspace(async (workspace) => {
    await settled(workspace.session(hypothesis("/items")));
    const orders = await settled(workspace.session(hypothesis("/orders")));
    return { web: orders.flow.follow(carrierIn("web")).frontiers.length, mobile: orders.flow.follow(carrierIn("mobile")).frontiers.length };
  });
  assert.deepEqual(followed, { web: 0, mobile: 1 });
});

test("the call sites of a workspace are joined once however many hypotheses it answers", async () => {
  const bench = workbench({ routes: SERVED, calls: { web: [call("web", "/orders", 3), call("web", "/items", 5)] } });
  await bench.withWorkspace(async (workspace) => {
    await settled(workspace.session(hypothesis("/orders")));
    await settled(workspace.session(hypothesis("/items")));
  });
  assert.equal(bench.callSiteReads(), 1);
});

test("a call site two repositories serve equally is ambiguous only for the operation they serve", async () => {
  const bench = workbench({
    routes: { api: [route("GET /orders", "/orders"), route("GET /items", "/items")], legacy: [route("GET /orders", "/orders")] },
    calls: { web: [call("web", "/orders", 3), call("web", "/items", 5)] },
  });
  const answers = await bench.withWorkspace(async (workspace) => {
    const orders = await settled(workspace.session(hypothesis("/orders")));
    const items = await settled(workspace.session(hypothesis("/items")));
    return { orders: orders.ambiguousCalls.map(({ from }) => from.line), items: items.ambiguousCalls.map(({ from }) => from.line), itemLinks: items.links.filter((link) => isCallOf(link, "GET /items")).length };
  });
  assert.deepEqual(answers, { orders: [3], items: [], itemLinks: 1 });
});

test("a call site its own repository serves consumes the operation", async () => {
  const bench = workbench({ routes: { web: [route("GET /orders", "/orders")] }, calls: { web: [call("web", "/orders", 3)] } });
  const links = await bench.withWorkspace(async (workspace) => (await settled(workspace.session(hypothesis("/orders")))).links.filter((link) => isCallOf(link, "GET /orders")).length);
  assert.equal(links, 1);
});

test("a call site two routes of one repository take equally is ambiguous for the operation either serves, and links to neither", async () => {
  const bench = workbench({ routes: { api: [route("GET /orders/{id}", "/orders/{id}"), route("GET /orders/{key}", "/orders/{key}")] }, calls: { web: [call("web", "/orders/{}", 3)] } });
  const answer = await bench.withWorkspace(async (workspace) => {
    const session = await settled(workspace.session(hypothesis("/orders/{id}")));
    return { ambiguous: session.ambiguousCalls.map(({ from, repos }) => `${from.line} ${repos.join(",")}`), links: session.links.length };
  });
  assert.deepEqual(answer, { ambiguous: ["3 api"], links: 0 });
});

test("a call site whose base is undecided is linked where its stated path lands, and stays a doubt wherever else what it states can be", async () => {
  const undecidedBase = (line: number, cause: SummaryCause, ...texts: string[]): CallSite => ({
    ...call("web", "/orders", line),
    target: { status: "unknown", reason: "unresolved", evidence: [] },
    diagnostic: { cause },
    stated: { method: "GET", expressions: texts.map((text) => [{ kind: "unknown", cause: "destination-undecidable", evidence: [] }, { kind: "text", text }]) },
  });
  const served = (path: string): Entrypoint => ({ ...route(`GET ${path}`, path), basePath: { status: "complete", value: { default: {}, profiles: {} }, evidence: [] } }) as Entrypoint;
  const sites = [undecidedBase(3, "destination-undecidable", "/orders"), undecidedBase(4, "destination-undecidable", "/orders", "/elsewhere"), undecidedBase(5, "dispatch-disagreement", "/orders"), undecidedBase(6, "destination-undecidable", "/elsewhere", "/gw/items")];
  const bench = workbench({ routes: { api: [served("/orders"), served("/items")] }, calls: { web: sites } });
  const answer = await bench.withWorkspace(async (workspace) => {
    const asked = async (path: string) => {
      const session = await settled(workspace.session(hypothesis(path)));
      return {
        links: session.links.filter((link) => isCallOf(link, `GET ${path}`)).map(({ from, basis, authority }) => `${from.line} ${basis} ${authority}`),
        open: session.unresolvedCalls.filter(({ reach, addresses }) => !session.excludes(reach!, addresses)).map(({ line }) => line),
      };
    };
    return { orders: await asked("/orders"), items: await asked("/items") };
  });
  assert.deepEqual(answer, { orders: { links: ["3 suffix undecided", "4 suffix undecided", "5 suffix undecided"], open: [3, 4, 5] }, items: { links: ["6 suffix undecided"], open: [5, 6] } });
});

test("an operation a contract declares is served by the route the join links calls to: by path or by the context path, and no route or two repositories are answers of their own", async () => {
  const configured = (path: string): HttpRoute => ({ ...(route(`GET ${path}`, path) as HttpRoute), basePath: { status: "complete", value: { default: { contextPath: "/api" }, profiles: {} }, evidence: [] } });
  const bench = workbench({ routes: { api: [configured("/orders/{id}")], legacy: [configured("/legacy")], mirror: [configured("/legacy")] }, calls: {} });
  const served = await bench.withWorkspace(async (workspace) => ["/api/orders/{orderId}", "/orders/{id}", "/missing", "/api/legacy"].map((path) => workspace.serving({ method: "GET", path })));
  assert.deepEqual(served, [
    { kind: "served", method: "GET", path: "/orders/{id}" },
    { kind: "served", method: "GET", path: "/orders/{id}" },
    { kind: "unserved" },
    { kind: "ambiguous", repos: ["legacy", "mirror"] },
  ]);
});

const API_FILE = "src/api.ts";
const STORE_FILE = "src/store.ts";
const API_SOURCE = `import { HttpClient } from "@angular/common/http";
export class Api {
  constructor(private http: HttpClient) {}
  getArticle(): string { return this.http.get("/orders"); }
}
`;
const STORE_SOURCE = `export const Store = signalStore(
  withMethods((s, api = inject(Api)) => ({
    load: () => api.getArticle(),
  })),
);
`;
const STORE_OWNER = { name: "Store", start: 1, nameLine: 1, nameColumn: 0, startColumn: 0, endLine: 5, endColumn: 1 };
const WRITTEN_CALL = { kind: "calls" as const, line: 3, column: 16, name: "api.getArticle", callee: "getArticle", owners: [STORE_OWNER] };
const MEMBER_USE: MemberUseOrigin = {
  owner: { path: STORE_FILE, symbol: "Store", line: 1 },
  receiver: { path: API_FILE, symbol: "Api", line: 2 },
  member: { path: API_FILE, symbol: "getArticle", line: 4 },
  reference: { file: STORE_FILE, line: 3, column: 16, name: "api.getArticle", kind: "calls" },
};
const OTHER_FILE = "src/other.ts";
const OTHER_SOURCE = `export const Other = signalStore(
  withMethods((s, api = inject(Api)) => ({
    load: () => api.getArticle(),
  })),
);
`;
const OTHER_OWNER = { name: "Other", start: 1, nameLine: 1, nameColumn: 0, startColumn: 0, endLine: 5, endColumn: 1 };
const OTHER_CALL = { ...WRITTEN_CALL, owners: [OTHER_OWNER] };
const OTHER_MEMBER_USE: MemberUseOrigin = { ...MEMBER_USE, owner: { path: OTHER_FILE, symbol: "Other", line: 1 }, reference: { file: OTHER_FILE, line: 3, column: 16, name: "api.getArticle", kind: "calls" } };

interface ReadingLayout {
  nodes: readonly FakeNode[];
  edges?: readonly FakeEdge[];
  syntax: Readonly<Record<string, DeclaredMemberNames>>;
  calls: Record<string, CallSite[]>;
  routes?: Record<string, Entrypoint[]>;
  sources?: Readonly<Record<string, string>>;
  /** The source paths each repository exports; every source by default. */
  repos?: Readonly<Record<string, readonly string[]>>;
  /** The graph of one repository when it differs from the shared one; ids never cross repositories. */
  graphs?: Readonly<Record<string, { nodes: readonly FakeNode[]; edges?: readonly FakeEdge[] }>>;
  memberUses?: readonly MemberUseOrigin[];
  typeAnswer?: TypeBindingsAnswer;
  declaredOutputs?: readonly DeclaredBuildOutput[];
  holds?: ParseHolds;
  sharedPreparation?: true;
  importOrigins?: ImportOriginsReader;
}

/** A workspace read that reaches a real line over a fake index: the sources, their syntax and the graph it holds. */
function readingWorkbench(layout: ReadingLayout): { withWorkspace: Workbench["withWorkspace"]; sources: ConsumerSources } {
  const routes: Record<string, Entrypoint[]> = layout.routes ?? { web: [route("GET /orders", "/orders"), route("GET /items", "/items")] };
  const repos = [...new Set([...Object.keys(routes), ...Object.keys(layout.calls)])].sort();
  const repositories = repos.map((repo) => ({
    repo,
    entrypoints: (routes[repo] ?? []).map((value) => ({ status: "complete", value, evidence: [] })),
    callSites: layout.calls[repo] ?? [],
  })) as unknown as WorkspaceRepository[];
  const fact = {
    status: "complete",
    schema: "0",
    snapshot: { repo: "api", kind: "sha", sha },
    producer: { name: "test", version: "0" },
    inputs: { engines: {}, declaredConfig: {} },
    evidence: [],
    value: { repositories, workspace: { repos, gateways: [], source: "request" }, sections: {} },
  };
  const context = {
    plans: repos.map((repo) => ({ kind: "read", at: { source: `/${repo}`, declared: `/${repo}`, repoId: repo, revision: "HEAD" } })),
    scope: { include: [], exclude: [] },
    selection: () => true,
    preparation: { obtain: (key: string, _deps: unknown, build: (root: string, keep: ReadScope["keep"]) => Promise<unknown>) => build(key, (sources) => [...sources]) },
    signal: undefined,
  };
  const sources = Object.entries(layout.sources ?? { [API_FILE]: API_SOURCE, [STORE_FILE]: STORE_SOURCE }).map(([path, content]) => ({ path, content }));
  const store = fakeCodeGraph(layout.nodes, layout.edges ?? []);
  const perRepo = new Map<string, CodeGraphReader>();
  const opened = new Map<string, CodeGraphReader>();
  let scratches = 0;
  const roots = new Map<string, string>();
  const repoOf = (root: string): string => roots.get(root) ?? ((JSON.parse(root) as { repo?: string }).repo ?? "").replace(/^\//, "");
  const graphFor = (repo: string): CodeGraphReader => {
    const spec = layout.graphs?.[repo];
    if (spec === undefined) return store;
    let found = perRepo.get(repo);
    if (found === undefined) {
      found = fakeCodeGraph(spec.nodes, spec.edges ?? []);
      perRepo.set(repo, found);
    }
    return found;
  };
  const unknown = async (sites: readonly unknown[]) => sites.map(() => ({ status: "unknown", reason: "unresolved", evidence: [] }));
  const importOrigins = { origins: unknown, rootOrigins: unknown, rootBindings: async (sites: readonly unknown[]) => sites.map(() => ({ kind: "unknown" })), receiverMethods: async (sites: readonly unknown[]) => sites.map(() => ({ kind: "unknown" })) } as unknown as ImportOrigins;
  const relations = {
    language: { reads: () => true },
    extract: async (files: readonly { path: string }[]) => ({ relations: [], fields: [], locals: [], memberUses: (layout.memberUses ?? [MEMBER_USE]).filter((use) => files.some((file) => file.path === use.reference.file)) }),
  } as unknown as RelationExtractor;
  const heads = {
    vcs: { exportCommit: async (repo: string, _sha: string, root: string) => (roots.set(root, repo.replace(/^\//, "")), { ok: true as const, value: { files: (layout.repos?.[repo.replace(/^\//, "")] ?? sources.map(({ path }) => path)).map((path) => ({ path, written: true })), skipped: [] } }) },
    reader: { read: async (_root: string, paths: readonly string[]) => sources.filter((source) => paths.includes(source.path)) },
    scratch: { create: async () => `/scratch-${++scratches}`, remove: async () => undefined },
    graph: {
      index: async (root: string, directory: string) => {
        opened.set(directory, graphFor(repoOf(root)));
        return { ok: true, value: { filesNotIndexed: [] } };
      },
      open: (directory: string) => {
        const found = opened.get(directory);
        return found === undefined ? { ok: false, fault: { kind: "stage-failed", detail: "no index opened" } } : { ok: true, value: found };
      },
    },
    digest: { of: () => "d" },
    matcher: { matches: () => true },
    producer: { name: "test", version: "0" },
    ...(layout.holds === undefined ? {} : { holds: layout.holds }),
  };
  const consumer = createConsumerSources({
    operation: {
      withRead: async (_request: unknown, use: (read: unknown, context: unknown) => Promise<{ ok: boolean; value?: unknown }>) => {
        const run = (preparation: unknown) => use({ fact }, { ...context, preparation });
        const result = layout.sharedPreparation ? await withSnapshotPreparation(heads, (preparation) => run(preparation)) : await run(context.preparation);
        return result.ok ? { ok: true, value: { value: result.value } } : result;
      },
    } as never,
    heads: heads as never,
    digest: { of: () => "d" },
    consumerReaders: async () => ({ flow: { follow: () => ({ uses: [], next: [], frontiers: [], calledOnlyWhereWritten: true }) }, origins: { ofBody: async () => [], ofArgument: async () => ({ kind: "omitted" }) } }),
    metadata: { read: async () => ({ classes: [] }) } as never,
    templateFlow: { follow: () => ({ uses: [], next: [], frontiers: [] }) },
    relations,
    engines: {},
    importOrigins: layout.importOrigins ?? (() => importOrigins),
    memberNames: { memberNames: async (file) => layout.syntax[file.path] ?? NOTHING_DECLARED },
    ...(layout.typeAnswer === undefined ? {} : { typeBindings: { of: async () => layout.typeAnswer!, membersOf: async () => ({ members: [], places: [] }) } }),
    callSites: { placed: async () => [] },
    checkerInputs: { resolve: async () => ({ ok: true, value: sha }), filesAt: async () => ({ ok: true, value: { files: [], cuts: [] } }) },
    ...(layout.declaredOutputs === undefined ? {} : { declaredOutputs: () => layout.declaredOutputs }),
  });
  return { withWorkspace: async (use) => { const answered = await consumer.withWorkspace({ repo: { path: "/web", id: "web" } }, use); assert.ok(answered.ok); return answered.value; }, sources: consumer };
}

const GRAPH: readonly FakeNode[] = [fakeNode("Api", "class", API_FILE, 2, 5), fakeNode("Api.getArticle", "method", API_FILE, 4, 4, "getArticle"), fakeNode("Store", "constant", STORE_FILE, 1, 5)];
const CONTAINS: readonly FakeEdge[] = [{ from: "Api", to: "Api.getArticle", kind: "contains" }];
const CALL_SITE: CallSite = { repo: "web", file: API_FILE, line: 4, symbol: "Api.getArticle", transport: "http", target: { status: "complete", value: { method: "GET", path: "/orders" }, evidence: [] } };

const java = (path: string, lines: readonly string[]): [string, string] => [path, `${lines.join("\n")}\n`];
const JAVA_API = "src/Api.java";
const JAVA_STORE = "src/Store.java";
const JAVA_SOURCES = Object.fromEntries([
  java(JAVA_API, ["class Api {", " String getArticle() { return \"\"; }", "}"]),
  java(JAVA_STORE, ["class Store {", " void load() {", "  String value = \"x\";", " }", "}"]),
]);
const JAVA_GRAPH: readonly FakeNode[] = [fakeNode("Api", "class", JAVA_API, 1, 3), fakeNode("Api.getArticle", "method", JAVA_API, 2, 2, "getArticle"), fakeNode("Store", "method", JAVA_STORE, 2, 4, "load")];
const JAVA_MEMBER_USE: MemberUseOrigin = {
  owner: { path: JAVA_STORE, symbol: "Store", line: 1 },
  receiver: { path: JAVA_API, symbol: "Api", line: 1 },
  member: { path: JAVA_API, symbol: "getArticle", line: 2 },
  reference: { file: JAVA_STORE, line: 3, column: 16, name: "api.getArticle", kind: "calls" },
};

const consumerCallers = (bench: ReturnType<typeof readingWorkbench>, repo = "web") =>
  bench.withWorkspace(async (workspace) => {
    const session = await settled(workspace.session(hypothesis("/orders")));
    return session.callers({ repo, file: API_FILE, symbol: "getArticle", line: 4 });
  });

const found = (answer: ConsumerCallers) => (answer.kind === "found" ? answer.callers : []);
const cutsOf = (answer: HypothesisAnswer | undefined) => (answer?.status === "partial" ? answer.cuts : undefined);

async function consequencesOf(bench: ReturnType<typeof readingWorkbench>) {
  const queries = createContractConsequencesQueries({ sources: bench.sources, ofChange: async () => assert.fail("a hypothesis asks no change") });
  const result = await queries.ofHypotheses({ repo: { path: "/web", id: "web" }, hypotheses: [{ method: "GET", path: "/orders", target: "response", property: "total", change: "nullable" }] });
  assert.ok(result.ok, JSON.stringify(result));
  if (result.value.status === "unknown") assert.fail("the answer is unknown");
  return result.value;
}

test("a consumer call the index does not record reaches the contract answer", async () => {
  const bench = readingWorkbench({ nodes: GRAPH, edges: CONTAINS, syntax: { [STORE_FILE]: { ...NOTHING_DECLARED, calls: [WRITTEN_CALL] } }, calls: { web: [CALL_SITE] } });

  assert.deepEqual(await consumerCallers(bench), { kind: "found", callers: [{ file: STORE_FILE, line: 1, at: 3, kind: "call", provenance: "resolved", confidence: 1, proven: true }] });
});

test("a consumer call record the source contradicts is no caller of the contract answer", async () => {
  const bench = readingWorkbench({ nodes: GRAPH, edges: [...CONTAINS, { from: "Store", to: "Api.getArticle", kind: "calls", line: 3, column: 15 }], syntax: { [STORE_FILE]: { ...NOTHING_DECLARED, calls: [] } }, calls: { web: [CALL_SITE] } });

  assert.deepEqual(await consumerCallers(bench), { kind: "found", callers: [] });
});

test("a recovered call stays in the consumer repository that writes it", async () => {
  const bench = readingWorkbench({
    nodes: [...GRAPH, fakeNode("Other", "constant", OTHER_FILE, 1, 5)],
    edges: CONTAINS,
    syntax: { [STORE_FILE]: { ...NOTHING_DECLARED, calls: [WRITTEN_CALL] }, [OTHER_FILE]: { ...NOTHING_DECLARED, calls: [OTHER_CALL] } },
    sources: { [API_FILE]: API_SOURCE, [STORE_FILE]: STORE_SOURCE, [OTHER_FILE]: OTHER_SOURCE },
    memberUses: [MEMBER_USE, OTHER_MEMBER_USE],
    repos: { web: [API_FILE, STORE_FILE], other: [API_FILE, OTHER_FILE] },
    calls: { web: [CALL_SITE], other: [{ ...CALL_SITE, repo: "other" }] },
  });

  const answer = await bench.withWorkspace(async (workspace) => {
    const session = await settled(workspace.session(hypothesis("/orders")));
    return {
      web: found(session.callers({ repo: "web", file: API_FILE, symbol: "getArticle", line: 4 })),
      other: found(session.callers({ repo: "other", file: API_FILE, symbol: "getArticle", line: 4 })),
    };
  });

  assert.deepEqual(answer, {
    web: [{ file: STORE_FILE, line: 1, at: 3, kind: "call", provenance: "resolved", confidence: 1, proven: true }],
    other: [{ file: OTHER_FILE, line: 1, at: 3, kind: "call", provenance: "resolved", confidence: 1, proven: true }],
  });
});

test("a contradicted call record reaches the contract answer as a cut", async () => {
  const bench = readingWorkbench({ nodes: GRAPH, edges: [...CONTAINS, { from: "Store", to: "Api.getArticle", kind: "calls", line: 3, column: 15 }], syntax: { [STORE_FILE]: { ...NOTHING_DECLARED, calls: [] } }, calls: { web: [CALL_SITE] } });
  const cut = { kind: "unresolved-link", at: [`${STORE_FILE}:3 getArticle`, `${API_FILE}::getArticle`], reason: "contradicted", reach: { kind: "call-at", place: `${STORE_FILE}:3 getArticle` } };

  assert.deepEqual(await bench.withWorkspace(async (workspace) => (await settled(workspace.session(hypothesis("/orders")))).cutsAfterWalk()), [cut]);
  const fact = await consequencesOf(bench);
  assert.ok(fact.status === "partial");
  assert.deepEqual(cutsOf(fact.value.answers[0]), [cut]);
});

test("a call record a Java source contradicts is no caller and no member occurrence", async () => {
  const bench = readingWorkbench({ nodes: JAVA_GRAPH, edges: [{ from: "Store", to: "Api.getArticle", kind: "calls", line: 3, column: 15 }], sources: JAVA_SOURCES, memberUses: [JAVA_MEMBER_USE], syntax: { [JAVA_STORE]: { ...NOTHING_DECLARED, calls: [] } }, calls: { web: [{ ...CALL_SITE, file: JAVA_API, symbol: "Api.getArticle", line: 2 }] } });

  const answer = await bench.withWorkspace(async (workspace) => {
    const session = await settled(workspace.session(hypothesis("/orders")));
    return { callers: session.callers({ repo: "web", file: JAVA_API, symbol: "getArticle", line: 2 }), members: session.memberOccurrences({ repo: "web", file: JAVA_API, owner: "Api", member: "getArticle" }) };
  });

  assert.deepEqual(answer, { callers: { kind: "found", callers: [] }, members: { kind: "found", occurrences: [] } });
});

test("a typed binding to an external target drops the false repository caller", async () => {
  const bench = readingWorkbench({
    nodes: GRAPH,
    edges: [...CONTAINS, { from: "Store", to: "Api.getArticle", kind: "calls", line: 3, column: 15 }],
    syntax: { [STORE_FILE]: { ...NOTHING_DECLARED, calls: [WRITTEN_CALL] } },
    calls: { web: [CALL_SITE] },
    typeAnswer: { status: "bound", members: { members: [], places: [] }, bindings: [{ file: STORE_FILE, line: 3, column: 16, name: "getArticle", target: { kind: "external", module: "external-api", name: "getArticle" } }], outputs: [], refused: [], unowned: [] },
    declaredOutputs: [{ kind: "node-modules", at: "", path: "/host/node_modules" }],
  });

  assert.deepEqual(await consumerCallers(bench), { kind: "found", callers: [] });
});

test("a checker that read none of the declared outputs cuts the contract answer", async () => {
  const bench = readingWorkbench({ nodes: GRAPH, edges: CONTAINS, syntax: { [STORE_FILE]: { ...NOTHING_DECLARED, calls: [WRITTEN_CALL] } }, calls: { web: [CALL_SITE] }, typeAnswer: { status: "fault", fault: { kind: "checker-failed", detail: "probe" } }, declaredOutputs: [{ kind: "node-modules", at: "", path: "/host/node_modules" }] });
  const cut = { kind: "build-output", at: ["node_modules"], reason: "checker-failed", reach: { kind: "anything" } };

  assert.deepEqual(await bench.withWorkspace(async (workspace) => (await settled(workspace.session(hypothesis("/orders")))).cutsAfterWalk()), [cut]);
  const fact = await consequencesOf(bench);
  assert.deepEqual(cutsOf(fact.value.answers[0]), [cut]);
  assert.equal(fact.inputs.buildOutputs, undefined);
});

test("a bound checker names the declared build outputs the answer read", async () => {
  const bench = readingWorkbench({ nodes: GRAPH, edges: CONTAINS, syntax: { [STORE_FILE]: { ...NOTHING_DECLARED, calls: [WRITTEN_CALL] } }, calls: { web: [CALL_SITE] }, typeAnswer: { status: "bound", members: { members: [], places: [] }, bindings: [], outputs: [{ kind: "node-modules", at: "", verified: true, digest: "index" }], refused: [], unowned: [] }, declaredOutputs: [{ kind: "node-modules", at: "", path: "/host/node_modules" }] });

  const fact = await consequencesOf(bench);

  assert.deepEqual(fact.inputs.buildOutputs, [{ kind: "node-modules", at: "", verified: true, digest: "index" }]);
  assert.equal(cutsOf(fact.value.answers[0]), undefined);
});

test("a recovered occurrence keeps the order of the index's occurrences", async () => {
  const bench = readingWorkbench({
    nodes: [...GRAPH, fakeNode("later", "function", "src/z.ts", 1, 2)],
    edges: [...CONTAINS, { from: "later", to: "Api.getArticle", kind: "calls", line: 2 }],
    syntax: { [STORE_FILE]: { ...NOTHING_DECLARED, calls: [WRITTEN_CALL] } },
    calls: { web: [CALL_SITE] },
  });

  assert.deepEqual(found(await consumerCallers(bench)).map(({ file }) => file), [STORE_FILE, "src/z.ts"]);
});

test("a contradicted record the operation's walk never reaches is no cut", async () => {
  const features = Array.from({ length: 24 }, (_, index) => `src/features/feature${index}.ts`);
  const nodes = [...GRAPH, fakeNode("helper", "function", STORE_FILE, 1, 1), ...features.map((path, index) => fakeNode(`feature${index}`, "function", path, 1, 1))];
  const edges = [...CONTAINS, ...features.map((_, index) => ({ from: `feature${index}`, to: "helper", kind: "calls", line: 1, column: 0 }))];
  const syntax = { [STORE_FILE]: { ...NOTHING_DECLARED, calls: [WRITTEN_CALL] }, ...Object.fromEntries(features.map((path) => [path, { ...NOTHING_DECLARED, calls: [] }])) };
  const sources = { [API_FILE]: API_SOURCE, [STORE_FILE]: STORE_SOURCE, ...Object.fromEntries(features.map((path) => [path, "export function feature() { return 1; }\n"])) };
  const bench = readingWorkbench({ nodes, edges, syntax, sources, calls: { web: [CALL_SITE] } });

  const fact = await consequencesOf(bench);

  assert.equal(fact.status, "complete");
  assert.equal(cutsOf(fact.value.answers[0]), undefined);
});

test("a contradicted record of a repository the operation does not reach is no cut for it", async () => {
  const otherFile = "src/other.ts";
  const bench = readingWorkbench({
    nodes: [...GRAPH, fakeNode("otherFeature", "function", otherFile, 1, 1)],
    edges: [...CONTAINS, { from: "otherFeature", to: "Api.getArticle", kind: "calls", line: 1, column: 0 }],
    syntax: { [STORE_FILE]: { ...NOTHING_DECLARED, calls: [WRITTEN_CALL] }, [otherFile]: { ...NOTHING_DECLARED, calls: [] } },
    sources: { [API_FILE]: API_SOURCE, [STORE_FILE]: STORE_SOURCE, [otherFile]: "export function otherFeature() { return 1; }\n" },
    repos: { web: [API_FILE, STORE_FILE], mobile: [API_FILE, otherFile] },
    calls: { web: [CALL_SITE], mobile: [{ ...CALL_SITE, repo: "mobile", target: { status: "complete", value: { method: "GET", path: "/items" }, evidence: [] } }] },
  });

  const answer = await bench.withWorkspace(async (workspace) => {
    const items = await settled(workspace.session(hypothesis("/items")));
    const orders = await settled(workspace.session(hypothesis("/orders")));
    return { items: items.cutsAfterWalk(), orders: orders.cutsAfterWalk() };
  });

  assert.deepEqual(answer.items.map(({ reason }) => reason), ["contradicted"]);
  assert.deepEqual(answer.orders, []);
});

test("a frontier is keyed by repository even when two repositories share a file path", async () => {
  const shared = "src/feature.ts";
  const other = "src/other.ts";
  const callSite = (repo: string, file: string, symbol: string): CallSite => ({ repo, file, line: 1, symbol, transport: "http", target: { status: "complete", value: { method: "GET", path: "/orders" }, evidence: [] } });
  const bench = readingWorkbench({
    nodes: [],
    graphs: {
      alpha: { nodes: [fakeNode("alphaLoader", "function", shared, 1, 1), fakeNode("alphaFeature", "function", shared, 2, 2), fakeNode("helper", "function", "src/helper.ts", 1, 1)], edges: [{ from: "alphaFeature", to: "helper", kind: "calls", line: 2, column: 0 }] },
      beta: { nodes: [fakeNode("betaLoader", "function", other, 1, 1), fakeNode("betaFeature", "function", shared, 3, 3), fakeNode("helper", "function", "src/helper.ts", 1, 1)], edges: [{ from: "betaFeature", to: "helper", kind: "calls", line: 3, column: 0 }] },
    },
    syntax: { [shared]: { ...NOTHING_DECLARED, calls: [] } },
    sources: { [shared]: "export function feature() { return 1; }\n", [other]: "export function loader() { return 1; }\n" },
    repos: { alpha: [shared], beta: [shared, other] },
    calls: { alpha: [callSite("alpha", shared, "alphaLoader")], beta: [callSite("beta", other, "betaLoader")] },
  });

  const cuts = await bench.withWorkspace(async (workspace) => (await settled(workspace.session(hypothesis("/orders")))).cutsAfterWalk());

  assert.deepEqual(cuts.map(({ at }) => at[0]), [`${shared}:2 helper`]);
});

test("a record whose target only shares a frontier declaration's name is no cut", async () => {
  const other = "src/other.ts";
  const feature = "src/feature.ts";
  const getCall: CallSite = { repo: "web", file: API_FILE, line: 4, symbol: "Api.get", transport: "http", target: { status: "complete", value: { method: "GET", path: "/orders" }, evidence: [] } };
  const bench = readingWorkbench({
    nodes: [...GRAPH, fakeNode("Api.get", "method", API_FILE, 4, 4, "get"), fakeNode("Other", "class", other, 1, 4), fakeNode("Other.get", "method", other, 2, 3, "get"), fakeNode("feature", "function", feature, 1, 2)],
    edges: [...CONTAINS, { from: "Other", to: "Other.get", kind: "contains" }, { from: "feature", to: "Other.get", kind: "calls", line: 2, column: 0 }],
    syntax: { [feature]: { ...NOTHING_DECLARED, calls: [] } },
    sources: { [API_FILE]: API_SOURCE, [STORE_FILE]: STORE_SOURCE, [other]: "export class Other { get() { return 1; } }\n", [feature]: "export function feature() { return 1; }\n" },
    calls: { web: [getCall] },
  });

  assert.deepEqual(await bench.withWorkspace(async (workspace) => (await settled(workspace.session(hypothesis("/orders")))).cutsAfterWalk()), []);
});

test("consumer sources uses the shared preparation's source hold until the workspace read ends", async () => {
  for (const throws of [false, true]) {
    const owners = new WeakMap<SourceFile, ParseHold>();
    const created: ParseHold[] = [];
    const released: ParseHold[] = [];
    const observed: { owner: ParseHold | undefined; hold: ParseHold | undefined; open: boolean | undefined }[] = [];
    const holds: ParseHolds = {
      open() {
        let open = true;
        const hold: ParseHold = {
          keep: (files) => files.map((file) => { const kept = { ...file }; owners.set(kept, hold); return kept; }),
          open: () => open,
          release: () => { released.push(hold); open = false; },
        };
        created.push(hold);
        return hold;
      },
    };
    const unknown = async (sites: readonly unknown[]) => sites.map(() => ({ status: "unknown", reason: "unresolved", evidence: [] }));
    const importOrigins: ImportOriginsReader = (files, _paths, _facts, hold) => {
      observed.push({ owner: owners.get(files[0]!), hold, open: hold?.open() });
      return { origins: unknown, rootOrigins: unknown, rootBindings: async (sites: readonly unknown[]) => sites.map(() => ({ kind: "unknown" })), receiverMethods: async (sites: readonly unknown[]) => sites.map(() => ({ kind: "unknown" })) } as unknown as ImportOrigins;
    };
    const bench = readingWorkbench({ nodes: GRAPH, edges: CONTAINS, syntax: { [STORE_FILE]: { ...NOTHING_DECLARED, calls: [WRITTEN_CALL] } }, calls: { web: [CALL_SITE] }, holds, sharedPreparation: true, importOrigins });
    const run = () => bench.withWorkspace(async (workspace) => {
      await settled(workspace.session(hypothesis("/orders")));
      await settled(workspace.session(hypothesis("/items")));
      assert.equal(observed.length, 1);
      const owner = observed[0]!.owner;
      assert.ok(owner);
      assert.notEqual(observed[0]!.hold, undefined);
      assert.equal(observed[0]!.hold, owner);
      assert.equal(observed[0]!.open, true);
      assert.equal(owner.open(), true);
      assert.ok(created.some((hold) => hold !== owner));
      assert.equal(released.includes(owner), false);
      if (throws) throw new RangeError("stop");
    });
    if (throws) await assert.rejects(run, RangeError);
    else await run();
    const owner = observed[0]!.owner;
    assert.ok(owner);
    assert.equal(owner.open(), false);
    for (const hold of created) assert.equal(released.filter((entry) => entry === hold).length, 1);
    assert.equal(released.at(-1), owner);
  }
});
