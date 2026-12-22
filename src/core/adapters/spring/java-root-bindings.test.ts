import { test } from "node:test";
import assert from "node:assert/strict";
import { createJavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { createJavaRootBindings } from "./java-root-bindings.ts";

const OWNER = { path: "src/main/java/app/owner/Owner.java", content: "package app.owner;\npublic class Owner {\n  public static void check(Owner owner) {}\n}\n" };
const RESOURCE = {
  path: "src/main/java/app/web/Resource.java",
  content: [
    "package app.web;",
    "import app.owner.Owner;",
    "import java.util.Optional;",
    "import java.util.*;",
    "import static app.owner.Owner.check;",
    "class Resource<T> {",
    "  private final Repo repository;",
    "  Optional<Owner> find(int id) {",
    "    Owner local = new Owner();",
    "    repository.findById(id);",
    "    List<T> all = new ArrayList<>();",
    "    check(local);",
    "    Missing.call();",
    "    return Optional.empty();",
    "  }",
    "}",
  ].join("\n"),
};

/** The method `find` of the resource, as the index places it. */
const FIND = { name: "find", line: 8, endLine: 15 };

/** The 1-based site of the `nth` spelling on a line of the resource, written by `find`'s body. */
function at(line: number, spelled: string, nth = 0) {
  const text = RESOURCE.content.split("\n")[line - 1]!;
  let column = -1;
  for (let found = 0; found <= nth; found++) column = text.indexOf(spelled, column + 1);
  return { file: RESOURCE.path, line, column: column + 1, spelled, owner: FIND };
}

const bindings = (sites: Parameters<ReturnType<typeof createJavaRootBindings>>[0]) => createJavaRootBindings(createJavaParser(), [OWNER, RESOURCE])(sites);

test("a type the sources declare, instantiated or statically imported, is located by its qualified containment path", async () => {
  assert.deepEqual(await bindings([{ ...at(9, "new Owner"), spelled: "Owner" }, at(12, "check")]), [
    { kind: "located", root: "Owner", file: OWNER.path, path: "app.owner.Owner" },
    { kind: "located", root: "check", file: OWNER.path, path: "app.owner.Owner.check" },
  ]);
});

test("a type a single import names under a platform package is external, named after the package", async () => {
  assert.deepEqual(await bindings([at(8, "Optional")]), [{ kind: "import", root: "Optional", origin: { kind: "external", module: "java.util" } }]);
});

test("a local the owner's syntax declares is local, and a field is a member of this", async () => {
  assert.deepEqual(await bindings([at(12, "local"), at(10, "repository")]), [
    { kind: "local", root: "local", lines: [9] },
    { kind: "this", member: "repository" },
  ]);
});

test("a type variable of a type around the owner is declared at the line of its name", async () => {
  assert.deepEqual(await bindings([at(11, "T")]), [{ kind: "declared", root: "T", lines: [6], captured: false }]);
});

test("a capitalised name no source declares and only a wildcard import could supply is unknown, since java.lang may supply it too", async () => {
  assert.deepEqual(await bindings([at(13, "Missing"), at(11, "ArrayList")]), [{ kind: "unknown" }, { kind: "unknown" }]);
});

test("a type one on-demand import offers is located, and one several offer or several files declare is ambiguous among them alone", async () => {
  const helper = (path: string, pack: string) => ({ path: `${path}/${pack}/Helper.java`, content: `package ${pack};\npublic class Helper {}\n` });
  const user = (imports: string) => ({ path: "p/Service.java", content: `package p;\n${imports}\nclass Service {\n  void run() { new Helper(); }\n}\n` });
  const bindingOf = async (imports: string, ...helpers: ReturnType<typeof helper>[]) => (await createJavaRootBindings(createJavaParser(), [...helpers, user(imports)])([{ file: "p/Service.java", line: 4, column: 16, spelled: "Helper", owner: { name: "run", line: 4, endLine: 4 } }]))[0];
  const place = (path: string, pack: string) => ({ file: `${path}/${pack}/Helper.java`, path: `${pack}.Helper` });

  assert.deepEqual(await bindingOf("import q.*; import java.util.*;", helper("a", "q"), helper("a", "s")), { kind: "located", root: "Helper", ...place("a", "q") });
  assert.deepEqual(await bindingOf("import q.*; import s.*;", helper("a", "q"), helper("a", "s"), helper("a", "t")), { kind: "ambiguous", root: "Helper", among: [place("a", "q"), place("a", "s")] });
  assert.deepEqual(await bindingOf("import q.Helper;", helper("a", "q"), helper("b", "q"), helper("a", "s")), { kind: "ambiguous", root: "Helper", among: [place("a", "q"), place("b", "q")] });
});

test("a variable in scope hides a type of its name whatever its spelling, by the innermost body that binds it", async () => {
  const type = { path: "q/Tool.java", content: "package q;\npublic class Tool {}\n" };
  const base = { path: "p/Base.java", content: "package p;\nclass Base {\n  protected Object Tool;\n}\nclass Closed {\n  private Object Tool;\n}\n" };
  const constants = { path: "p/Mode.java", content: "package p;\npublic enum Mode { Tool }\n" };
  const bindingOf = async (head: string, body: string, owner = "run") => {
    const lines = ["package p;", "import q.Tool;", ...head.split("\n"), ...body.split("\n"), "}"];
    const line = lines.findIndex((text) => text.includes("Tool.go()")) + 1;
    const start = lines.findIndex((text) => text.includes(`${owner}(`)) + 1;
    return (await createJavaRootBindings(createJavaParser(), [type, base, constants, { path: "p/Use.java", content: lines.join("\n") }])([{ file: "p/Use.java", line, column: lines[line - 1]!.indexOf("Tool.go()") + 1, spelled: "Tool", owner: { name: owner, line: start, endLine: lines.length } }]))[0]!;
  };
  const located = { kind: "located", root: "Tool", file: type.path, path: "q.Tool" };
  const field = { kind: "this", member: "Tool" };

  assert.deepEqual(await bindingOf("class Use {", "  void run() { Tool.go(); }"), located);
  assert.deepEqual(await bindingOf("class Use {", "  void run(Object Tool) { Tool.go(); }"), { kind: "local", root: "Tool", lines: [4] });
  assert.deepEqual(await bindingOf("class Use {", "  Object Tool;\n  void run() { Tool.go(); }"), field);
  assert.deepEqual(await bindingOf("class Use extends Base {", "  void run() { Tool.go(); }"), field);
  assert.deepEqual(await bindingOf("class Use extends Closed {", "  void run() { Tool.go(); }"), located);
  assert.deepEqual(await bindingOf("class Use extends Thread {\n  Object Tool;", "  void set(Object Tool) {\n    new Thread() { public void run() { Tool.go(); } };\n  }"), { kind: "declared", root: "Tool", lines: [5], captured: true });
  assert.deepEqual(await bindingOf("class Use {", "  void set(Object Tool) {\n    new Thread() { Object Tool; public void run() { Tool.go(); } };\n  }"), field);
  assert.deepEqual(await bindingOf("class Use {", "  void set(Object Tool) {\n    new Base() { void run() { Tool.go(); } };\n  }"), field);
  assert.deepEqual(await bindingOf("import static p.Mode.*;\nclass Use {", "  void run() { Tool.go(); }"), { kind: "located", root: "Tool", file: constants.path, path: "p.Mode.Tool" });
});

test("a class a method declares before the use shadows a member type its class inherits, and is local", async () => {
  const base = { path: "src/main/java/app/shadow/Base.java", content: "package app.shadow;\npublic class Base {\n  static class User {}\n}\n" };
  const derived = { path: "src/main/java/app/shadow/Derived.java", content: "package app.shadow;\npublic class Derived extends Base {\n  Object load() {\n    class User {}\n    return new User();\n  }\n}\n" };
  const site = { file: derived.path, line: 5, column: 12, spelled: "User", owner: { name: "load", line: 3, endLine: 6 } };

  assert.deepEqual(await createJavaRootBindings(createJavaParser(), [base, derived])([site]), [{ kind: "local", root: "User", lines: [4] }]);
});

test("super binds to the superclass of the class around it, and to nothing inside an anonymous class's body", async () => {
  const base = { path: "src/main/java/app/Base.java", content: "package app;\npublic class Base {\n  public void run() {}\n}\n" };
  const lines = ["package app;", "class Child extends Base {", "  void m() {", "    super.run();", "    Runnable task = new Runnable() {", "      public void run() { super.toString(); }", "    };", "  }", "}"];
  const child = { path: "src/main/java/app/Child.java", content: lines.join("\n") };
  const site = (line: number) => ({ file: child.path, line, column: lines[line - 1]!.indexOf("super") + 1, spelled: "super", owner: { name: "m", line: 3, endLine: 8 } });

  const [own, anonymous] = await createJavaRootBindings(createJavaParser(), [base, child])([site(4), site(6)]);

  assert.deepEqual(own, { kind: "located", root: "Base", file: base.path, path: "app.Base" });
  assert.deepEqual(anonymous, { kind: "unknown" });
});
