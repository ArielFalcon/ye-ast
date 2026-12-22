import assert from "node:assert/strict";
import test from "node:test";
import { fakeCodeGraph, fakeNode } from "../navigation/fake-code-graph.testing.ts";
import { walkTrace, type TraceWalkInput } from "./trace-walk.ts";
import type { CallBinding } from "../navigation/call-binding.ts";
import type { ModelDeclaration } from "../navigation/declaration-model.ts";

const use = "src/main/java/p/Use.java";
const port = "src/main/java/p/Port.java";

test("an outside receiver leaves by the closed world or by its name closure, and otherwise stays a cut", async () => {
  const store = fakeCodeGraph([fakeNode("run", "method", use, 1, 12), fakeNode("Shelf", "class", port, 1, 12), fakeNode("Shelf.get", "method", port, 4, 4, "get")], [{ from: "Shelf", to: "Shelf.get", kind: "contains" }], [
    { from: "run", file: use, name: "map.get", kind: "calls", line: 3, column: 4 },
    { from: "run", file: use, name: "task.run", kind: "calls", line: 4, column: 4 },
    { from: "run", file: use, name: "Paths.get", kind: "calls", line: 5, column: 4 },
  ]);
  const run = store.symbolsInFiles([use])[0]!;
  const get = store.symbolsInFiles([port]).find(({ id }) => id === "Shelf.get")!;
  const references = store.unresolvedReferences([use]);
  let runs = false;
  let open = false;
  let functionValue = false;
  let replaced = false;
  let namesakes: typeof get[] = [];
  const input = {
    store, unresolvedIn: () => [],
    origins: { replacedRoots: async () => ({ paths: [], globalObjects: new Set(), packages: new Set(replaced ? ["java.util", "java.lang"] : []) }), dispatchTargets: async () => [{ kind: "unknown" }] },
    targets: { verdictsOf: async () => [] },
    bindings: {
      bindCalls: async (calls: readonly { reference: { name: string } }[]) => calls.map((call) => ({ kind: "declared", member: call.reference.name.split(".").at(-1), form: "member", call })),
      boundCalls: async () => [], namedDeclarations: (name: string) => name === "get" ? [get] : namesakes, mayRunUnder: async () => runs,
      settleDeclared: () => ({ kind: "unbound", form: "member", candidates: [get], attributed: [], cause: "unproven" }),
      receiverMethods: async (sites: readonly { line: number }[]) => sites.map(({ line }) => line === 3 ? { kind: "outside", type: "java.util.Map", module: "java.util", noFunctionValue: true } : line === 4 ? { kind: "outside", type: "java.lang.Runnable", module: "java.lang" } : { kind: "outside", type: "java.nio.file.Paths", module: "java.nio.file", exact: true }),
    },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { callsOf: async (node: typeof run) => ({ edges: [], references: node.id === run.id ? references : [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: [], deferredPlaces: new Set<string>() }), ownedIn: async () => new Map() },
    inScope: () => true, memberDeclarations: async () => open ? new Map([["get", [port]], ["run", [port]]]) : new Map(),
    syntaxOf: async (file: string) => ({ callables: open && file === port ? [{ name: "get", start: 4, nameLine: 4 }, { name: "get", start: 9, nameLine: 9 }] : [], functionValueCalls: functionValue && file === use ? [{ line: 3, receiver: "map", member: "get" }, { line: 4, receiver: "task", member: "run" }] : [] }), budget: {},
  } as unknown as TraceWalkInput;
  const read = async () => {
    const result = await walkTrace([run], input);
    assert.notEqual(result, "aborted");
    if (result === "aborted") throw new Error("aborted");
    assert.ok(result.cuts.every((cut) => cut.subReason === "receiver-outside"));
    return result;
  };
  const task = { kind: "import", module: "java.lang", name: "task.run" };
  const first = await read();
  assert.deepEqual(first.roots[0]!.external, [{ kind: "import", module: "java.util", name: "map.get" }, task, { kind: "import", module: "java.nio.file", name: "Paths.get" }]);
  assert.deepEqual(first.cuts, []);
  runs = true;
  const overrides = await read();
  assert.deepEqual(overrides.roots[0]!.external, [task, { kind: "import", module: "java.nio.file", name: "Paths.get" }]);
  assert.deepEqual(overrides.cuts.map(({ at }) => at), [[`${use}:3 map.get`, `${port}::Shelf.get`]]);
  runs = false; namesakes = [get];
  assert.deepEqual((await read()).cuts.map(({ at }) => at), [[`${use}:4 task.run`]]);
  namesakes = []; open = true;
  assert.deepEqual((await read()).cuts.map(({ at }) => at), [[`${use}:3 map.get`, `${port}::Shelf.get`], [`${use}:4 task.run`]]);
  open = false; functionValue = true;
  assert.deepEqual((await read()).cuts.map(({ at }) => at), [[`${use}:3 map.get`, `${use}::map`], [`${use}:4 task.run`, `${use}::task`]]);
  functionValue = false; replaced = true;
  assert.deepEqual((await read()).cuts.map(({ at }) => at), [[`${use}:3 map.get`], [`${use}:4 task.run`]]);
});

test("an outside resolved call becomes a leaf and an outside method reference is not executed", async () => {
  const store = fakeCodeGraph([fakeNode("run", "method", use, 1, 12), fakeNode("get", "method", port, 4, 4, "get")], []);
  const run = store.symbolsInFiles([use])[0]!;
  const get = store.symbolsInFiles([port])[0]!;
  const edge = { source: run.id, target: get.id, kind: "calls" as const, line: 3, column: 4 };
  const reference = { from: run.id, file: use, name: "Paths.get", kind: "references", line: 4, column: 4, candidates: [] };
  const outside = { kind: "outside", type: "java.nio.file.Paths", module: "java.nio.file", exact: true };
  const reads: number[] = [];
  let virtualReference = false;
  let functionReceiver = false;
  const input = {
    store, unresolvedIn: () => [],
    origins: { replacedRoots: async () => ({ paths: [], globalObjects: new Set(), packages: new Set() }), dispatchTargets: async () => [{ kind: "unknown" }] },
    targets: { verdictsOf: async () => [{ kind: "keep" }] },
    bindings: { bindCalls: async (calls: readonly unknown[]) => calls.map((call) => ({ kind: "declared", member: "get", form: "member", call })), boundCalls: async () => [], namedDeclarations: () => [get], mayRunUnder: async () => false, receiverMethods: async (sites: readonly { line: number }[]) => sites.map(({ line }) => (reads.push(line), line === 3 && functionReceiver ? { kind: "outside", type: "java.util.Map", module: "java.util", noFunctionValue: true } : line === 4 && virtualReference ? { kind: "outside", type: "java.nio.file.Paths", module: "java.nio.file" } : outside)) },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { callsOf: async (node: typeof run) => ({ edges: node.id === run.id ? [{ edge, target: get }] : [], references: [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: node.id === run.id ? [reference] : [], deferredPlaces: new Set<string>() }), ownedIn: async () => new Map(functionReceiver ? [[run.id, [{ line: 3, column: 5, name: "callback.get", kind: "calls" }]]] : []) },
    inScope: () => true, memberDeclarations: async () => new Map(), syntaxOf: async () => ({ callables: [], functionValueCalls: functionReceiver ? [{ line: 3, receiver: "callback", member: "get" }] : [] }), budget: {},
  } as unknown as TraceWalkInput;
  const result = await walkTrace([run], input);
  assert.notEqual(result, "aborted");
  if (result === "aborted") return;
  assert.deepEqual(result.roots[0]!.external, [{ kind: "import", module: "java.nio.file", name: "get" }]);
  assert.deepEqual(result.roots[0]!.children, []);
  assert.deepEqual(result.cuts, []);
  assert.deepEqual(reads.sort(), [3, 4]);
  virtualReference = true;
  const unsettled = await walkTrace([run], input);
  assert.notEqual(unsettled, "aborted");
  if (unsettled === "aborted") return;
  assert.deepEqual(unsettled.cuts.map(({ at }) => at[0]), [`${use}:4 Paths.get`]);
  functionReceiver = true;
  const held = await walkTrace([run], input);
  assert.notEqual(held, "aborted");
  if (held === "aborted") return;
  assert.deepEqual(held.roots[0]!.external, []);
  assert.ok(held.cuts.some(({ at }) => at[0] === `${use}:3 callback.get`));
});

test("an indexed name match reads its outside receiver and keeps the written spelling", async () => {
  const store = fakeCodeGraph([fakeNode("run", "method", use, 1, 12), fakeNode("Shelf", "class", port, 1, 6), fakeNode("get", "method", port, 4, 4, "get")], [{ from: "Shelf", to: "get", kind: "contains" }]);
  const run = store.symbolsInFiles([use])[0]!;
  const target = store.symbolsInFiles([port]).find(({ id }) => id === "get")!;
  const edge = { source: run.id, target: target.id, kind: "calls" as const, line: 3, column: 4 };
  let functionValue = false;
  const input = {
    store, unresolvedIn: () => [],
    origins: { replacedRoots: async () => ({ paths: [], globalObjects: new Set(), packages: new Set() }), dispatchTargets: async () => [{ kind: "unknown" }] },
    targets: { verdictsOf: async () => [{ kind: "keep", receiver: "map", derivation: "name-match" }], binder: { receiverOf: async () => ({ link: "none" }) } },
    bindings: { ofReceiver: async () => ({ kind: "receiver", proof: { link: "none" }, candidates: [target], attributed: [] }), receiverMethods: async () => [{ kind: "outside", type: "Map", global: true, noFunctionValue: true }], namedDeclarations: () => [target], mayRunUnder: async () => false, bindCalls: async () => [], boundCalls: async () => [] },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { callsOf: async (node: typeof run) => ({ edges: node.id === run.id ? [{ edge, target }] : [], references: [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: [], deferredPlaces: new Set<string>() }), ownedIn: async () => new Map([[run.id, [{ kind: "calls", line: 3, column: 5, name: "map.get", owners: [] }]]]) },
    inScope: () => true, memberDeclarations: async () => new Map(), syntaxOf: async () => ({ callables: [], functionValueCalls: functionValue ? [{ line: 3, receiver: "map", member: "get" }] : [] }), budget: {},
  } as unknown as TraceWalkInput;
  const first = await walkTrace([run], input);
  assert.notEqual(first, "aborted");
  if (first === "aborted") return;
  assert.deepEqual(first.roots[0]!.external, [{ kind: "global", name: "map.get" }]);
  functionValue = true;
  const held = await walkTrace([run], input);
  assert.notEqual(held, "aborted");
  if (held !== "aborted") assert.deepEqual(held.cuts.map(({ at }) => at[0]), [`${use}:3 map.get`]);
});

test("an outside dispatch carried by a receiver binding uses the shared outside settlement and keeps the spelling the index states", async () => {
  const store = fakeCodeGraph([fakeNode("run", "method", use, 1, 12)], [], [{ from: "run", file: use, name: "kit.client().send", kind: "calls", line: 3, column: 4 }]);
  const run = store.symbolsInFiles([use])[0]!;
  const references = store.unresolvedReferences([use]);
  const input = {
    store, unresolvedIn: () => [], origins: { replacedRoots: async () => ({ paths: [], globalObjects: new Set(), packages: new Set() }) },
    targets: { verdictsOf: async () => [] },
    bindings: { bindCalls: async () => [{ kind: "receiver", proof: { link: "none" }, candidates: [], attributed: [], outside: true, dispatch: { type: "kit#Client", module: "kit", noFunctionValue: true } }], boundCalls: async () => [], namedDeclarations: () => [], mayRunUnder: async () => false },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { callsOf: async (node: typeof run) => ({ edges: [], references: node.id === run.id ? references : [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: [], deferredPlaces: new Set<string>() }), ownedIn: async () => new Map([[run.id, [{ kind: "calls", line: 3, column: 5, name: "kit.client(options).send", owners: [] }]]]) },
    inScope: () => true, memberDeclarations: async () => new Map(), syntaxOf: async () => ({ callables: [], functionValueCalls: [] }), budget: {},
  } as unknown as TraceWalkInput;
  const result = await walkTrace([run], input);
  assert.notEqual(result, "aborted");
  if (result === "aborted") return;
  assert.deepEqual(result.roots[0]!.external, [{ kind: "import", module: "kit", name: "kit.client().send" }]);
  assert.deepEqual(result.cuts, []);
});

test("a Java receiver is settled by the binding, not by a second rule in the walk", async () => {
  const store = fakeCodeGraph([
    fakeNode("run", "method", use, 1, 12),
    fakeNode("Port", "interface", port, 1, 5),
    fakeNode("Port.load", "method", port, 4, 4, "load"),
    fakeNode("Sibling", "class", port, 7, 10),
    fakeNode("Sibling.load", "method", port, 9, 9, "load"),
  ], [{ from: "Port", to: "Port.load", kind: "contains" }, { from: "Sibling", to: "Sibling.load", kind: "contains" }], [
    { from: "run", file: use, name: "port.load", kind: "calls", line: 3, column: 4 },
    { from: "run", file: use, name: "other.load", kind: "calls", line: 4, column: 4 },
    { from: "run", file: use, name: "lib.open", kind: "calls", line: 5, column: 4 },
  ]);
  const [run] = store.symbolsInFiles([use]);
  const symbols = store.symbolsInFiles([port]);
  const target = symbols.find((node) => node.id === "Port.load")!;
  const sibling = symbols.find((node) => node.id === "Sibling")!;
  const siblingMethod = symbols.find((node) => node.id === "Sibling.load")!;
  const references = store.unresolvedReferences([use]);
  let established = true;
  // The binding and annotation deliberately disagree so the chosen owner is observable.
  const input = {
    store, unresolvedIn: (file: string) => store.unresolvedReferences([file]),
    origins: {
      declaredTypes: async () => [{ kind: "nominal", file: port, name: "Sibling", line: 7 }],
      replacedRoots: async () => ({ paths: [], globalObjects: new Set(), packages: new Set() }),
      dispatchTargets: async () => [{ kind: "unknown" }],
      receiverMethods: async () => [{ kind: "method", file: port, start: 9, nameLine: 9 }],
    },
    targets: { verdictsOf: async () => [] },
    bindings: {
      bindCalls: async () => [
        { kind: "receiver", proof: { link: "syntax", holds: { kind: "annotated", type: "Sibling", line: 2, column: 1 }, type: sibling }, ...(established ? { target } : {}), candidates: [target], attributed: [] },
        { kind: "unbound", form: "member", candidates: [siblingMethod], attributed: [], cause: "unproven" },
        { kind: "outside", form: "chain", origin: { kind: "external", module: "library" } },
      ],
      boundCalls: async () => [], namedDeclarations: () => [siblingMethod],
    },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { callsOf: async (node: NonNullable<typeof run>) => ({ edges: [], references: node.id === run!.id ? references : [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: [], deferredPlaces: new Set<string>() }), ownedIn: async () => new Map() },
    inScope: () => true, memberDeclarations: async () => new Map(),
    syntaxOf: async () => ({ callables: [{ name: "load", start: 4, nameLine: 4, body: true, overridable: false }], functionValueCalls: [] }), budget: {},
  } as unknown as TraceWalkInput;
  const result = await walkTrace([run!], input);
  assert.notEqual(result, "aborted");
  if (result === "aborted") return;
  assert.deepEqual(result.roots[0]!.children.map(({ declaration }) => [declaration.file, declaration.start]), [[port, 4]]);
  assert.equal(result.cuts.length, 1);
  assert.deepEqual(result.cuts[0]!.at[0], `${use}:4 other.load`);
  assert.deepEqual(result.roots[0]!.external, [{ kind: "import", module: "library", name: "lib.open" }]);

  established = false;
  const unestablished = await walkTrace([run!], input);
  assert.notEqual(unestablished, "aborted");
  if (unestablished === "aborted") return;
  assert.deepEqual(unestablished.roots[0]!.children, []);
  assert.equal(unestablished.cuts.length, 2);
});

test("a written reference is deferred and an unresolved reference remains a cut", async () => {
  const store = fakeCodeGraph([fakeNode("run", "method", use, 1, 12), fakeNode("load", "method", port, 4, 4, "load")], []);
  const run = store.symbolsInFiles([use])[0]!;
  const target = store.symbolsInFiles([port])[0]!;
  const written = [{ from: run.id, file: use, name: "load", kind: "references", line: 3, column: 4, candidates: [] }, { from: run.id, file: use, name: "ambiguous", kind: "references", line: 4, column: 4, candidates: [] }];
  let dispatched = 0;
  const input = {
    store, unresolvedIn: () => [],
    origins: { replacedRoots: async () => ({ paths: [], globalObjects: new Set(), packages: new Set() }), dispatchTargets: async () => (dispatched++, [{ kind: "unknown" }]) },
    targets: { verdictsOf: async () => [] },
    bindings: { bindCalls: async (calls: readonly unknown[]) => calls.length === 0 ? [] : [{ kind: "declaration", target, link: "declared-receiver" }, { kind: "unbound", form: "bare", candidates: [target], attributed: [target], cause: "unproven" }], boundCalls: async () => [], namedDeclarations: () => [] },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { callsOf: async (node: typeof run) => ({ edges: [], references: [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: node.id === run.id ? written : [], deferredPlaces: new Set<string>() }), ownedIn: async () => new Map() },
    inScope: () => true, memberDeclarations: async () => new Map(), syntaxOf: async () => ({ callables: [], functionValueCalls: [] }), budget: {},
  } as unknown as TraceWalkInput;
  const result = await walkTrace([run], input);
  assert.notEqual(result, "aborted");
  if (result === "aborted") return;
  assert.equal(result.roots[0]!.children[0]!.via, "reference");
  assert.equal(result.roots[0]!.children[0]!.deferred, true);
  assert.equal(result.cuts.length, 1);
  assert.equal(dispatched, 0);
});

test("a call the index records nothing of inside a function value is a deferred step, no call of the body where it leaves the repository, and a cut where nothing settles it", async () => {
  const store = fakeCodeGraph([fakeNode("run", "method", use, 1, 12), fakeNode("save", "function", port, 4, 6)], []);
  const run = store.symbolsInFiles([use])[0]!;
  const target = store.symbolsInFiles([port])[0]!;
  const written = ["save", "patch", "unknown", "[1].filter"].map((name, index) => ({ from: run.id, file: use, name, kind: "calls", line: 3 + index, column: 4, candidates: [] }));
  const bound = [{ kind: "declaration", target, link: "import" }, { kind: "outside", form: "bare", origin: { kind: "external", module: "kit" } }, { kind: "unbound", form: "bare", candidates: [], attributed: [], cause: "callee-unbound" }, { kind: "receiver", proof: { link: "syntax", holds: { kind: "literal", type: "Array" } }, outside: true, candidates: [target], attributed: [] }];
  const input = {
    store, unresolvedIn: () => [],
    origins: { replacedRoots: async () => ({ paths: [], globalObjects: new Set(), packages: new Set() }) },
    targets: { verdictsOf: async () => [] },
    bindings: { bindCalls: async () => [], boundCalls: async () => bound, namedDeclarations: (name: string) => (name === "filter" ? [target] : []) },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { callsOf: async (node: typeof run) => ({ edges: [], references: [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: node.id === run.id ? written : [], deferredPlaces: new Set<string>() }), ownedIn: async () => new Map() },
    inScope: () => true, memberDeclarations: async () => new Map(), syntaxOf: async () => ({ callables: [], functionValueCalls: [] }), budget: {},
  } as unknown as TraceWalkInput;
  const result = await walkTrace([run], input);
  assert.notEqual(result, "aborted");
  if (result === "aborted") return;
  const [step] = result.roots;
  assert.deepEqual(step!.children.map(({ declaration, deferred, at }) => [declaration.symbol, deferred, at]), [["save", true, { line: 3, column: 5 }]]);
  assert.deepEqual(step!.external, []);
  assert.deepEqual(result.cuts.map(({ at, reason, subReason }) => [at[0], reason, subReason]), [[`${use}:5 unknown`, "callee-unknown", "callee-unbound"]]);
});

test("a construction the index left unresolved that the receiver reading answers supplied walks the class at the place it names, and a place holding no class is a cut", async () => {
  const holder = "src/main/java/p/Holder.java";
  const store = fakeCodeGraph([fakeNode("run", "method", use, 1, 12), fakeNode("Holder", "class", holder, 3, 7), fakeNode("other.Holder", "class", port, 3, 7, "Holder")], []);
  const run = store.symbolsInFiles([use])[0]!;
  const type = store.symbolsInFiles([holder])[0]!;
  const construction = { from: run.id, file: use, name: "Holder", kind: "instantiates", line: 3, column: 11, candidates: [] };
  const block = { from: type.id, file: holder, name: "Check.count", kind: "calls", line: 5, column: 4, candidates: [] };
  let placed = holder;
  const input = {
    store, unresolvedIn: () => [],
    origins: {
      replacedRoots: async () => ({ paths: [], globalObjects: new Set(), packages: new Set() }),
      dispatchTargets: async () => [{ kind: "unknown" }],
      receiverMethods: async (sites: readonly { member: string }[]) => sites.map((site) => (site.member === "Holder" ? { kind: "supplied", file: placed, start: 2, nameLine: 3 } : { kind: "unknown" })),
      implicitChains: async (sites: readonly unknown[]) => sites.map(() => ({ kind: "none" })),
    },
    targets: { verdictsOf: async () => [] },
    bindings: {
      receiverMethods: async (sites: readonly { member: string }[]) => sites.map((site) => (site.member === "Holder" ? { kind: "supplied", file: placed, start: 2, nameLine: 3 } : { kind: "unknown" })),
      bindCalls: async (calls: readonly { reference: { name: string } }[]) => calls.map(({ reference }) => (reference.name === "Holder" ? { kind: "declared", member: "Holder", form: "bare", call: calls[0] } : { kind: "outside", form: "chain", origin: { kind: "external", module: "library" } })),
      boundCalls: async () => [], namedDeclarations: () => [],
      settleDeclared: () => ({ kind: "unbound", form: "bare", candidates: [], attributed: [], cause: "unproven" }),
    },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: {
      callsOf: async (node: typeof run) => ({ edges: [], references: node.id === run.id ? [construction] : node.id === type.id ? [block] : [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: [], deferredPlaces: new Set<string>() }),
      ownedIn: async () => new Map(),
    },
    inScope: () => true, memberDeclarations: async () => new Map(), syntaxOf: async () => ({ callables: [], functionValueCalls: [] }), budget: {},
  } as unknown as TraceWalkInput;

  const walked = await walkTrace([run], input);
  assert.notEqual(walked, "aborted");
  if (walked === "aborted") return;
  assert.deepEqual(walked.roots[0]!.children.map(({ declaration, via }) => [declaration.file, declaration.kind, via]), [[holder, "class", "call"]]);
  assert.deepEqual([walked.cuts, [...walked.constructions.values()]], [[], [[5]]]);

  placed = use;
  const unplaced = await walkTrace([run], input);
  assert.notEqual(unplaced, "aborted");
  if (unplaced === "aborted") return;
  assert.deepEqual([unplaced.roots[0]!.children, unplaced.cuts.map((cut) => [cut.reason, cut.at])], [[], [["constructor-unsettled", [`${use}:3 Holder`]]]]);
});

test("a call cut states the cause its binding states, never one its candidate count suggests", async () => {
  const store = fakeCodeGraph([
    fakeNode("run", "method", use, 1, 12),
    fakeNode("Port", "interface", port, 1, 5),
    fakeNode("Sibling", "class", port, 7, 10),
    fakeNode("Sibling.load", "method", port, 9, 9, "load"),
  ], [{ from: "Sibling", to: "Sibling.load", kind: "contains" }], [
    { from: "run", file: use, name: "a.load", kind: "calls", line: 3, column: 4 },
    { from: "run", file: use, name: "b.load", kind: "calls", line: 4, column: 4 },
    { from: "run", file: use, name: "handlers[k]", kind: "calls", line: 5, column: 4 },
    { from: "run", file: use, name: "run", kind: "calls", line: 6, column: 4 },
    { from: "run", file: use, name: "c.load", kind: "calls", line: 7, column: 4 },
  ]);
  const [run] = store.symbolsInFiles([use]);
  const siblingMethod = store.symbolsInFiles([port]).find((node) => node.id === "Sibling.load")!;
  const references = store.unresolvedReferences([use]);
  const input = {
    store, unresolvedIn: () => [],
    origins: { replacedRoots: async () => ({ paths: [], globalObjects: new Set(), packages: new Set() }), dispatchTargets: async () => [{ kind: "unknown" }] },
    targets: { verdictsOf: async () => [] },
    bindings: {
      bindCalls: async (): Promise<CallBinding[]> => [
        { kind: "unbound", form: "member", candidates: [siblingMethod], attributed: [], cause: "members-unselected" },
        { kind: "unbound", form: "member", candidates: [siblingMethod], attributed: [], cause: "hierarchy-open" },
        { kind: "unbound", form: "computed", candidates: [], attributed: [], cause: "callee-computed" },
        { kind: "unbound", form: "bare", candidates: [], attributed: [], cause: "callee-unbound" },
        { kind: "unbound", form: "member", candidates: [], attributed: [], cause: "unproven", unproven: true },
      ],
      boundCalls: async () => [], namedDeclarations: () => [siblingMethod],
    },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { callsOf: async (node: NonNullable<typeof run>) => ({ edges: [], references: node.id === run!.id ? references : [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: [], deferredPlaces: new Set<string>() }), ownedIn: async () => new Map() },
    inScope: () => true, memberDeclarations: async () => new Map(),
    syntaxOf: async () => ({ callables: [], functionValueCalls: [] }), budget: {},
  } as unknown as TraceWalkInput;

  const result = await walkTrace([run!], input);
  assert.notEqual(result, "aborted");
  if (result === "aborted") return;
  const shown = result.cuts.map((cut) => [cut.at[0], cut.reason, cut.subReason]).sort(([a], [b]) => String(a).localeCompare(String(b)));
  assert.deepEqual(shown, [
    [`${use}:3 a.load`, "receiver-unproven", "members-unselected"],
    [`${use}:4 b.load`, "receiver-unproven", "hierarchy-open"],
    [`${use}:5 handlers[k]`, "callee-unknown", "callee-computed"],
    [`${use}:6 run`, "callee-unknown", "callee-unbound"],
    [`${use}:7 c.load`, "receiver-unproven", "unproven"],
  ]);
});

test("a member call on an unproven receiver leaves the repository when nothing declares its name, and otherwise is cut without a by-name list", async () => {
  const store = fakeCodeGraph([fakeNode("run", "method", use, 1, 12), fakeNode("load", "method", port, 4, 4, "load")], [], [
    { from: "run", file: use, name: "a.load", kind: "calls", line: 3, column: 4 },
    { from: "run", file: use, name: "b.load", kind: "calls", line: 4, column: 4 },
    { from: "run", file: use, name: "load", kind: "calls", line: 5, column: 4 },
  ]);
  const run = store.symbolsInFiles([use])[0]!;
  const load = store.symbolsInFiles([port])[0]!;
  const references = store.unresolvedReferences([use]);
  let named: typeof load[] = [];
  const input = {
    store, unresolvedIn: () => [],
    origins: { replacedRoots: async () => ({ paths: [], globalObjects: new Set(), packages: new Set() }) },
    targets: { verdictsOf: async () => [] },
    bindings: {
      bindCalls: async (): Promise<CallBinding[]> => [
        { kind: "unbound", form: "member", candidates: [], attributed: [], cause: "unproven", unproven: true },
        { kind: "receiver", proof: { link: "none" }, candidates: [], attributed: [], unproven: true },
        { kind: "unbound", form: "bare", candidates: [], attributed: [], cause: "unproven", unproven: true },
      ],
      boundCalls: async () => [], namedDeclarations: () => named,
    },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { callsOf: async (node: typeof run) => ({ edges: [], references: node.id === run.id ? references : [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: [], deferredPlaces: new Set<string>() }), ownedIn: async () => new Map() },
    inScope: () => true, memberDeclarations: async () => new Map(), syntaxOf: async () => ({ callables: [], functionValueCalls: [] }), budget: {},
  } as unknown as TraceWalkInput;
  const read = async () => {
    const result = await walkTrace([run], input);
    if (result === "aborted") throw new Error("aborted");
    return { external: result.roots[0]!.external, cuts: result.cuts.map(({ reason, at }) => [reason, at]) };
  };

  assert.deepEqual(await read(), { external: [{ kind: "unnamed", name: "a.load" }, { kind: "unnamed", name: "b.load" }], cuts: [["receiver-unproven", [`${use}:5 load`]]] });
  named = [load];
  assert.deepEqual(await read(), { external: [], cuts: ["3 a.load", "4 b.load", "5 load"].map((place) => ["receiver-unproven", [`${use}:${place}`]]) });
});

test("a declaration only the syntax states asks the closed world before it cuts a call", async () => {
  const handler = "src/handler.ts";
  const store = fakeCodeGraph([fakeNode("load", "method", "src/store.ts", 4, 4, "load")], []);
  const load = store.symbolsInFiles(["src/store.ts"])[0]!;
  const declaration: ModelDeclaration = { id: "syntax:src/handler.ts:3:handler", file: handler, name: "handler", kind: "function", startLine: 3, endLine: 9, startColumn: 0, endColumn: 9 };
  const owned = [{ kind: "calls", name: "a.load", callee: "load", line: 4, column: 3 }, { kind: "calls", name: "b.load", callee: "load", line: 5, column: 3 }, { kind: "calls", name: "load", callee: "load", line: 6, column: 3 }];
  let named: typeof load[] = [];
  let packages: string[] = [];
  const input = {
    store, unresolvedIn: () => [],
    origins: { replacedRoots: async () => ({ paths: [], globalObjects: new Set(), packages: new Set(packages) }) },
    targets: { verdictsOf: async () => [] },
    bindings: {
      boundCalls: async (): Promise<CallBinding[]> => [
        { kind: "unbound", form: "member", candidates: [], attributed: [], cause: "unproven", unproven: true },
        { kind: "receiver", proof: { link: "none" }, outside: true, dispatch: { type: "kit#Client", module: "kit" }, candidates: [], attributed: [] },
        { kind: "unbound", form: "bare", candidates: [], attributed: [], cause: "callee-unbound" },
      ],
      namedDeclarations: () => named,
    },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { heldIn: async () => new Map([[declaration.id, owned]]) },
    inScope: () => true, memberDeclarations: async () => new Map(), syntaxOf: async () => ({ callables: [], functionValueCalls: [] }), budget: {},
  } as unknown as TraceWalkInput;
  const read = async () => {
    const result = await walkTrace([declaration], input);
    if (result === "aborted") throw new Error("aborted");
    return { external: result.roots[0]!.external, cuts: result.cuts.map(({ at }) => at[0]) };
  };

  assert.deepEqual(await read(), { external: [{ kind: "unnamed", name: "a.load" }, { kind: "import", module: "kit", name: "b.load" }], cuts: [`${handler}:6 load`] });
  packages = ["kit"];
  assert.deepEqual(await read(), { external: [{ kind: "unnamed", name: "a.load" }], cuts: [`${handler}:5 b.load`, `${handler}:6 load`] });
  packages = []; named = [load];
  assert.deepEqual(await read(), { external: [], cuts: [`${handler}:4 a.load`, `${handler}:5 b.load`, `${handler}:6 load`] });
});

test("a resolved edge on a parameter receiver is cut as untyped", async () => {
  const store = fakeCodeGraph([fakeNode("run", "function", use, 1, 12), fakeNode("load", "method", port, 4, 4, "load")], []);
  const run = store.symbolsInFiles([use])[0]!;
  const target = store.symbolsInFiles([port])[0]!;
  const edge = { source: run.id, target: target.id, kind: "calls" as const, line: 3, column: 4 };
  const input = {
    store, unresolvedIn: () => [],
    origins: { replacedRoots: async () => ({ paths: [], globalObjects: new Set(), packages: new Set() }), dispatchTargets: async () => [{ kind: "unknown" }], receiverMethods: async () => [{ kind: "unknown" }] },
    targets: { verdictsOf: async () => [{ kind: "drop", root: { kind: "lexical", name: "p" } }] },
    bindings: { receiverMethods: async () => [{ kind: "unknown" }], bindCalls: async () => [], boundCalls: async () => [], namedDeclarations: () => [] },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { callsOf: async (node: typeof run) => ({ edges: node.id === run.id ? [{ edge, target }] : [], references: [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: [], deferredPlaces: new Set<string>() }), ownedIn: async () => new Map() },
    inScope: () => true, memberDeclarations: async () => new Map(),
    syntaxOf: async () => ({ callables: [], functionValueCalls: [] }), budget: {},
  } as unknown as TraceWalkInput;

  const result = await walkTrace([run], input);
  assert.notEqual(result, "aborted");
  if (result === "aborted") return;
  assert.deepEqual(result.cuts.map(({ subReason }) => subReason), ["receiver-untyped"]);
});

test("a binding conflict is cut as a conflict", async () => {
  const store = fakeCodeGraph([], []);
  const declaration: ModelDeclaration = { id: "syntax:src/handler.ts:3:handler", file: "src/handler.ts", name: "handler", kind: "function", startLine: 3, endLine: 3, startColumn: 0, endColumn: 9, bindingConflict: true, bindingEvidence: [{ path: "src/bind.ts", line: 2, via: "first" }, { path: "src/bind.ts", line: 5, via: "second" }] };
  const input = {
    store, unresolvedIn: () => [],
    origins: { replacedRoots: async () => ({ paths: [], globalObjects: new Set(), packages: new Set() }) },
    targets: { verdictsOf: async () => [] },
    bindings: { receiverMethods: async () => [{ kind: "unknown" }], bindCalls: async () => [], boundCalls: async () => [], namedDeclarations: () => [] },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { callsOf: async () => ({ edges: [], references: [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: [], deferredPlaces: new Set<string>() }), heldIn: async () => new Map() },
    inScope: () => true, memberDeclarations: async () => new Map(),
    syntaxOf: async () => ({ callables: [], functionValueCalls: [] }), budget: {},
  } as unknown as TraceWalkInput;

  const result = await walkTrace([declaration], input);
  assert.notEqual(result, "aborted");
  if (result === "aborted") return;
  assert.deepEqual(result.cuts.map(({ subReason }) => subReason), ["binding-conflict"]);
});

test("an entrypoint does not prove proxy entry and reports all possible advice", async () => {
  const aspect = "src/main/java/p/AuditAspect.java";
  const store = fakeCodeGraph([fakeNode("place", "method", use, 1, 3), fakeNode("before", "method", aspect, 5, 5, "before"), fakeNode("after", "method", aspect, 7, 7, "after")], []);
  const place = store.symbolsInFiles([use])[0]!;
  const input = {
    store, unresolvedIn: () => [],
    origins: { advice: async () => [{ kind: "read", undecided: [`${aspect}:5 advice`, `${aspect}:7 advice`, `${aspect}:9 advice`], unread: [`${aspect}:11 advice`] }] },
    targets: { verdictsOf: async () => [] }, bindings: { receiverMethods: async () => [{ kind: "unknown" }], bindCalls: async () => [], boundCalls: async () => [], namedDeclarations: () => [] },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { callsOf: async () => ({ edges: [], references: [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: [], deferredPlaces: new Set<string>() }), ownedIn: async () => new Map() },
    inScope: () => true, memberDeclarations: async () => new Map(), syntaxOf: async () => ({ callables: [], functionValueCalls: [] }), budget: {}, entered: new Set([place.id]),
  } as unknown as TraceWalkInput;
  const { entered: _entered, ...unenteredInput } = input;
  const withoutEntry = await walkTrace([place], unenteredInput);
  assert.notEqual(withoutEntry, "aborted");
  if (withoutEntry === "aborted") return;
  assert.deepEqual([withoutEntry.roots[0]!.children, withoutEntry.cuts], [[], []]);
  const result = await walkTrace([place], input);
  assert.notEqual(result, "aborted");
  if (result === "aborted") return;
  assert.deepEqual(result.roots[0]!.children, []);
  assert.deepEqual(result.cuts.filter(({ reason }) => reason === "advice-undecided").map(({ at }) => at), [[`${aspect}:11 advice`], [`${aspect}:5 advice`, `${use}:1 place`], [`${aspect}:7 advice`, `${use}:1 place`], [`${aspect}:9 advice`, `${use}:1 place`]]);
});

test("self invocation cannot prove advice runs and records the join point", async () => {
  const aspect = "src/main/java/p/Aspect.java";
  const store = fakeCodeGraph([fakeNode("entry", "method", use, 1, 4), fakeNode("save", "method", use, 6, 8), fakeNode("before", "method", aspect, 3, 3)], []);
  const [entry, save] = store.symbolsInFiles([use]);
  const reference = { from: entry!.id, file: use, name: "this.save", kind: "calls", line: 2, column: 2, candidates: [] };
  const input = {
    store, unresolvedIn: () => [],
    origins: { advice: async () => [{ kind: "read", undecided: [`${aspect}:3 advice`], unread: [] }] },
    targets: { verdictsOf: async () => [] }, bindings: { bindCalls: async () => [{ kind: "declaration", target: save, link: "own-member" }], boundCalls: async () => [], namedDeclarations: () => [] },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { callsOf: async (node: typeof entry) => ({ edges: [], references: node?.id === entry!.id ? [reference] : [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: [], deferredPlaces: new Set<string>() }), ownedIn: async () => new Map() },
    inScope: () => true, memberDeclarations: async () => new Map(), syntaxOf: async () => ({ callables: [], functionValueCalls: [] }), budget: {},
  } as unknown as TraceWalkInput;
  const result = await walkTrace([entry!], input);
  assert.notEqual(result, "aborted");
  if (result === "aborted") return;
  assert.deepEqual(result.roots[0]!.children[0]!.children, []);
  assert.deepEqual(result.cuts.filter(({ reason }) => reason === "advice-undecided").map(({ at }) => at), [[`${aspect}:3 advice`, `${use}:6 save`]]);
});

test("a constructor and a declaration no language states are no join points; a source not read is one cut however many steps are asked", async () => {
  const mapper = "src/main/resources/mapper/Orders.xml";
  const store = fakeCodeGraph([fakeNode("entry", "method", use, 1, 9), fakeNode("Port", "method", port, 2, 3), fakeNode("save", "method", port, 5, 6), fakeNode("load", "method", port, 8, 9), fakeNode("select", "method", mapper, 4, 6)], []);
  const [entry] = store.symbolsInFiles([use]);
  const called = store.symbolsInFiles([port, mapper]);
  const asked: string[] = [];
  const references = called.map((symbol, index) => ({ from: entry!.id, file: use, name: symbol.name, kind: "calls", line: index + 2, column: 2, candidates: [] }));
  const input = {
    store, unresolvedIn: () => [],
    origins: { dispatchTargets: async () => [{ kind: "unknown" }], advice: async ([site]: readonly { name: string }[]) => { asked.push(site!.name); return [{ kind: "read", undecided: [], unread: [], causes: [{ kind: "unparsed-source", path: "src/Broken.java", line: 3 }] }]; } },
    targets: { verdictsOf: async () => [] }, bindings: { bindCalls: async (calls: readonly { reference: { name: string } }[]) => calls.map(({ reference }) => ({ kind: "declaration", target: called.find(({ name }) => name === reference.name), link: "own-member" })), boundCalls: async () => [], namedDeclarations: () => [] },
    uses: { followed: () => [], referencesFrom: () => [] },
    reconciled: { callsOf: async (node: typeof entry) => ({ edges: [], references: node?.id === entry!.id ? references : [], contradicted: [], writtenOnly: [], ambiguous: [], deferredOnly: [], deferredPlaces: new Set<string>() }), ownedIn: async () => new Map() },
    inScope: () => true, memberDeclarations: async () => new Map(),
    syntaxOf: async (file: string) => ({ callables: file === port ? [{ name: "Port", start: 2, nameLine: 2, body: true, overridable: false, construction: true }, { name: "save", start: 5, nameLine: 5, body: true, overridable: false }, { name: "load", start: 8, nameLine: 8, body: true, overridable: false }] : [], functionValueCalls: [] }), budget: {},
  } as unknown as TraceWalkInput;
  const result = await walkTrace([entry!], input);
  assert.notEqual(result, "aborted");
  if (result === "aborted") return;
  assert.deepEqual(result.roots[0]!.children.map(({ declaration }) => declaration.symbol).toSorted(), ["Port", "load", "save", "select"]);
  assert.deepEqual(asked.toSorted(), ["load", "save"]);
  assert.deepEqual(result.cuts, [{ kind: "unresolved-link", at: ["src/Broken.java:3"], reason: "advice-undecided", subReason: "repository-wide", cause: ["src/Broken.java:3 unparsed-source"], reach: { kind: "anything", runtime: "java" } }]);
});
