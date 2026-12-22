import { test } from "node:test";
import assert from "node:assert/strict";
import { createJavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { createJavaNameBindings } from "./java-name-bindings.adapter.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";

/** One type per file, each line of it as given; the type of `Outer.In` starts on the line that declares it. */
const source = (name: string, ...lines: string[]): SourceFile => ({ path: `${name}.java`, content: ["package p;", ...lines, ""].join("\n") });

const HOLDERS = [
  source("Wire", "public class Wire { public void send() {} public void flush() {} }"),
  source("Port", "public interface Port { void send(); void drain(); }"),
  source("Both", "public class Both extends Wire implements Port { public void drain() {} }"),
  source("Alone", "public class Alone { public void send() {} public void help() {} }"),
  source("Upload", "public class Upload {", "  public static class Session extends Wire { public Session open() { return this; } }", "}"),
];

/** How the receiver of the one call of `member` in `use` stands to the type `Name`, or `Outer.In`. */
async function holderOf(use: SourceFile, member: string, name: string, more: readonly SourceFile[] = []): Promise<string> {
  const sources = [...HOLDERS, ...more, use];
  const file = sources.find(({ path }) => path === `${name.split(".")[0]}.java`)!;
  const line = file.content.split("\n").findIndex((text) => new RegExp(`(class|interface) ${name.split(".").at(-1)}\\b`).test(text)) + 1;
  const lines = use.content.split("\n");
  const at = lines.findIndex((text) => text.includes("/*at*/"));
  const [answer] = await createJavaNameBindings(createJavaParser, sources).receiverHolders!([{ file: use.path, line: at + 1, column: lines[at]!.indexOf("/*at*/") + 7, member, holder: { file: file.path, line } }]);
  return answer!.kind;
}

test("a receiver is stated to hold the type its declaration writes, a member type included, and every type above it; one a type outside the sources may redefine excludes no other", async () => {
  const use = (above: string) => source("Use", `class Use${above} {`, "  private Upload.Session session;", "  void go() { /*at*/session.send(); }", "}");

  for (const above of ["", " extends Thread"]) for (const holder of ["Upload.Session", "Wire"]) assert.equal(await holderOf(use(above), "send", holder), "stated", `${holder}${above}`);
  assert.equal(await holderOf(use(""), "send", "Alone"), "excluded");
  assert.equal(await holderOf(use(" extends Thread"), "send", "Alone"), "unknown");
});

test("inside an anonymous or a local class a receiver is the innermost variable of its name: a field of the class, one it captures, then a field further out", async () => {
  const inside = (parameter: string, own: string, open = "new Object() {", close = "};") => source("Use", "class Use {", "  Port held;", `  void go(${parameter}) {`, `    ${open}`, `      ${own}`, "      void inner() { /*at*/held.send(); }", `    ${close}`, "  }", "}");

  assert.equal(await holderOf(inside("", ""), "send", "Port"), "stated");
  assert.equal(await holderOf(inside("Wire held", ""), "send", "Wire"), "stated");
  assert.notEqual(await holderOf(inside("Wire held", ""), "send", "Port"), "stated");
  assert.equal(await holderOf(inside("Wire held", "Alone held;"), "send", "Alone"), "stated");
  assert.equal(await holderOf(inside("Wire held", "", "class Job extends Thread {", "}"), "send", "Wire"), "stated");
});

test("a call on this, super or nothing stands to the innermost class around it that has a member of the name, and to a class further out only where none has", async () => {
  const nested = (own: string, call: string) => source("Outer", "class Outer {", "  void help() {}", "  class Inner extends Thread {", `    ${own}`, `    public void run() { /*at*/${call}; }`, "  }", "}");
  const outer = (own: string, call: string) => holderOf(nested(own, call), "help", "Outer");

  assert.equal(await outer("", "help()"), "stated");
  assert.notEqual(await outer("void help() {}", "help()"), "stated");
  assert.notEqual(await outer("", "this.help()"), "stated");
});

test("a type is excluded only when no value of the receiver's type can run its member: not one a class below inherits from, nor any where what is below is not read", async () => {
  const use = source("Use", "class Use {", "  Port port;", "  void go() { /*at*/port.send(); }", "}");

  assert.equal(await holderOf(use, "send", "Alone"), "excluded");
  assert.equal(await holderOf(use, "send", "Wire"), "unknown");
  assert.equal(await holderOf(use, "send", "Alone", [source("Anonymous", "class Anonymous {", "  Port port = new Port() { public void send() {} public void drain() {} };", "}")]), "unknown");
  assert.equal(await holderOf(use, "send", "Alone", [source("Reference", "class Reference {", "  Runnable run(Alone alone) { return alone::send; }", "}"), source("Single", "interface Single extends Port { default void drain() {} }")]), "unknown");
  const twins = ["a", "b"].map((folder) => ({ path: `${folder}/Twin.java`, content: "package p;\npublic class Twin {}\n" }));
  assert.equal(await holderOf(source("Use", "class Use {", "  Odd odd;", "  void go() { /*at*/odd.send(); }", "}"), "send", "Alone", [source("Odd", "public class Odd extends Twin { public void send() {} }"), ...twins]), "unknown");
  assert.equal(await holderOf(source("Use", "class Use {", "  void go(java.util.List<Port> ports) { ports.forEach(port -> /*at*/port.send()); }", "}"), "send", "Alone"), "unknown");
});

test("one of several calls of a member that start at one place is enough to state a type, and every one of them must exclude it", async () => {
  const relay = source("Relay", "public class Relay { public Port send() { return null; } }");
  const chained = source("Use", "class Use {", "  Relay relay;", "  void go() { /*at*/relay.send().send(); }", "}");

  assert.equal(await holderOf(chained, "send", "Relay", [relay]), "stated");
  assert.equal(await holderOf(chained, "send", "Port", [relay]), "stated");
  assert.equal(await holderOf(chained, "send", "Wire", [relay]), "unknown");
  assert.equal(await holderOf(chained, "send", "Alone", [relay]), "excluded");
});
