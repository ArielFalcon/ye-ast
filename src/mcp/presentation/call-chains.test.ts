import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ExternalCalls } from "../../core/domain/trace/trace-fact.ts";
import { chainsOf } from "./call-chains.ts";

const unnamed = (...names: string[]): ExternalCalls => ({ kind: "unnamed", names });
const from = (module: string, ...names: string[]): ExternalCalls => ({ kind: "import", module, names });
const written = (...groups: ExternalCalls[]) => chainsOf(groups).map(({ names }) => names);

test("a chain of calls is written once, whole, on one line, with the arguments that hold a URL or a path and a mark for the others", () => {
  assert.deepEqual(written(unnamed(
    "client.build().get",
    'client.build().get()\n            .uri("http://customers/owners/{id}", ownerId).retrieve().bodyToMono',
    "client.build().get().uri",
    "client.build().get().uri().retrieve",
    'visits.build()\n  .uri(host + "pets/visits?id={id}", joined(ids)).retrieve',
    'mapper.read("a, (b", name).value',
    'files.at(root(1)).open(join("a/b", mode), mode).size',
  )), [['client.build().get().uri("http://customers/owners/{id}", …).retrieve().bodyToMono', 'visits.build().uri(host + "pets/visits?id={id}", …).retrieve', "mapper.read(…).value", 'files.at(…).open(join("a/b", mode), …).size']]);
});

test("a call that another chain does not state in full stays: another path, another receiver, or a name the chain only starts with", () => {
  const names = ['http.get("/a").pipe', 'http.get("/b").pipe', 'http.get("/a").pipe().subscribe', "other.get().pipe", "http.getAll", "http.get"];
  assert.deepEqual(written(unnamed(...names)), [['http.get("/b").pipe', 'http.get("/a").pipe().subscribe', "other.get().pipe", "http.getAll"]]);
});

test("two calls whose arguments differ are two calls: neither starts the other's chain, and those a reply writes alike are counted", () => {
  assert.deepEqual(written(unnamed("rpc.channel(queue).open().send", 'rpc.channel("/refunds").open().send().await')), [["rpc.channel(…).open().send", 'rpc.channel("/refunds").open().send().await']]);
  assert.deepEqual(written(unnamed('Channels.of("orders").open().send', 'Channels.of("refunds").open().send')), [["Channels.of(…).open().send ×2"]]);
  assert.deepEqual(written(unnamed("rpc.channel().open", "rpc.channel(queue).open().send")), [["rpc.channel(…).open().send"]], "the engine leaves the last argument list of a name empty");
});

test("a named call that starts a chain keeps the module only it states, and an unnamed one that starts a named chain is not repeated", () => {
  assert.deepEqual(written(from("web.client", "builder.build", "builder.build().get"), from("reactor", "service.find().flatMap"), unnamed("builder.build().get().uri", "service.find")), [["builder.build().get"], ["service.find().flatMap"], ["builder.build().get().uri"]]);
  assert.deepEqual(written(from("reactor", "service.find().flatMap"), unnamed("service.find")), [["service.find().flatMap"]]);
});

test("an argument that is code is left out whatever it holds, and parentheses that hold no arguments, or do not close, are kept as they are", () => {
  assert.deepEqual(written(unnamed("(await  load(id)).next", "make()(1).run")), [["(await load(…)).next", "make()(…).run"]]);
  assert.deepEqual(written(unnamed('list.map(x => { return x.get("a/b"); }).join', 'list.each(x -> x.get("a/b")).size', 'broken.call("a/b", (x')), [["list.map(…).join", "list.each(…).size", 'broken.call("a/b", (x']]);
});
