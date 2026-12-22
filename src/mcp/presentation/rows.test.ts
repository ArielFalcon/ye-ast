import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { Entrypoint } from "../../core/domain/entrypoints/entrypoint.ts";
import type { Cut, Finding } from "../../core/domain/shared/fact.ts";
import type { ReachedEntrypoint } from "../../core/domain/impact/impact-fact.ts";
import { sections } from "./families/impact.ts";
import { plainText } from "./file-names.ts";
import type { Row } from "./model.ts";
import { declarationRow, cutSection, entrypointRow, entrypointRows, callSiteRow, linkRow, STATED_BY_HOLDER, STATED_BY_KNOWN } from "./rows.ts";

test("overloads, moves and repositories give different declaration keys; the same declaration gives the same key", () => {
  const outline = { kind: "method", name: "save", line: 10, endLine: 12 };
  const keys = [
    declarationRow("A.java", outline).key,
    declarationRow("A.java", { ...outline, line: 20, endLine: 22 }).key,
    declarationRow("B.java", outline).key,
    declarationRow("A.java", outline, "other").key,
    declarationRow("A.java", { ...outline, name: "load" }).key,
  ];
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(declarationRow("A.java", { ...outline, endLine: 99 }).key, keys[0]);
});

test("a declaration row carries its place, kind label, qualifiers and contained declarations", () => {
  const impacted = { file: "A.ts", symbol: "run", kind: "method", line: 4, endLine: 9, depth: 2, confidence: 0.5, fanIn: 3, via: { file: "B.ts", symbol: "b", basis: "call", derivation: "name-match" } } as const;
  assert.deepEqual(declarationRow("A.ts", impacted, "app"), {
    key: ["app", "A.ts", "4", "run"].join("\0"),
    place: { repo: "app", path: "A.ts", line: 4, endLine: 9 },
    label: "run [method]",
    qualifiers: [{ name: "depth", value: "2" }, { name: "confidence", value: "0.5" }, { name: "name match" }, { name: "fan-in", value: "3" }],
  });
  const outline = declarationRow("C.ts", { kind: "class", name: "C", line: 1, endLine: 8, children: [{ kind: "method", name: "m", line: 2, endLine: 3 }] });
  assert.deepEqual(outline.children?.map((child) => [child.label, child.place?.path, child.place?.line]), [["m [method]", "C.ts", 2]]);
});

test("cuts are one row each, the cause that cut most first, with the places as children", () => {
  const cut = (kind: Cut["kind"], reason: string, at: string[]): Cut => ({ kind, at, reason, reach: { kind: "anything" } }) as Cut;
  const section = cutSection([cut("hub", "hub", ["h1"]), cut("unresolved-link", "x", ["a:1"]), cut("unresolved-link", "x", ["b:2"])]);
  assert.equal(section.role, "completeness");
  assert.deepEqual(section.rows.map((row) => row.label), ["unresolved-link x", "unresolved-link x", "hub"]);
  assert.equal(new Set(section.rows.map((row) => row.key)).size, 3);
  assert.deepEqual(section.rows[0]!.children?.map(({ place, label }) => ({ place, label })), [{ place: { path: "a", line: 1 }, label: "" }]);
});

test("a cut place names its file once: a name loses the package the folders of its file spell, and no other text does", () => {
  const at = ["src/main/java/org/shop/orders/Orders.java::org.shop.orders.Orders.find", "src/main/java/org/shop/orders/Orders.java:43 org.shop.orders.OrdersBuilder.id", "src/main/java/org/shop/orders/Orders.java:44 org.shop.Money.of", "src/app/api.ts::app.handle", "module:head:src/app/main.ts", "not a place"];
  const [row] = cutSection([{ kind: "unresolved-link", at, reason: "dispatch", reach: { kind: "anything" } } as Cut], "cuts", "cuts", [], "shop").rows;
  assert.deepEqual(row!.children?.map(({ label }) => label), [
    [{ repo: "shop", path: "src/main/java/org/shop/orders/Orders.java" }, "::Orders.find"],
    "OrdersBuilder.id", "org.shop.Money.of",
    [{ repo: "shop", path: "src/app/api.ts" }, "::app.handle"],
    ["module:head:", { repo: "shop", path: "src/app/main.ts" }],
    "not a place",
  ]);
});

test("a finding and the same entrypoint reached from a change share one key, and the key never holds a position", () => {
  const handler = { path: "src/A.java", symbol: "A.get", line: 7, endLine: 20 };
  const finding = entrypointRow({ status: "complete", evidence: [], value: { kind: "http-route", name: "GET /a", method: "GET", path: "/a", handler, basePath: { status: "unknown", reason: "unresolved", evidence: [] } } });
  const reached: ReachedEntrypoint = { kind: "http-route", name: "GET /a", handler, depth: 2, confidence: 0.5, seeds: [0] };
  const row = entrypointRow(reached);
  assert.equal(row.key, finding.key);
  assert.deepEqual(row.place, { path: "src/A.java", line: 7, endLine: 20 });
  assert.deepEqual(row.qualifiers, [{ name: "depth", value: "2" }, { name: "origins", value: "#0" }, { name: "confidence", value: "0.5" }]);
  assert.notEqual(entrypointRow({ ...reached, handler: { ...handler, line: 30 } }).key, row.key);
  assert.notEqual(entrypointRow(reached, "other").key, row.key);
  assert.equal(entrypointRow(reached, "other").place?.repo, "other");
});

test("an unknown entrypoint is counted only when a known one of its handler and kind, or the row of the type that holds it, states what it says", () => {
  const at = (line: number, endLine: number, path = "src/A.java") => ({ path, line, endLine });
  const unknown = (symbol: string, place: ReturnType<typeof at>, candidate?: "http-route" | "job"): Extract<Finding<Entrypoint>, { status: "unknown" }> => ({ status: "unknown", reason: "no-extractor", evidence: [place], subject: { symbol, ...(candidate === undefined ? {} : { candidate }) } });
  const job = (symbol: string, place: ReturnType<typeof at>): Finding<Entrypoint> => ({ status: "complete", evidence: [], value: { kind: "job", name: "nightly", trigger: { attribute: "cron", value: "0" }, handler: { ...place, symbol } } as never });
  const counted = (rows: readonly Row[]) => rows.flatMap((row, index) => row.counted === undefined ? [] : [[index, row.counted.as]]);
  assert.deepEqual(counted(entrypointRows([
    job("A.run", at(10, 20)), unknown("A.run", at(11, 11), "job"),
    unknown("A.run", at(10, 20), "http-route"), unknown("A.run", at(10, 20)), unknown("A.stop", at(30, 40), "job"), unknown("A.run", at(50, 60), "job"), unknown("A.run", at(10, 20, "src/B.java"), "job"),
  ])), [[1, STATED_BY_KNOWN]]);

  const cause = unknown("A", at(1, 99)), other = unknown("A", at(1, 99), "job");
  const reached = (symbol: string, place: ReturnType<typeof at>, ...observations: (typeof cause)[]) => ({ kind: "unknown", observations, handler: { ...place, symbol }, depth: 1, confidence: 1, seeds: [] }) as unknown as ReachedEntrypoint;
  const known = { kind: "job", name: "nightly", handler: { ...at(10, 20), symbol: "A.run" }, depth: 1, confidence: 1, seeds: [] } as ReachedEntrypoint;
  const lists: ReachedEntrypoint[] = [reached("run", at(10, 20), cause), reached("A", at(1, 99), cause), reached("stop", at(30, 40), cause, other), known, reached("run", at(10, 20), other), reached("run", at(10, 20, "src/B.java"), cause), reached("Outer", at(1, 99, "src/B.java"), other)];
  const mapped = sections({ seeds: [], symbols: [], entrypoints: lists, cost: { expansionsUsed: 0 } });
  assert.deepEqual(counted(mapped.find((section) => section.id === "value.entrypoints")!.rows), [[0, STATED_BY_HOLDER], [4, STATED_BY_KNOWN]]);
  const typeJob = { ...known, handler: { ...at(1, 99), symbol: "A" } };
  assert.deepEqual(counted(entrypointRows([typeJob, reached("A", at(1, 99), other), reached("run", at(10, 20), other)])), [[1, STATED_BY_KNOWN]], "a type that is only counted states nothing for its members");
});

test("an origin names its seed, with the place where another seed has the same symbol", () => {
  const seed = (file: string, symbol: string) => ({ file, symbol, line: 4, basis: "requested" as const });
  const seeds = [seed("src/a.ts", "find"), seed("src/b.ts", "find"), seed("src/a.ts", "save")];
  const row = entrypointRow({ kind: "job", name: "j", handler: { path: "src/H.java", symbol: "H.run", line: 7 }, depth: 1, confidence: 1, seeds: [1, 2] }, "other", { seeds });
  assert.deepEqual(row.qualifiers?.find(({ name }) => name === "origins")?.value, ["find", " ", { repo: "other", path: "src/b.ts", line: 4 }, ", ", "save"]);
  assert.equal(row.evidence, undefined);
});

test("a reached unknown entrypoint keeps each distinct observation as a child, and a UI route its declaration as a qualifier", () => {
  const observation = { status: "unknown", reason: "no-extractor", evidence: [{ path: "src/W.java", line: 3 }] } as const;
  const unknown = entrypointRow({ kind: "unknown", handler: { path: "src/W.java", symbol: "W.run", line: 3 }, depth: 1, confidence: 1, seeds: [], observations: [observation, observation] });
  assert.deepEqual(unknown.children?.map((child) => child.label), ["no-extractor"]);
  const at = (line: number, endLine: number) => ({ path: "src/W.java", line, endLine });
  const causes = [{ ...observation, evidence: [{ ...at(3, 9), via: "lib.Api" }, { ...at(5, 6), via: "lib.Api" }], subject: { symbol: "W", raisedBy: "lib.Api" } }, { ...observation, evidence: [at(4, 4)], subject: { candidate: "http-route", symbol: "W.other", raisedBy: "Api" } }] as const;
  const held = entrypointRow({ kind: "unknown", handler: { ...at(3, 9), symbol: "W" }, depth: 1, confidence: 1, seeds: [], observations: causes });
  assert.deepEqual(held.children?.map(({ place, label, evidence }) => ({ place, label, evidence })), [
    { place: undefined, label: "no-extractor (raised by lib.Api)", evidence: [at(5, 6)] },
    { place: at(4, 4), label: "no-extractor for http-route W.other (raised by Api)", evidence: undefined },
  ], "a cause says only what the row of its declaration does not");
  const ui = entrypointRow({ kind: "ui-route", name: "/x", handler: { path: "src/X.ts", symbol: "X", line: 1 }, depth: 0, confidence: 1, seeds: [], declaredAt: { path: "src/r.ts", line: 9 } });
  assert.deepEqual(ui.qualifiers?.at(-1), { name: "at", value: [{ path: "src/r.ts", line: 9 }] });
});

test("route rows retain resolvers, leave guards and declared access rules", () => {
  const ui = entrypointRow({ status: "complete", evidence: [], value: { kind: "ui-route", name: "/orders", path: "/orders", component: "unknown", guards: [], resolvers: [{ name: "order", path: "order.ts" }], exitGuards: [{ name: "leave", external: true }] } });
  assert.deepEqual(ui.children?.map((row) => [row.label, row.place?.path]), [["resolver order", "order.ts"], ["leave guard leave", undefined]]);
  const http = entrypointRow({ status: "complete", evidence: [], value: { kind: "http-route", name: "GET /a", method: "GET", path: "/a", handler: { path: "A.java", symbol: "A.get", line: 1 }, basePath: { status: "unknown", reason: "unresolved", evidence: [] }, access: { read: ["handler-annotations"], unread: ["request-filters"], rules: [{ annotation: "security.Rule", on: "method", values: "unread" }] } } });
  assert.deepEqual(http.children?.map((row) => row.label), ["@Rule(values not read) on method"]);
});

test("cut rows retain explicit bounds including zero in both modes", async () => {
  const { write } = await import("./writer.ts");
  const presentation = {
    status: [], snapshots: [], sections: [cutSection([
      { kind: "depth", reason: "depth", at: ["a.ts::a"], limit: 0, reach: { kind: "anything" } },
      { kind: "hub", reason: "hub", at: ["b.ts::b"], limit: 3, reach: { kind: "anything" } },
    ])],
  };
  for (const mode of ["summary", "details"] as const) {
    const text = write(presentation, mode).text;
    assert.match(text, /depth \(limit 0\)/);
    assert.match(text, /hub \(limit 3\)/);
  }
});

test("cut causes keep their summary counts and share their evidence in details", async () => {
  const { write } = await import("./writer.ts");
  const cause = ["src/my app/a.ts:4 function-value", "src/my app/a.ts:8 function-value"];
  const cuts: Cut[] = ["src/c.ts:2 run", "src/c.ts:6 stop"].map((at) => ({ kind: "unresolved-link", at: [at], reason: "dispatch", cause, reach: { kind: "anything" } }));
  const presentation = { status: [], snapshots: [], sections: [cutSection(cuts)] };
  assert.match(write(presentation, "summary").text, /2 function-value in 1 file/);
  const details = write(presentation, "details").text;
  assert.equal(details.split("src/my app/a.ts").length - 1, 1);
  assert.match(details, /4,8 via function-value/);
});

test("call-site rows retain the precise call column", async () => {
  const { write } = await import("./writer.ts");
  const from = { repo: "web", file: "src/client.ts", line: 15, column: 9, symbol: "load" };
  const link = { id: "link", from, to: { repo: "api", kind: "http-route", name: "GET /x", handler: { path: "Controller.java", line: 3, symbol: "get" } }, transport: "http", basis: "exact", confidence: 1 } as const;
  const unresolved = { path: "src/client.ts", line: 15, column: 11, symbol: "load", transport: "http", reason: "unresolved", evidence: [] } as const;
  const rows = [linkRow(link), callSiteRow(unresolved, "web")];
  const text = write({ status: [], snapshots: [], sections: [{ id: "value", title: "calls", role: "answer", layout: "list", rows }] }, "details").text;
  assert.match(text, /src\/client\.ts:15:9/);
  assert.match(text, /:15:11/);
});

test("propagated evidence preserves distinct columns for links and unlinked calls", async () => {
  const { write } = await import("./writer.ts");
  const from = { repo: "web", file: "src/client.ts", line: 15, symbol: "load" };
  const propagatedThrough = [{ kind: "body" as const, file: "src/chain.ts", line: 9, column: 4 }, { kind: "body" as const, file: "src/chain.ts", line: 9, column: 17 }];
  const link = { id: "link", from, to: { repo: "api", kind: "http-route", name: "GET /x", handler: { path: "Controller.java", line: 3, symbol: "get" } }, transport: "http", basis: "exact", confidence: 1, propagatedThrough } as const;
  const unlinked = { from, transport: "http", outcome: "unmatched", name: "/x", propagatedThrough } as const;
  for (const row of [linkRow(link), callSiteRow(unlinked)]) {
    const text = write({ status: [], snapshots: [], sections: [{ id: "value", title: "calls", role: "answer", layout: "list", rows: [row] }] }, "details").text;
    assert.match(text, /src\/chain\.ts:9:4,9:17 via body/);
  }
});

test("the signature stands in the place of the name, its owner kept, and is no part of a key", () => {
  const signed = (symbol: string, signature: string) => declarationRow("A.java", { file: "A.java", symbol, line: 3, basis: "requested", signature }).signature?.label;
  assert.equal(signed("save", "public Order save(Order order)"), "public Order save(Order order)");
  assert.equal(signed("Orders.save", "public Order save(Order order)"), "public Order Orders.save(Order order)");
  assert.equal(signed("Shop.Orders.of", "static <T extends Order> Orders of(T first)"), "static <T extends Order> Orders Shop.Orders.of(T first)");
  assert.equal(signed("Orders.Orders", "public Orders(Orders other)"), "public Orders.Orders(Orders other)");
  assert.equal(signed("Shop.Box", "public Box<T extends Box> extends Base"), "public Shop.Box<T extends Box> extends Base");
  assert.equal(signed("Shop.Box", "public Box extends BaseBox"), "public Shop.Box extends BaseBox");
  assert.equal(signed("Orders.item", "public List<item> item(int at)"), "public List<item> Orders.item(int at)");
  assert.equal(signed("Orders.[Symbol.iterator]", "[Symbol.iterator](): Iterator<Order>"), "Orders.[Symbol.iterator]: [Symbol.iterator](): Iterator<Order>");
  assert.equal(signed("default", "load(id: string): Order"), "default: load(id: string): Order");
  const method = { kind: "method", name: "save", line: 10, endLine: 12 };
  const row = declarationRow("A.java", { ...method, signature: "save(int id)" });
  assert.equal(row.label, "save [method]");
  assert.equal(row.signature?.label, "save(int id) [method]");
  assert.equal(row.key, declarationRow("A.java", method).key);
});

test("the contract that names a callback or a listener is a qualified name, and no route is one", () => {
  const named = (kind: string, name: string) => entrypointRow({ kind, name, handler: { path: "src/A.java", symbol: "A.run", line: 7 }, depth: 1, confidence: 1, seeds: [] } as never).label;
  const qualified = (label: ReturnType<typeof named>) => typeof label === "string" ? [] : label.filter((part) => typeof part !== "string");
  assert.equal(plainText(named("listener", "event org.boot.context.Started")), "listener event org.boot.context.Started -> A.run");
  assert.deepEqual(qualified(named("callback", "org.data.domain.AuditorAware.getCurrentAuditor")), [{ qualified: "org.data.domain.AuditorAware.getCurrentAuditor" }]);
  assert.deepEqual(qualified(named("listener", "event org.boot.context.Started")), [{ qualified: "org.boot.context.Started" }]);
  for (const [kind, name] of [["http-route", "GET /files/org.data.domain.Report"], ["ui-route", "/org.data.domain.Report"], ["job", "Jobs.nightly"]] as const) assert.equal(named(kind, name), `${kind} ${name} -> A.run`);
});

test("the handler of an entrypoint carries its signature whether the entrypoint was found or reached", () => {
  const handler = { path: "src/A.java", symbol: "A.get", line: 7, signature: "public Dto get(int id)" };
  const found = entrypointRow({ status: "complete", evidence: [], value: { kind: "http-route", name: "GET /a", method: "GET", path: "/a", handler, basePath: { status: "unknown", reason: "unresolved", evidence: [] } } });
  const reached = entrypointRow({ kind: "http-route", name: "GET /a", handler, depth: 2, confidence: 1, seeds: [] });
  for (const row of [found, reached]) {
    assert.equal(row.label, "http-route GET /a -> A.get");
    assert.deepEqual(row.signature, { text: "public Dto get(int id)", names: "A.get", label: "http-route GET /a -> public Dto A.get(int id)" });
  }
});
