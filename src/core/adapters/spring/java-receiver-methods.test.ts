import { test } from "node:test";
import assert from "node:assert/strict";
import { createJavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { createJavaNameBindings } from "./java-name-bindings.adapter.ts";
import { withJavaSources } from "./java-project.ts";
import { createResolver, provesBinding } from "./java-receiver-methods.ts";
import { createJavaProject } from "./java-symbols.ts";
import { jdkTypes, librariesOf, member } from "./java-library.testing.ts";
import type { DerivedFacts } from "../../ports/derived-facts.port.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { AcceptedCounts, ArgumentCount, OutsideSupertypes, ReceiverMethod } from "../../ports/import-origins.port.ts";
import type { LibraryReading } from "../../ports/library-signatures.port.ts";

function javaIn(directory: string, path: string, lines: readonly string[]): SourceFile {
  return { path: `src/main/java/${directory}/${path}`, content: `${lines.join("\n")}\n` };
}

function java(path: string, lines: readonly string[]): SourceFile {
  return javaIn("app", path, lines);
}

const STORE = java("Store.java", ["package app;", "", "public interface Store {", "  void save(String value);", "  Store find();", "}"]);
const JDBC = java("Jdbc.java", ["package app;", "", "public class Jdbc implements Store {", "  public void save(String value) {}", "  public Store find() { return this; }", "}"]);

/** A `Use` class whose `run` body holds `call` on line 4, which starts at its first non-blank column. */
function use(call: string, members: readonly string[] = [], parameters = "Store store"): SourceFile {
  return java("Use.java", ["package app;", "", "class Use {", `  void run(${parameters}) { ${call}; }`, ...members, "}"]);
}

/** The method the call `Use.java` writes on line 4 names: the first call of the body, or the one that starts at `start`. */
async function methodAt(sources: readonly SourceFile[], member = "save", paths?: readonly string[], start = ""): Promise<ReceiverMethod> {
  const user = sources.find(({ path }) => path.endsWith("/Use.java"))!;
  const line = user.content.split("\n")[3]!;
  const column = start === "" ? line.indexOf("{ ") + 3 : line.indexOf(start) + 1;
  const [method] = await createJavaNameBindings(createJavaParser, sources, paths).receiverMethods([{ file: user.path, line: 4, column, member }]);
  return method!;
}

async function methodWith(libraries: LibraryReading, sources: readonly SourceFile[], member: string, start = ""): Promise<ReceiverMethod> {
  const user = sources.find(({ path }) => path.endsWith("/Use.java"))!;
  const line = user.content.split("\n")[3]!;
  const column = start === "" ? line.indexOf("{ ") + 3 : line.indexOf(start) + 1;
  const [answer] = await createJavaNameBindings(createJavaParser, sources, undefined, undefined, undefined, [], libraries).receiverMethods([{ file: user.path, line: 4, column, member }]);
  return answer!;
}

const method = (source: SourceFile, line: number): ReceiverMethod => ({ kind: "method", ...place(source, line) });

/** A declaration of `source` starting and naming itself on `line`. */
const place = (source: SourceFile, line: number) => ({ file: source.path, start: line, nameLine: line });

const KOTLIN = (sources: readonly SourceFile[]) => [...sources.map(({ path }) => path), "src/main/kotlin/Twin.kt"];
const unreadKotlin = { kind: "unproven", repositoryWide: true, causes: [{ kind: "unread-source", path: "src/main/kotlin/Twin.kt", line: 1 }] };

test("a lambda parameter without a type is typed by the functional interface of the library method it is passed to", async () => {
  const order = java("Order.java", ["package app;", "", "public class Order {", "  public void ship() {}", "}"]);
  const each = use("orders.forEach(o -> o.ship())", [], "java.util.List<Order> orders");
  assert.deepEqual(await methodWith(librariesOf(), [order, each], "ship", "o.ship"), method(order, 4));
  assert.deepEqual(await methodAt([order, each], "ship", undefined, "o.ship"), { kind: "unproven" });
  const stated = use("java.util.function.Consumer<Order> c = o -> o.ship()", [], "");
  assert.deepEqual(await methodWith(librariesOf(), [order, stated], "ship", "o.ship"), method(order, 4));
  const raw = use("orders.forEach(o -> o.ship())", [], "java.util.List orders");
  assert.deepEqual(await methodWith(librariesOf(), [order, raw], "ship", "o.ship"), { kind: "unproven" });
});

test("a chain through library calls names the method of the type the signatures return", async () => {
  const order = java("Order.java", ["package app;", "", "public class Order {", "  public void ship() {}", "}"]);
  const call = use("orders.get(0).ship()", [], "java.util.List<Order> orders");
  assert.deepEqual(await methodWith(librariesOf(), [order, call], "ship"), method(order, 4));
  assert.deepEqual(await methodAt([order, call], "ship"), { kind: "unproven" });
  const text = use("orders.get(0).toString().trim()", [], "java.util.List<Order> orders");
  assert.deepEqual(await methodWith(librariesOf(), [order, text], "trim"), { kind: "outside", type: "java.lang.String", module: "java.lang", exact: true });
});

test("an accessor a processor adds returns its field's type with the arguments the receiver states", async () => {
  const order = java("Order.java", ["package app;", "", "public class Order {", "  public void ship() {}", "}"]);
  const page = java("Page.java", ["package app;", "", "@lombok.Getter class Page<T> { private java.util.List<T> data; }"]);
  const call = use("page.getData().get(0).ship()", [], "Page<Order> page");
  assert.deepEqual(await methodWith(librariesOf(), [order, page, call], "ship"), method(order, 4));
});

test("a call on a library constant uses its field signature for the receiver", async () => {
  const call = use("Boolean.TRUE.booleanValue()", [], "");
  assert.deepEqual(await methodWith(librariesOf(), [call], "booleanValue"), { kind: "outside", type: "java.lang.Boolean", module: "java.lang", exact: true });
  assert.deepEqual(await methodAt([call], "booleanValue"), { kind: "unproven" });
});

test("a call on a parameter, a stated local or a private field names the method its declared repository type offers: the type's own, else the nearest up its class chain", async () => {
  const base = java("Base.java", ["package app;", "", "class Base {", "  void save(String value) {}", "}"]);
  const child = java("Child.java", ["package app;", "", "class Child extends Base {}"]);
  const own = java("Child.java", ["package app;", "", "class Child extends Base {", "  void save(String value) {}", "}"]);

  assert.deepEqual(await methodAt([STORE, JDBC, use("store.save(\"x\")")]), method(STORE, 4));
  assert.deepEqual(await methodAt([STORE, JDBC, use("store.save(/* one */ \"x\")")]), method(STORE, 4));
  assert.deepEqual(await methodAt([STORE, JDBC, use("this.kept.save(\"x\")", ["  private Store kept;"], "")]), method(STORE, 4));
  assert.deepEqual(await methodAt([STORE, JDBC, use("Store local = store; local.save(\"x\")")], "save", undefined, "local.save"), method(STORE, 4));
  assert.deepEqual(await methodAt([STORE, JDBC, use("var local = store; local.save(\"x\")")], "save", undefined, "local.save"), method(STORE, 4));
  assert.deepEqual(await methodAt([base, child, use("child.save(\"x\")", [], "Child child")]), method(base, 4));
  assert.deepEqual(await methodAt([base, own, use("child.save(\"x\")", [], "Child child")]), method(own, 4));
});

test("a call on what a repository method declares it returns names the returned type's method; a bare or this call names the enclosing class's", async () => {
  const members = ["  private Store local() { return null; }", "  <T extends Store> T generic() { return null; }"];

  assert.deepEqual(await methodAt([STORE, JDBC, use("store.find().save(\"x\")")]), method(STORE, 4));
  assert.deepEqual(await methodAt([STORE, JDBC, use("local().save(\"x\")", members)]), method(STORE, 4));
  assert.deepEqual(await methodAt([STORE, JDBC, use("this.local().save(\"x\")", members)]), method(STORE, 4));
  assert.deepEqual(await methodAt([STORE, JDBC, use("generic().save(\"x\")", members)]), { kind: "unproven" });
});

test("a link of a chain that writes an argument on a receiver type with a supertype outside the repository, or a place two calls of the name start at that read differently, names no method", async () => {
  const listed = java("Listed.java", ["package app;", "", "class Listed extends java.util.ArrayList<String> {", "  app.Store find(int at) { return null; }", "}"]);
  const plain = java("Plain.java", ["package app;", "", "class Plain {", "  Store find() { return null; }", "}"]);

  assert.deepEqual(await methodAt([STORE, JDBC, listed, use("listed.find(1).save(\"x\")", [], "Listed listed")]), { kind: "unproven" });
  assert.deepEqual(await methodAt([STORE, JDBC, plain, use("plain.find().find()", [], "Plain plain")], "find"), { kind: "unproven" });
});

test("a place several calls of the name start at that read alike keeps their reading", async () => {
  assert.deepEqual(await methodAt([STORE, JDBC, use("store.find().find()")], "find"), method(STORE, 5));
});

test("a receiver that is an expression other than a name is unproven where the reading settles nothing, a class literal is the platform's class type, and a name another reader owns stays unknown", async () => {
  assert.deepEqual(await methodAt([STORE, JDBC, use("((Store) value).save(\"x\")", [], "Object value")]), method(STORE, 4));
  assert.deepEqual(await methodAt([STORE, JDBC, use("Use.class.getName()", ["  String getName() { return null; }"])], "getName"), { kind: "outside", type: "java.lang.Class", module: "java.lang", exact: true });
  const plain = java("Plain.java", ["package app;", "", "class Plain {}"]);
  assert.deepEqual(await methodAt([STORE, JDBC, plain, use("new Plain() { void save(String v) {} void go() { this.save(\"x\"); } }")], "save", undefined, "this.save"), { kind: "unknown" });
});

test("a call on super is read in the direct superclass and runs without dispatch: a repository class's member, a type outside the repository, the root class; a qualified super is not read", async () => {
  const base = java("Base.java", ["package app;", "", "class Base {", "  void save(String value) {}", "}"]);
  const extending = (header: string, call = "super.save(\"x\")") => java("Use.java", ["package app;", "", `class Use ${header} {`, `  void run() { ${call}; }`, "  void save(String value) {}", "}"]);

  assert.deepEqual(await methodAt([base, extending("extends Base")]), { ...method(base, 4), exact: true });
  assert.deepEqual(await methodAt([base, extending("extends com.lib.Base")]), { kind: "outside", type: "com.lib.Base", module: "com.lib", exact: true });
  assert.deepEqual(await methodAt([base, extending("")]), { kind: "outside", type: "java.lang.Object", module: "java.lang", exact: true });
  assert.deepEqual(await methodAt([base, extending("extends Base", "Use.super.save(\"x\")")]), { kind: "unproven" });
});

test("a platform interface that declares no members leaves the receiver's method selectable, while a supertype with members or a homonym from another package still withholds it", async () => {
  const entity = (header: string, imports: readonly string[] = []) => java("Entity.java", ["package app;", ...imports, `class Entity ${header} {`, "  void save(String value) {}", "}"]);
  const select = (source: SourceFile) => methodAt([source, use("entity.save(\"x\")", [], "Entity entity")]);
  const imported = entity("implements Serializable", ["import java.io.Serializable;"]);

  assert.deepEqual(await select(imported), method(imported, 4));
  assert.deepEqual(await select(entity("implements Cloneable")), method(imported, 3));
  const comparable = entity("implements Comparable<Entity>");
  assert.deepEqual(await select(comparable), { kind: "unproven", candidates: [place(comparable, 3)], open: true });
  const vendor = entity("implements Serializable", ["import com.vendor.Serializable;"]);
  assert.deepEqual(await select(vendor), { kind: "unproven", candidates: [place(vendor, 4)], open: true });
});

test("an interface a declared generator emits and the sources do not hold leaves the implementing class's own, private and typed receivers selectable, and nothing it could declare", async () => {
  const GENERATOR: SourceFile = { path: "pom.xml", content: "<project><build><plugins><plugin><groupId>org.openapitools</groupId><artifactId>openapi-generator-maven-plugin</artifactId></plugin></plugins></build></project>" };
  const implementing = (call: string, heritage = "implements Api", members: readonly string[] = []) => java("Use.java", ["package app; import app.api.Api;", "", `class Use ${heritage} {`, `  void run(Store store) { ${call}; }`, ...members, "}"]);
  const select = (use: SourceFile, member: string, generated = true) => {
    const line = use.content.split("\n")[3]!;
    return createJavaNameBindings(createJavaParser, [STORE, JDBC, use], undefined, undefined, undefined, generated ? [GENERATOR] : []).receiverMethods([{ file: use.path, line: 4, column: line.indexOf("{ ") + 3, member }]).then(([found]) => found!);
  };
  const helped = implementing("helper(1)", "implements Api", ["  private void helper(int at) {}"]);
  const typed = implementing("store.save(\"x\")");

  assert.deepEqual(await select(typed, "save"), method(STORE, 4));
  assert.deepEqual(await select(helped, "helper"), method(helped, 5));
  assert.deepEqual(await select(typed, "save", false), { kind: "unproven" });
  assert.deepEqual(await select(helped, "helper", false), { kind: "unproven", candidates: [place(helped, 5)], open: true });
  assert.notEqual((await select(implementing("getRequest()"), "getRequest")).kind, "method");
  const alsoStore = implementing("save(\"x\")", "implements Api, Store", ["  public void save(String value) {}"]);
  assert.deepEqual(await select(alsoStore, "save"), { kind: "unproven", candidates: [place(STORE, 4), place(alsoStore, 5)], open: true });
  assert.deepEqual(await select({ ...typed, content: typed.content.replace("implements Api", "extends Api") }, "save"), { kind: "unproven" });
  assert.deepEqual(await select({ ...helped, content: helped.content.replace("implements Api", "extends Api") }, "helper"), { kind: "unproven", candidates: [place(helped, 5)], open: true });
  assert.deepEqual(await select({ ...typed, content: typed.content.replace("implements Api", "implements org.springframework.context.ApplicationListener<Object>") }, "save"), { kind: "unproven" });
});

test("a call no other declaration can take binds a variable-arity member, while an unsupported arity and an inaccessible private member remain unproven", async () => {
  const varargs = java("Store.java", ["package app;", "", "public interface Store {", "  void save(String... value);", "  Store find();", "}"]);
  const hidden = java("Plain.java", ["package app;", "", "class Plain {", "  private void save(String value) {}", "}"]);

  assert.deepEqual(await methodAt([STORE, JDBC, use("store.save(\"x\", \"y\")")]), { kind: "unproven" });
  assert.deepEqual(await methodAt([varargs, use("store.save(\"x\")")]), method(varargs, 4));
  assert.deepEqual(await methodAt([hidden, use("plain.save(\"x\")", [], "Plain plain")]), { kind: "unproven" });
});

test("a call of a method of Object names the redeclaration nearest up the class chain of a closed hierarchy, and nothing where Object's own or a generated one may be the member", async () => {
  const base = java("Base.java", ["package app;", "", "class Base {", "  public String toString() { return \"\"; }", "  public boolean equals(Object other) { return true; }", "}"]);
  const childOf = (header: string, body = "") => java("Child.java", ["package app;", "", `${header} {${body}}`]);
  const child = childOf("class Child extends Base");
  const onChild = (call: string) => use(call, [], "Child child, Object other");
  const unproven = { kind: "unproven" };
  assert.deepEqual(await methodAt([base, child, onChild("child.toString()")], "toString"), method(base, 4));
  assert.deepEqual(await methodAt([base, child, onChild("child.equals(other)")], "equals"), method(base, 5));
  assert.deepEqual(await methodAt([base, child, onChild("child.hashCode()")], "hashCode"), unproven);

  const overloaded = childOf("class Child extends Base", " public boolean equals(Child other) { return false; } ");
  assert.deepEqual(await methodAt([base, overloaded, onChild("child.equals(other)")], "equals"), unproven);
  const variable = childOf("class Child extends Base", " public boolean equals(Object... other) { return false; } ");
  assert.deepEqual(await methodAt([base, variable, onChild("child.equals(other)")], "equals"), unproven);
  const stated = java("Base.java", ["package app;", "", "interface Base {", "  String toString();", "}"]);
  assert.deepEqual(await methodAt([stated, childOf("class Child implements Base"), onChild("child.toString()")], "toString"), unproven);
  assert.deepEqual(await methodAt([childOf("interface Child", " String toString(); "), onChild("child.toString()")], "toString"), unproven);
  const open = childOf("class Child extends Thread", " public String toString() { return \"\"; } ");
  assert.deepEqual(await methodAt([open, onChild("child.toString()")], "toString"), unproven);
  assert.deepEqual(await methodAt([base, childOf("@lombok.Data class Child extends Base"), onChild("child.toString()")], "toString"), unproven);
  const below = java("Below.java", ["package app;", "", "@lombok.ToString class Below extends Child {}"]);
  assert.deepEqual(await methodAt([base, child, below, onChild("child.toString()")], "toString"), unproven);
  assert.deepEqual(await methodAt([base, child, below, onChild("child.equals(other)")], "equals"), method(base, 5));
  const overloading = java("Below.java", ["package app;", "", "@lombok.ToString class Below extends Child { String toString(int width) { return \"\"; } }"]);
  assert.deepEqual(await methodAt([base, child, overloading, onChild("child.toString()")], "toString"), unproven);
});

test("a bare call of a method of Object in a class body the project does not place never names the enclosing class's", async () => {
  const redeclared = ["  public String toString() { return \"\"; }"];
  assert.deepEqual(await methodAt([use("toString()", redeclared, "")], "toString"), method(use("toString()", redeclared, ""), 5));
  const local = use("class Local { void go() { toString(); } }", redeclared, "");
  assert.deepEqual(await methodAt([local], "toString", undefined, "toString()"), { kind: "unproven" });
  const anonymous = use("new Runnable() { public void run() { toString(); } }", redeclared, "");
  assert.deepEqual(await methodWith(librariesOf(), [anonymous], "toString", "toString()"), { kind: "outside", type: "java.lang.Runnable", module: "java.lang", exact: true });
});

test("a bare call in the body of an enum constant names no method of the enum where that body declares the name", async () => {
  const kind = (body: string) => java("Use.java", ["package app;", "", "enum Use {", `  A { void go() { step(); } ${body} };`, "  void step() {}", "}"]);
  assert.deepEqual(await methodAt([kind("")], "step", undefined, "step()"), method(kind(""), 5));
  assert.deepEqual(await methodAt([kind("void step() {}")], "step", undefined, "step()"), { kind: "unproven" });
});

test("members whose parameter types settle to different types are distinct overloads, and the same type however spelled is one signature", async () => {
  const value = java("Value.java", ["package app;", "", "public class Value {}"]);
  const homonym = java("other/Value.java", ["package app.other;", "", "public class Value {}"]);
  const base = java("Base.java", ["package app;", "", "public class Base {", "  public void save(Value value) {}", "}"]);
  const overload = java("other/Sub.java", ["package app.other;", "", "public class Sub extends app.Base {", "  public void save(Value value) {}", "}"]);
  const override = java("other/Sub.java", ["package app.other;", "", "import app.Value;", "", "public class Sub extends app.Base {", "  public void save(Value value) {}", "}"]);
  const call = java("Use.java", ["package app;", "", "class Use {", "  void run(app.other.Sub sub, Value value) { sub.save(value); }", "}"]);

  assert.deepEqual(await methodAt([value, homonym, base, overload, call]), method(base, 4));
  assert.deepEqual(await methodAt([value, homonym, base, override, call]), method(override, 6));
});

test("a call on a receiver a type variable types names, as a dependence only, the method of the variable's one bound the repository declares; no bound or an intersection names none, and a bound outside the repository is that outside type", async () => {
  const named = java("Named.java", ["package app;", "", "public interface Named {", "  String name();", "}"]);
  const typed = (parameters: string, call = "item.save(\"x\")") => java("Use.java", ["package app;", "", `class Use${parameters} {`, `  void run(T item) { ${call}; }`, "}"]);
  const generic = java("Use.java", ["package app;", "", "class Use {", "  <T extends Store> void run(T item) { item.save(\"x\"); }", "}"]);

  assert.deepEqual(await methodAt([STORE, JDBC, typed("<T extends Store>")]), { ...method(STORE, 4), bound: true });
  assert.deepEqual(await methodAt([STORE, JDBC, generic]), { ...method(STORE, 4), bound: true });
  assert.deepEqual(await methodAt([STORE, JDBC, named, typed("<T extends Store & Named>")]), { kind: "unproven" });
  assert.deepEqual(await methodAt([STORE, JDBC, typed("<T>")]), { kind: "unproven" });
  assert.deepEqual(await methodAt([STORE, JDBC, typed("<T extends Runnable>", "item.run()")], "run"), { kind: "outside", type: "java.lang.Runnable", module: "java.lang" });
});

test("a call on an inherited member a type variable of another class types names no method, since the type below its bound may declare, overload or inherit another", async () => {
  const holder = (bound: string) => java("Holder.java", ["package app;", "", `class Holder<T extends ${bound}> { T first; }`]);
  const below = (bound: string, call: string) => java("Use.java", ["package app;", "", `class Use<U extends ${bound}> extends Holder<U> {`, `  void run() { ${call}; }`, "}"]);

  assert.deepEqual(await methodAt([STORE, JDBC, holder("Store"), below("Jdbc", "first.save(\"x\")")]), { kind: "unproven" });
  assert.deepEqual(await methodAt([STORE, JDBC, holder("Runnable"), below("Runnable", "first.run()")], "run"), { kind: "unproven" });
});

test("a call on a parameter, a stated local, a field or a repository method's declared return of a type outside the repository is that type, by its qualified name (ADR-0079 decision 4)", async () => {
  const lib = java("Lib.java", ["package app;", "", "class Lib {", "  java.util.Map<String, String> values() { return null; }", "}"]);
  const outside = (type: string) => ({ kind: "outside", type, module: type.slice(0, type.lastIndexOf(".")) });

  assert.deepEqual(await methodAt([use("map.get(\"k\")", [], "java.util.Map<String, String> map")], "get"), outside("java.util.Map"));
  assert.deepEqual(await methodAt([use("node.get()", [], "com.lib.Node node")], "get"), outside("com.lib.Node"));
  assert.deepEqual(await methodAt([use("java.util.Optional<String> local = null; local.get()", [], "")], "get", undefined, "local.get"), { ...outside("java.util.Optional"), exact: true });
  assert.deepEqual(await methodAt([use("this.cache.get(\"k\")", ["  private java.util.Map<String, String> cache;"], "")], "get"), outside("java.util.Map"));
  assert.deepEqual(await methodAt([lib, use("lib.values().get(\"k\")", [], "Lib lib")], "get"), outside("java.util.Map"));
});

test("a static call on a type name outside the repository, an array receiver and a read that proves no binding are no outside receiver", async () => {
  assert.deepEqual(await methodAt([use("java.nio.file.Paths.get(\"a\")", [], "")], "get"), { kind: "unproven" });
  assert.deepEqual(await methodAt([use("lib.names().clone()", [], "Lib lib"), java("Lib.java", ["package app;", "", "class Lib {", "  String[] names() { return null; }", "}"])], "clone"), { kind: "unproven" });
  assert.deepEqual(await methodAt([use("map.get(\"k\")", [], "java.util.Map<String, String> map")], "get", KOTLIN([use("x", [], "")])), unreadKotlin);
});

test("a receiver declared as a platform interface that declares no member is no outside receiver: the supertypes leave it out, so a class implementing it may run", async () => {
  assert.deepEqual(await methodAt([use("id.toString()", [], "java.io.Serializable id")], "toString"), { kind: "unproven" });
});

test("an enum without bodied constants names its method, and a bodied constant keeps it unproven", async () => {
  const kinds = java("Kinds.java", ["package app;", "", "enum Kinds {", "  ONE;", "  void save(String value) {}", "}"]);

  assert.deepEqual(await methodAt([kinds, use("kinds.save(\"x\")", [], "Kinds kinds")]), method(kinds, 5));
  assert.deepEqual(await methodAt([kinds, use("Kinds.ONE.save(\"x\")", [], "")]), method(kinds, 5));
  const bodied = { ...kinds, content: kinds.content.replace("ONE;", "ONE { void save(String value) {} };") };
  assert.deepEqual(await methodAt([bodied, use("kinds.save(\"x\")", [], "Kinds kinds")]), { kind: "unproven" });
});

test("an unread superclass may supply a fixed-arity method before a declared varargs method", async () => {
  const child = java("Child.java", ["package app;", "import lib.External;", "public class Child extends External {", "  public void m(int... values) {}", "}"]);
  const call = use("child.m()", [], "Child child");
  assert.deepEqual(await methodAt([child, call], "m"), { kind: "unproven" });
  const fixed = java("Child.java", ["package app;", "import lib.External;", "public class Child extends External {", "  public void m(int... values) {}", "  public void m() {}", "}"]);
  assert.deepEqual(await methodAt([fixed, call], "m"), method(fixed, 5));
});

test("an unread supertype withholds declaration selection; runtime replacements and aspects are dispatch obligations", async () => {
  const plain = java("Plain.java", ["package app;", "", "class Plain {", "  void save(String value) {}", "}"]);
  const framework = java("Plain.java", ["package app;", "", "class Plain extends java.util.ArrayList<String> {", "  void save(String value) {}", "}"]);
  const anonymous = java("Wiring.java", ["package app;", "", "class Wiring {", "  Plain make() { return new Plain() { void save(String value) {} }; }", "}"]);
  const elsewhere = java("Elsewhere.java", ["package app;", "", "class Elsewhere extends java.util.ArrayList<String> {", "  Runnable task = () -> {};", "  Object other = new Object() {};", "}"]);
  const aspect = java("Logging.java", ["package app;", "", "@org.aspectj.lang.annotation.Aspect", "class Logging {}"]);
  const call = use("plain.save(\"x\")", [], "Plain plain");

  assert.deepEqual(await methodAt([plain, elsewhere, call]), method(plain, 4));
  assert.deepEqual(await methodAt([framework, call]), { kind: "unproven", candidates: [place(framework, 4)], open: true });
  assert.deepEqual(await methodAt([plain, anonymous, call]), method(plain, 4));
  assert.deepEqual(await methodAt([plain, aspect, call]), method(plain, 4));
});

test("an annotation by which a processor adds overloads or rewrites calls proves no method; a source that does not parse, a JVM source no extractor reads or a dynamic proxy leaves the call unproven", async () => {
  const delegating = java("Holder.java", ["package app;", "", "class Holder {", "  @lombok.experimental.Delegate private java.util.List<String> items;", "}"]);
  const broken = java("Broken.java", ["package app;", "", "class Broken {"]);
  const proxy = java("Proxies.java", ["package app;", "", "import java.lang.reflect.Proxy;", "", "class Proxies {", "  Object make() { return Proxy.newProxyInstance(null, null, null); }", "}"]);
  const sources = [STORE, JDBC, use("store.save(\"x\")")];

  assert.deepEqual(await methodAt([...sources, delegating]), { kind: "unproven", repositoryWide: true, causes: [{ kind: "call-rewriting", path: delegating.path, line: 4 }] });
  assert.deepEqual(await methodAt([...sources, broken]), { kind: "unproven", repositoryWide: true, causes: [{ kind: "unparsed-source", path: broken.path, line: withJavaSources(await createJavaParser(), (parse) => parse([broken]).unparsed[0]!.line) }] });
  assert.deepEqual(await methodAt(sources, "save", KOTLIN(sources)), unreadKotlin);
  assert.deepEqual(await methodAt([...sources, proxy]), { kind: "unproven", repositoryWide: true, causes: [3, 6].map((line) => ({ kind: "dynamic-implementation", path: proxy.path, line })) });
});

test("unread sources withhold declared receiver proof, a bare call without a declared type and a call on super included", async () => {
  const statics = java("Util.java", ["package app;", "", "class Util {", "  static void save(String value) {}", "}"]);
  const plain = java("Plain.java", ["package app;", "", "class Plain {", "  Store store;", "  void save(String value) {}", "}"]);
  const at = async (sources: readonly SourceFile[], start = "") => methodAt(sources, "save", KOTLIN(sources), start);

  assert.deepEqual(await at([STORE, use("var local = store; local.save(\"x\")")], "local.save"), unreadKotlin);
  assert.deepEqual(await at([STORE, plain, use("plain.store.save(\"x\")", [], "Plain plain")]), unreadKotlin);
  assert.deepEqual(await at([STORE, use("java.util.List.of(store).get(0).save(\"x\")")]), unreadKotlin);
  assert.deepEqual(await at([STORE, use("missing.save(\"x\")")]), unreadKotlin);
  assert.deepEqual(await at([STORE, statics, use("Util.save(\"x\")")]), unreadKotlin);
  assert.deepEqual(await at([STORE, statics, use("Util.save(\"x\")", ["  Store Util;"])]), unreadKotlin);
  assert.deepEqual(await at([STORE, statics, use("Store Util = store; Util.save(\"x\")")], "Util.save"), unreadKotlin);
  assert.deepEqual(await at([plain, use("save(\"x\")", ["  void save(String value) {}"])]), unreadKotlin);
  assert.deepEqual(await at([plain, use("this.save(\"x\")", ["  void save(String value) {}"])]), unreadKotlin);
  assert.deepEqual(await at([plain, use("super.save(\"x\")")]), unreadKotlin);
});

/** The constructor a `super(...)` or `this(...)` written on `line` of `source` names, by the column it starts at. */
async function chainedAt(sources: readonly SourceFile[], source: SourceFile, line: number, keyword: "super" | "this"): Promise<ReceiverMethod> {
  const column = source.content.split("\n")[line - 1]!.indexOf(`${keyword}(`) + 1;
  const [found] = await createJavaNameBindings(createJavaParser, sources).receiverMethods([{ file: source.path, line, column, member: keyword }]);
  return found!;
}

test("super(...) and this(...) select a constructor by applicability", async () => {
  const a = java("A.java", ["package app;", "", "public class A {", "  public A(int a) {}", "  public A(int a, int b) {}", "}"]);
  const b = java("B.java", ["package app;", "", "public class B extends A {", "  public B() { super(1); }", "  public B(String s) { this(); }", "}"]);
  const overloaded = java("A.java", ["package app;", "", "public class A {", "  public A(int a) {}", "  public A(String a) {}", "}"]);

  assert.deepEqual(await chainedAt([a, b], b, 4, "super"), method(a, 4));
  assert.deepEqual(await chainedAt([a, b], b, 5, "this"), method(b, 4));
  assert.deepEqual(await chainedAt([overloaded, b], b, 4, "super"), method(overloaded, 4));
});

test("this(...) in a record names its declared constructor of the call's arity, a compact canonical constructor by the record's components, and none for an implicit canonical one", async () => {
  const compact = java("R.java", ["package app;", "", "public record R(int a, int b) {", "  public R(int a) { this(a, 0); }", "  public R() { this(1); }", "  public R { System.out.println(a); }", "}"]);
  const implicit = java("V.java", ["package app;", "", "public record V(int a) {", "  public V() { this(0); }", "}"]);

  assert.deepEqual(await chainedAt([compact], compact, 4, "this"), method(compact, 6));
  assert.deepEqual(await chainedAt([compact], compact, 5, "this"), method(compact, 4));
  assert.deepEqual(await chainedAt([implicit], implicit, 4, "this"), { kind: "unknown" });
});

test("two overloads of an argument's settled type bind the exact match, never both and never by arity", async () => {
  const owner = java("Owner.java", ["package app;", "", "public class Owner {}"]);
  const port = java("Port.java", ["package app;", "", "interface Port {", "  Owner find(String id);", "  Owner find(Long id);", "}"]);
  const both = java("Both.java", ["package app;", "", "interface Left { Owner find(String id); }", "interface Right { Owner find(String id); }", "interface Both extends Left, Right {}"]);

  assert.deepEqual(await methodAt([owner, port, use("port.find(\"7\")", [], "Port port")], "find"), method(port, 4));
  assert.deepEqual(await methodAt([owner, port, use("port.find(value)", [], "Port port, Object value")], "find"), { kind: "unproven", candidates: [place(port, 4), place(port, 5)] });
  assert.deepEqual(await methodAt([owner, both, use("both.find(\"7\")", [], "Both both")], "find"), { kind: "unproven", candidates: [place(both, 3), place(both, 4)] });
});

test("an unproven receiver names the declarations of the call's arity its type offers, and none where no member takes that arity", async () => {
  const port = java("Port.java", ["package app;", "", "interface Port {", "  Store find(String id);", "  Store find(Long id);", "}"]);

  assert.deepEqual(await methodAt([STORE, port, use("port.find(1)", [], "Port port")], "find"), { kind: "unproven", candidates: [place(port, 4), place(port, 5)] });
  assert.deepEqual(await methodAt([STORE, port, use("port.find()", [], "Port port")], "find"), { kind: "unproven" });
});

test("an exact match binds among public overloads of one package, the caller's own", async () => {
  const overloads = java("C.java", ["package app;", "", "public class C {", "  public void f(String x) {}", "  public void f(Object x) {}", "}"]);

  assert.deepEqual(await methodAt([overloads, use("c.f(\"x\")", [], "C c")], "f"), method(overloads, 4));
});

test("a call binds only an overload the caller can reach: a package-private one of another package is no candidate, so the public overload it hides binds", async () => {
  const library = javaIn("a", "C.java", ["package a;", "", "public class C {", "  void f(String x) {}", "  public void f(Object x) {}", "}"]);
  const caller = javaIn("b", "Use.java", ["package b;", "", "class Use {", "  void run(a.C c) { c.f(\"x\"); }", "}"]);

  assert.deepEqual(await methodAt([library, caller], "f"), method(library, 5));
});

test("generic overloads prove no exact match, since a raw argument is applicable to each by unchecked conversion and javac finds the call ambiguous", async () => {
  const generic = java("C.java", ["package app;", "", "class C {", "  void f(java.util.List<String> x) {}", "  void f(java.util.Collection<Integer> x) {}", "}"]);

  assert.deepEqual(await methodAt([generic, use("c.f(raw)", [], "C c, java.util.List raw")], "f"), { kind: "unproven", candidates: [place(generic, 4), place(generic, 5)] });
});

test("a plain argument still binds its exact overload beside a generic one, since no unchecked conversion makes the call ambiguous", async () => {
  const plain = java("C.java", ["package app;", "", "class C {", "  void f(String x) {}", "  void f(java.util.List<String> x) {}", "}"]);
  const protectedSame = java("Base.java", ["package app;", "", "public class Base {", "  protected void f(String x) {}", "  public void f(Object x) {}", "}"]);

  assert.deepEqual(await methodAt([plain, use("c.f(s)", [], "C c, String s")], "f"), method(plain, 4));
  assert.deepEqual(await methodAt([protectedSame, use("base.f(\"x\")", [], "Base base")], "f"), method(protectedSame, 4));
});

test("a call on a type name binds only a static method: the instance overload the arguments select is no fallback, while a static one binds", async () => {
  const mixed = java("C.java", ["package app;", "", "class C {", "  static void f(Object x) {}", "  void f(String x) {}", "}"]);
  const statically = java("C.java", ["package app;", "", "class C {", "  static void f(String x) {}", "  void f(Object x) {}", "}"]);

  assert.deepEqual(await methodAt([mixed, use("C.f(\"x\")", [], "")], "f"), { kind: "unproven" });
  assert.deepEqual(await methodAt([statically, use("C.f(\"x\")", [], "")], "f"), method(statically, 4));
});

test("given derived facts, a second reader over the same sources answers the same sites without parsing them again", async () => {
  const kept = new Map<string, string>();
  const facts: DerivedFacts = {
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
  let parsed = 0;
  const counting = async () => {
    const parser = await createJavaParser();
    return { ...parser, parse: (file: Parameters<typeof parser.parse>[0]) => (parsed += 1, parser.parse(file)) };
  };
  const sources = [STORE, JDBC, use("store.save(\"x\")")];
  const sites = [{ file: sources[2]!.path, line: 4, column: sources[2]!.content.split("\n")[3]!.indexOf("{ ") + 3, member: "save" }];

  const first = await createJavaNameBindings(counting, sources, undefined, facts).receiverMethods(sites);
  const afterFirst = parsed;
  const again = await createJavaNameBindings(counting, sources.map((source) => ({ ...source })), undefined, facts).receiverMethods(sites);

  assert.deepEqual(first, [method(STORE, 4)]);
  assert.deepEqual(again, first);
  assert.equal(parsed, afterFirst);
});

const OVERLOADED_PORT = java("Port.java", ["package app;", "public interface Port {", "  void save(String value);", "  void save(String value, int times);", "}"]);
const OVERLOADING_IMPL = java("Impl.java", ["package app;", "public class Impl implements Port {", "  public void save(String value) {}", "  public void save(String value, int times) {}", "}"]);
const GENERIC_BOX = java("Box.java", ["package app;", "public interface Box<T> {", "  void put(T value);", "}"]);
const GENERIC_CRATE = java("Crate.java", ["package app;", "public class Crate implements Box<String> {", "  public void put(String value) {}", "}"]);

test("a Java method names the supertype declaration of its own signature, a generic one by the argument its clause states", async () => {
  const answers = await createJavaNameBindings(createJavaParser, [OVERLOADED_PORT, OVERLOADING_IMPL, GENERIC_BOX, GENERIC_CRATE]).implementedDeclarations([
    { file: OVERLOADING_IMPL.path, start: 3, name: "save" },
    { file: OVERLOADING_IMPL.path, start: 4, name: "save" },
    { file: GENERIC_CRATE.path, start: 3, name: "put" },
  ]);
  assert.deepEqual(answers, [
    { kind: "declarations", declarations: [{ file: OVERLOADED_PORT.path, start: 3, nameLine: 3 }] },
    { kind: "declarations", declarations: [{ file: OVERLOADED_PORT.path, start: 4, nameLine: 4 }] },
    { kind: "declarations", declarations: [place(GENERIC_BOX, 3)] },
  ]);
});

test("a method implements a declaration whose signature or its erasure is its own as a member of its class, and an argument no clause settles leaves it unknown", async () => {
  const implemented = async (port: string, header: string, member: string, extra: readonly SourceFile[] = []) => {
    const contract = java("Port.java", ["package app;", `interface ${port}`]);
    const impl = java("Impl.java", ["package app;", `class Impl${header} {`, `  ${member}`, "}"]);
    const types = java("Types.java", ["package app;", "class Order {}", "class Invoice {}"]);
    const [answer] = await createJavaNameBindings(createJavaParser, [contract, impl, types, ...extra]).implementedDeclarations([{ file: impl.path, start: 3, name: "put" }]);
    return answer!.kind === "unknown" ? "unknown" : answer!.declarations.length;
  };

  assert.equal(await implemented("Port<T> { void put(T value); }", "<X extends Order> implements Port<X>", "public void put(X value) {}"), 1, "the same variable");
  assert.equal(await implemented("Port<T> { void put(T value); }", "<X extends Order> implements Port<X>", "public void put(Order value) {}"), 1, "the erasure of a bounded variable");
  assert.equal(await implemented("Port { <T> void put(T value); }", " implements Port", "public <S> void put(S value) {}"), 1, "a method's own variables correspond by position");
  assert.equal(await implemented("Port { <T extends Order> void put(T value); }", " implements Port", "public <S> void put(S value) {}"), "unknown", "a bound may tell them apart");
  const arrays = [java("Arrays.java", ["package app;", "interface Arrays<U> extends Port<U[]> {}"])];
  assert.equal(await implemented("Port<T> { void put(T[] value); }", " implements Arrays<Order[]>", "public void put(Order[][][] value) {}", arrays), 1, "dimensions add up");
  assert.equal(await implemented("Port<T> { void put(T value); }", " implements Port<Order>", "public void put(Invoice value) {}"), 0);
  assert.equal(await implemented("Port<T> { void put(T value); }", "<X, Y> implements Port<X>", "public void put(Y value) {}"), "unknown", "two variables");
  assert.equal(await implemented("Port<T> { void put(T value); }", " implements Port", "public void put(Order value) {}"), "unknown", "a raw supertype");
  assert.equal(await implemented("Port<T> { void put(T value); }", " implements Port<@NonNull Order>", "public void put(Order value) {}"), "unknown", "an annotated argument");
  assert.equal(await implemented("Port<T> { void put(T value); }", " implements Port", "public void put(Object value) {}"), 1, "the erasure a raw supertype declares");
  assert.equal(await implemented("Port<T> { void put(T value); }", " implements Port<Text>", "public void put(Order value) {}"), 0, "an unresolved name is no type of another simple name");
  const hidden = [java("other/Base.java", ["package app.other;", "public class Base<T> { void put(T value) {} }"])];
  assert.equal(await implemented("Port {}", " extends app.other.Base<Order>", "public void put(Order value) {}", hidden), "unknown", "package access ends at the package");
  const far = [java("other/Far.java", ["package app.other;", "public interface Far extends app.Port<Text> {}"])];
  assert.equal(await implemented("Port<T> { void put(T value); }", " implements app.other.Far", "public void put(Text value) {}", far), "unknown", "one spelling two files read from different unresolved contexts");
});

test("a class type variable in a parameter is the type the receiver states for it, and stays undecided where it states none", async () => {
  const base = java("Base.java", ["package app;", "class Base<K, E> {", "  void save(E value) {}", "  void save(String value) {}", "}"]);
  const mid = java("Mid.java", ["package app;", "class Mid<T> extends Base<Long, T> {}"]);
  const order = java("Order.java", ["package app;", "class Order {}"]);
  const impl = java("Impl.java", ["package app;", "class Impl extends Mid<Order> {}"]);
  const fixed = java("Fixed.java", ["package app;", "class Fixed<T> extends Base<Long, Order> {}"]);
  const saved = (receiver: string) => methodAt([base, mid, order, impl, fixed, use("r.save(order)", [], `${receiver} r, Order order`)]);
  const undecided = { kind: "unproven", candidates: [place(base, 3)] };

  assert.deepEqual(await saved("Impl"), method(base, 3), "by the clauses of the receiver's hierarchy");
  assert.deepEqual(await saved("Mid<Order>"), method(base, 3), "by the receiver's own argument through a clause");
  assert.deepEqual(await saved("Mid"), undecided, "raw");
  assert.deepEqual(await saved("Mid<? extends Order>"), undecided, "a wildcard");
  assert.deepEqual(await saved("Fixed<?>"), method(base, 3), "a clause that needs none of the receiver's arguments");
  assert.deepEqual(await saved("Fixed"), undecided, "the supertypes of a raw receiver are raw");
  const bounded = java("Use.java", ["package app;", "", "class Use {", "  <T extends Impl> void run(T r, Order order) { r.save(order); }", "}"]);
  assert.deepEqual(await methodAt([base, mid, order, impl, bounded]), undecided, "a receiver a type variable types");
});

test("an argument that is a type variable of the caller is the variable, not its bound, and a parameter that excludes a candidate still does under a raw receiver", async () => {
  const base = java("Base.java", ["package app;", "class Base<E> {", "  void save(E value) {}", "  void save(Object value) {}", "  void put(E value, Order order) {}", "  void put(E value, int count) {}", "}"]);
  const order = java("Order.java", ["package app;", "class Order {}"]);
  const caller = (bound: string) => java("Use.java", ["package app;", "", `class Use<T extends ${bound}> {`, `  void run(Base<T> r, ${bound} value) { r.save(value); }`, "}"]);

  assert.deepEqual(await methodAt([base, order, caller("Order")]), { kind: "unproven", candidates: [place(base, 3), place(base, 4)] });
  assert.deepEqual(await methodAt([base, caller("Number")]), { kind: "unproven", candidates: [place(base, 3), place(base, 4)] });
  assert.deepEqual(await methodAt([base, order, use("r.put(r, order)", [], "Base r, Order order")], "put"), { kind: "unproven", candidates: [place(base, 5)] });
});

const NARROWING_IMPL = java("Narrow.java", ["package app;", "public class Narrow implements Port {", "  public void save(int value) {}", "}"]);
const REMOTE_IMPL = java("RemoteImpl.java", ["package app;", "import com.acme.Remote;", "public class RemoteImpl implements Remote {", "  public void save(int value) {}", "}"]);
const REPOSITORY = java("UserRepository.java", ["package app;", "import org.springframework.data.jpa.repository.JpaRepository;", "public interface UserRepository extends JpaRepository<String, Long> {", "  int count(int value);", "}"]);

test("a method whose complete hierarchy holds no member of its signature answers an established empty list", async () => {
  const answers = await createJavaNameBindings(createJavaParser, [OVERLOADED_PORT, NARROWING_IMPL]).implementedDeclarations([
    { file: NARROWING_IMPL.path, start: 3, name: "save" },
  ]);
  assert.deepEqual(answers, [{ kind: "declarations", declarations: [] }]);
});

test("a method whose hierarchy names a type the sources do not declare is unknown, since that type may declare the contract", async () => {
  const answers = await createJavaNameBindings(createJavaParser, [OVERLOADED_PORT, REMOTE_IMPL]).implementedDeclarations([
    { file: REMOTE_IMPL.path, start: 4, name: "save" },
  ]);
  assert.deepEqual(answers, [{ kind: "unknown" }]);
});

test("a repository method whose supertypes are framework interfaces names no contract, since no library type extends a repository type", async () => {
  const answers = await createJavaNameBindings(createJavaParser, [OVERLOADED_PORT, REPOSITORY]).implementedDeclarations([
    { file: REPOSITORY.path, start: 4, name: "count" },
  ]);
  assert.deepEqual(answers, [{ kind: "declarations", declarations: [] }]);
});

const WILDCARD_IMPL = java("WildcardImpl.java", ["package web;", "import app.*;", "public class WildcardImpl implements Port {", "  public void save(int value) {}", "}"]);

test("a method whose repository contract is reached through a wildcard import is unknown, not an empty answer", async () => {
  const answers = await createJavaNameBindings(createJavaParser, [OVERLOADED_PORT, WILDCARD_IMPL]).implementedDeclarations([
    { file: WILDCARD_IMPL.path, start: 3, name: "save" },
  ]);
  assert.deepEqual(answers, [{ kind: "unknown" }]);
});

test("references select only a unique member or constructor without using invocation arity", async () => {
  const unique = java("Target.java", ["package app;", "class Target {", "  Target(String x) {}", "  void save(String x) {}", "}"]);
  const overloaded = java("Target.java", ["package app;", "class Target {", "  Target(String x) {}", "  Target() {}", "  void save(String x) {}", "  void save() {}", "}"]);
  assert.deepEqual(await methodAt([unique, use("consume(target::save)", [], "Target target")], "save", undefined, "target::save"), method(unique, 4));
  assert.deepEqual(await methodAt([unique, use("consume(Target::new)", [], "")], "Target", undefined, "Target::new"), method(unique, 3));
  assert.deepEqual(await methodAt([unique, use("consume(Target::save)", [], "")], "save", undefined, "Target::save"), method(unique, 4));
  const self = use("consume(this::save)", ["  void save(String x) {}"], "");
  assert.deepEqual(await methodAt([self], "save", undefined, "this::save"), method(self, 5));
  assert.deepEqual(await methodAt([overloaded, use("consume(target::save)", [], "Target target")], "save", undefined, "target::save"), { kind: "unproven", candidates: [place(overloaded, 5), place(overloaded, 6)] });
  assert.deepEqual(await methodAt([overloaded, use("consume(Target::new)", [], "")], "Target", undefined, "Target::new"), { kind: "unproven", candidates: [place(overloaded, 3), place(overloaded, 4)] });
});

test("constructor references preserve private and package accessibility", async () => {
  const hidden = java("Target.java", ["package app;", "public class Target {", "  private Target(String x) {}", "}"]);
  const packageLocal = java("other/Target.java", ["package app.other;", "public class Target {", "  Target(String x) {}", "}"]);
  const caller = use("consume(Target::new)", [], "");
  assert.deepEqual(await methodAt([hidden, caller], "Target", undefined, "Target::new"), { kind: "unproven" });
  assert.deepEqual(await methodAt([packageLocal, use("consume(app.other.Target::new)", [], "")], "Target", undefined, "app.other.Target::new"), { kind: "unproven", candidates: [] });
});

const REPOSITORY_IMPORT = "import org.springframework.data.jpa.repository.JpaRepository;";
const orders = (imports: readonly string[], header: string, members: readonly string[] = []) => [
  java("Order.java", ["package app;", "class Order {}"]),
  java("Orders.java", ["package app;", ...imports, `interface Orders ${header} {`, ...members, "}"]),
];
const repositoryCall = (call: string, sources: readonly SourceFile[], member: string) => methodAt([...sources, use(call, [], "Orders orders, Order order, String text")], member);

test("a call on a repository interface whose every outside parent is the Spring Data vocabulary is generated when it names a body-less repository method or a vocabulary operation nothing redeclares", async () => {
  const derived = ["  Order findByCode(String code);", "  @org.springframework.data.jpa.repository.Query(\"select o from Order o\") Order custom();"];
  const sources = orders([REPOSITORY_IMPORT], "extends JpaRepository<Order, Long>", derived);
  assert.deepEqual(await repositoryCall("orders.findByCode(text)", sources, "findByCode"), { kind: "generated" });
  assert.deepEqual(await repositoryCall("orders.custom()", sources, "custom"), { kind: "generated" });
  assert.deepEqual(await repositoryCall("orders.findById(1L)", sources, "findById"), { kind: "generated" });
  assert.deepEqual(await repositoryCall("orders.save(order)", sources, "save"), { kind: "generated" });
  assert.deepEqual(await repositoryCall("orders.findByCode(text).get()", sources, "findByCode"), { kind: "generated" });
  const wildcard = orders(["import org.springframework.data.jpa.repository.*;"], "extends JpaRepository<Order, Long>", derived);
  assert.deepEqual(await repositoryCall("orders.findByCode(text)", wildcard, "findByCode"), { kind: "generated" });
});

test("a default method of a repository interface is a child, not a generated member", async () => {
  const sources = orders([REPOSITORY_IMPORT], "extends JpaRepository<Order, Long>", ["  default Order named() { return null; }"]);
  assert.deepEqual(await repositoryCall("orders.named()", sources, "named"), method(sources[1]!, 4));
});

test("a repository member stays unproven among the declarations of its arity when the hierarchy has a parent outside the vocabulary, the interface has no Spring Data parent, the repository redeclares the operation, or no signature settles overloads", async () => {
  const derived = ["  Order findByCode(String code);"];
  const cases: readonly [string, readonly string[], string, readonly string[], string, readonly number[]][] = [
    ["a custom fragment parent", [REPOSITORY_IMPORT, "import vendor.Fragment;"], "extends JpaRepository<Order, Long>, Fragment", derived, "orders.findByCode(text)", [5]],
    ["an unresolved parent", [], "extends Fragment", derived, "orders.findByCode(text)", [3]],
    ["a look-alike parent of another package", ["import vendor.JpaRepository;"], "extends JpaRepository<Order, Long>", derived, "orders.findByCode(text)", [4]],
    ["a redeclared operation", [REPOSITORY_IMPORT], "extends JpaRepository<Order, Long>", ["  <S extends Order> S save(S entity);"], "orders.save(order)", [4]],
    ["two overloads no signature settles", [REPOSITORY_IMPORT], "extends JpaRepository<Order, Long>", ["  Order findByCode(String code);", "  Order findByCode(Long code);"], "orders.findByCode(order.code())", [4, 5]],
  ];
  for (const [label, imports, header, members, call, lines] of cases) {
    const member = call.slice(call.indexOf(".") + 1, call.indexOf("("));
    const sources = orders(imports, header, members);
    assert.deepEqual(await repositoryCall(call, sources, member), { kind: "unproven", candidates: lines.map((line) => place(sources[1]!, line)), open: true }, label);
  }
});

test("a repository member is generated only for an interface receiver the declared type states, not a class, a type variable or a type name", async () => {
  const header = "extends JpaRepository<Order, Long>";
  const members = ["  Order findByCode(String code);"];
  const sources = orders([REPOSITORY_IMPORT], header, members);
  const unproven = { kind: "unproven" };
  const klass = [sources[0]!, java("Orders.java", ["package app;", REPOSITORY_IMPORT, "abstract class Orders implements JpaRepository<Order, Long> {", "  abstract Order findByCode(String code);", "}"])];
  assert.deepEqual(await repositoryCall("orders.findByCode(text)", klass, "findByCode"), { kind: "unproven", candidates: [place(klass[1]!, 4)], open: true });
  assert.deepEqual(await methodAt([...sources, use("repository.findByCode(text)", [], "R repository, String text")].map((source) => source.path.endsWith("/Use.java") ? { ...source, content: source.content.replace("void run(", "<R extends Orders> void run(") } : source), "findByCode"), { kind: "unproven", candidates: [place(sources[1]!, 4)], open: true });
  assert.deepEqual(await repositoryCall("Orders.findByCode(text)", sources, "findByCode"), unproven);
});

test("a repository that also extends the specification executor keeps its members supplied, while another outside parent still leaves them open", async () => {
  const members = ["  Order findByCode(java.lang.String code);"];
  const executor = (parent: string) => orders([REPOSITORY_IMPORT, `import org.springframework.data.${parent};`], `extends JpaRepository<Order, Long>, ${parent.split(".").at(-1)}<Order>`, members);
  assert.deepEqual(await repositoryCall("orders.findByCode(text)", executor("jpa.repository.JpaSpecificationExecutor"), "findByCode"), { kind: "generated" });
  assert.deepEqual(await repositoryCall("orders.findAll(null)", executor("jpa.repository.JpaSpecificationExecutor"), "findAll"), { kind: "generated" });
  const example = executor("repository.query.QueryByExampleExecutor");
  assert.deepEqual(await repositoryCall("orders.findByCode(text)", example, "findByCode"), { kind: "unproven", candidates: [place(example[1]!, 5)], open: true });
});

test("a wildcard import of a package outside the vocabulary leaves the repository parent open", async () => {
  const sources = orders(["import org.springframework.data.repository.query.*;"], "extends JpaRepository<Order, Long>", ["  Order findByCode(String code);"]);
  assert.deepEqual(await repositoryCall("orders.findByCode(text)", sources, "findByCode"), { kind: "unproven", candidates: [place(sources[1]!, 4)], open: true });
});

test("the implicit super() of a class names nothing outside the repository, and is unknown where the superclass is ambiguous or the reading proves no binding", async () => {
  const first = javaIn("a", "Base.java", ["package a;", "", "public class Base {}"]);
  const second = javaIn("b", "Base.java", ["package b;", "", "public class Base {}"]);
  const ambiguous = java("Amb.java", ["package app;", "", "import a.*;", "import b.*;", "", "class Amb extends Base {}"]);
  const platform = java("Plat.java", ["package app;", "", "class Plat extends RuntimeException {}"]);
  const sources = [first, second, ambiguous, platform];
  const sites = [{ file: ambiguous.path, line: 6, name: "Amb" }, { file: platform.path, line: 3, name: "Plat" }];

  assert.deepEqual(await createJavaNameBindings(createJavaParser, sources).implicitChains!(sites), [{ kind: "unknown" }, { kind: "none" }]);
  assert.deepEqual(await createJavaNameBindings(createJavaParser, sources, KOTLIN(sources)).implicitChains!(sites), [{ kind: "unknown" }, { kind: "unknown" }]);
});

test("the class body of an enum constant extends its enum, settled by its own file where an unread source leaves every clause unproven; a constant without a body places nothing", async () => {
  const unit = java("Unit.java", ["package app;", "", "public enum Unit {", "  ONE {", "    int area() { return 1; }", "  },", "  TWO;", "", "  int area() { return 2; }", "}"]);
  const sites = [{ file: unit.path, line: 4, name: "ONE" }, { file: unit.path, line: 7, name: "TWO" }];
  const placed = { kind: "supertypes", supertypes: [{ relation: "extends", written: "Unit", kind: "placed", name: "Unit", ...place(unit, 3) }] };

  assert.deepEqual(await createJavaNameBindings(createJavaParser, [unit]).declaredSupertypes!(sites), [placed, { kind: "unknown" }]);
  assert.deepEqual(await createJavaNameBindings(createJavaParser, [unit], KOTLIN([unit])).declaredSupertypes!(sites), [placed, { kind: "unknown" }]);
});

test("a supertype named by on-demand imports is qualified only by a platform package that offers it in every release, or by the one package that may", async () => {
  const outsideNamed = async (imports: string) => {
    const row = java("Row.java", ["package app;", imports, "interface Row extends Comparable<Row>, SequencedCollection<String> {}"]);
    const [read] = await createJavaNameBindings(createJavaParser, [row]).declaredSupertypes!([{ file: row.path, line: 3, name: "Row" }]);
    return read?.kind === "supertypes" ? read.supertypes.map((supertype) => (supertype.kind === "outside" ? supertype.qualifiedName ?? "outside" : supertype.kind)) : read?.kind;
  };

  assert.deepEqual(await outsideNamed("import java.util.*; import vendor.*;"), ["java.lang.Comparable", "outside"]);
  assert.deepEqual(await outsideNamed("import java.util.*;"), ["java.lang.Comparable", "java.util.SequencedCollection"]);
});

/** `Repo` writes statements before `super(...)`, so its constructor body is unread; that body calls `task.run()`, and declares a local and an anonymous `Task`. */
const UNREAD_BODY = {
  task: java("Task.java", ["package app;", "", "public interface Task { void run(); }"]),
  job: java("Job.java", ["package app;", "", "public class Job implements Task { public void run() {} }"]),
  base: java("Base.java", ["package app;", "", "public class Base { public Base(int x) {} }"]),
  repo: java("Repo.java", [
    "package app;",
    "",
    "public abstract class Repo extends Base {",
    "  protected Repo(Task task) {",
    "    int y = 1;",
    "    super(y);",
    "    task.run();",
    "    Task other = new Task() { public void run() {} };",
    "    class Local implements Task { public void run() {} }",
    "  }",
    "}",
  ]),
};

test("a source whose syntax errors lie in a body has its supertype clauses proven, while a name the body writes, and the types that may implement a method, stay unproven", async () => {
  const { task, job, base, repo } = UNREAD_BODY;
  const reading = createJavaNameBindings(createJavaParser, [task, job, base, repo]);

  assert.deepEqual(await reading.declaredSupertypes!([{ file: repo.path, line: 3, name: "Repo" }, { file: repo.path, line: 9, name: "Local" }]), [
    { kind: "supertypes", supertypes: [{ relation: "extends", written: "Base", kind: "placed", name: "Base", ...place(base, 3) }] },
    { kind: "unknown" },
  ]);
  assert.deepEqual(await reading.receiverMethods([{ file: repo.path, line: 7, column: 5, member: "run" }]), [{ kind: "unknown" }]);
  assert.deepEqual((await reading.dispatchTargets([{ file: task.path, line: 3, name: "run" }])).map(({ kind }) => kind), ["unknown"]);
});

/** What the pack answers for the method `name` that starts on `line` of `source`. */
async function outsideOf(sources: readonly SourceFile[], source: SourceFile, line: number, name = "get", paths?: readonly string[], context: readonly SourceFile[] = []): Promise<OutsideSupertypes> {
  const [answer] = await createJavaNameBindings(createJavaParser, sources, paths, undefined, undefined, context).outsideSupertypes!([{ file: source.path, start: line, name }]);
  return answer!;
}

const API = java("Api.java", ["package app;", "", "public class Api {", "  public String get(String key) { return key; }", "  public static String make(String key) { return key; }", "}"]);
const types = (...listed: string[]): OutsideSupertypes => ({ kind: "types", types: listed, root: "java.lang.Object" });

test("outside supertypes carry their complete library closure only when every type is held", async () => {
  const shelf = java("Shelf.java", ["package app;", "", "class Shelf implements java.util.function.Supplier<String> {", "  public String get() { return null; }", "}"]);
  const site = [{ file: shelf.path, start: 4, name: "get" }];
  const read = (libraries?: ReturnType<typeof librariesOf>) => createJavaNameBindings(createJavaParser, [shelf], undefined, undefined, undefined, [], libraries).outsideSupertypes!(site);
  assert.deepEqual(await read(), [types("java.util.function.Supplier")]);
  assert.deepEqual(await read(librariesOf()), [{ ...types("java.util.function.Supplier"), closure: ["java.util.function.Supplier"] }]);
  assert.deepEqual(await read(librariesOf({})), [types("java.util.function.Supplier")]);
  const list = java("Shelf.java", ["package app;", "", "abstract class Shelf implements java.util.List<String> {", "  public String get(int index) { return null; }", "}"]);
  const listSite = [{ file: list.path, start: 4, name: "get" }];
  const listRead = (libraries: ReturnType<typeof librariesOf>) => createJavaNameBindings(createJavaParser, [list], undefined, undefined, undefined, [], libraries).outsideSupertypes!(listSite);
  assert.deepEqual(await listRead(librariesOf()), [{ ...types("java.util.List"), closure: ["java.lang.Iterable", "java.util.Collection", "java.util.List"] }]);
  const missingParent = jdkTypes();
  delete missingParent["java.util.Collection"];
  assert.deepEqual(await listRead(librariesOf(missingParent)), [types("java.util.List")]);
});

test("the outside supertypes of a method's owner and every type below it are listed by qualified name, a memberless platform interface left out, and a static method takes no receiver (ADR-0079 decision 6)", async () => {
  const map = java("MyMap.java", ["package app;", "", "import java.util.HashMap;", "", "public class MyMap extends HashMap<String, String> {", "  public String get(Object key) { return \"\"; }", "}"]);
  const sub = java("Sub.java", ["package app;", "", "public class Sub extends Api implements java.util.function.Supplier<String>, java.io.Serializable {", "  public String get() { return \"\"; }", "}"]);
  const plain = java("Plain.java", ["package app;", "", "public class Plain implements java.io.Serializable {", "  public String get(String key) { return key; }", "}"]);

  assert.deepEqual(await outsideOf([map], map, 6), types("java.util.HashMap"));
  assert.deepEqual(await outsideOf([API], API, 4), types());
  assert.deepEqual(await outsideOf([API, sub], API, 4), types("java.util.function.Supplier"));
  assert.deepEqual(await outsideOf([plain], plain, 4), types());
  assert.deepEqual(await outsideOf([API], API, 5, "make"), { ...types(), static: true });
});

test("an enum and a record list the superclass the language gives them", async () => {
  const kind = java("Kind.java", ["package app;", "", "public enum Kind {", "  A;", "  public String get(String key) { return key; }", "}"]);
  const rec = java("Rec.java", ["package app;", "", "public record Rec(String value) {", "  public String get(String key) { return value; }", "}"]);

  assert.deepEqual(await outsideOf([kind], kind, 5), types("java.lang.Enum"));
  assert.deepEqual(await outsideOf([rec], rec, 4), types("java.lang.Record"));
});

test("an annotation on the owner or on the method and an aspect's advice leave the outside supertypes read: a proxy or a generated subclass adds none the type's own methods run under", async () => {
  const annotated = java("Api.java", ["package app;", "", "@Component", "public class Api {", "  @Transactional", "  public String get(String key) { return key; }", "}"]);
  const advising = java("Hooks.java", ["package app;", "", "@Aspect", "class Hooks {", "  @Around(\"bean(sender)\") Object run() { return null; }", "}"]);

  assert.deepEqual(await outsideOf([annotated], annotated, 5), types());
  assert.deepEqual(await outsideOf([API, advising], API, 4), types());
});

test("an anonymous class below the owner, an unsettled supertype, a supertype outside under the name of a type of the closure, a function value that may implement it, an aspect that introduces a supertype, a declared source generator, an unread JVM source or an unplaced method leave the outside supertypes unknown", async () => {
  const anonymous = java("Use.java", ["package app;", "", "class Use {", "  Api api = new Api() {};", "}"]);
  const unsettled = java("Sub.java", ["package app;", "", "import com.other.*;", "", "public class Sub extends Api implements Missing {", "}"]);
  const generator = { path: "pom.xml", content: "<project><build><plugins><plugin><groupId>org.openapitools</groupId><artifactId>openapi-generator-maven-plugin</artifactId></plugin></plugins></build></project>\n" };
  const unknown: OutsideSupertypes = { kind: "unknown" };

  const homonym = java("Other.java", ["package app;", "", "class Other extends org.lib.Api {}"]);
  const introducing = java("Hooks.java", ["package app;", "", "@Aspect", "class Hooks {", "  @DeclareParents(value = \"app.*\") static java.util.function.Supplier<String> mixin;", "}"]);
  const functional = java("Fn.java", ["package app;", "", "public interface Fn {", "  String get(String key);", "}"]);
  const lambda = java("Use.java", ["package app;", "", "class Use {", "  Fn fn = key -> key;", "}"]);

  assert.deepEqual(await outsideOf([API, anonymous], API, 4), unknown);
  assert.deepEqual(await outsideOf([API, homonym], API, 4), unknown);
  assert.deepEqual(await outsideOf([API, introducing], API, 4), unknown);
  assert.deepEqual(await outsideOf([functional], functional, 4), types());
  assert.deepEqual(await outsideOf([functional, lambda], functional, 4), unknown);
  assert.deepEqual(await outsideOf([API, unsettled], API, 4), unknown);
  assert.deepEqual(await outsideOf([API], API, 4, "get", undefined, [generator]), unknown);
  assert.deepEqual(await outsideOf([API], API, 4, "get", KOTLIN([API])), unknown);
  assert.deepEqual(await outsideOf([API], API, 3), unknown);
});

/** The number of arguments the pack reads at the call `Use.java` writes on line 4 that starts at `start`. */
async function countAt(sources: readonly SourceFile[], member: string, start: string, paths?: readonly string[]): Promise<ArgumentCount> {
  const user = sources.find(({ path }) => path.endsWith("/Use.java"))!;
  const column = user.content.split("\n")[3]!.indexOf(start) + 1;
  const [count] = await createJavaNameBindings(createJavaParser, sources, paths).argumentCounts!([{ file: user.path, line: 4, column, member }]);
  return count!;
}

/** The argument counts the pack reads for the method `name` that starts on `line` of `source`. */
async function acceptedAt(sources: readonly SourceFile[], source: SourceFile, line: number, name: string, paths?: readonly string[], context: readonly SourceFile[] = []): Promise<AcceptedCounts> {
  const [counts] = await createJavaNameBindings(createJavaParser, sources, paths, undefined, undefined, context).acceptedCounts!([{ file: source.path, start: line, name }]);
  return counts!;
}

const REWRITING = java("Ext.java", ["package app;", "", "@lombok.experimental.ExtensionMethod(Api.class)", "class Ext {}"]);

test("a method invocation writes the number of arguments of its list, comments left out (ADR-0084 decision 1)", async () => {
  assert.deepEqual(await countAt([use("list.get(0)", [], "java.util.List<String> list")], "get", "list.get"), { kind: "count", count: 1 });
  assert.deepEqual(await countAt([use("opt.get(/* none */)", [], "java.util.Optional<String> opt")], "get", "opt.get"), { kind: "count", count: 0 });
  assert.deepEqual(await countAt([use("var made = Lib.make(); made.get(1, 2, 3, 4)", [], "")], "get", "made.get"), { kind: "count", count: 4 });
});

test("a method reference, two calls of the member starting at one place, an unplaced site and a call-rewriting annotation read no count", async () => {
  const unknown: ArgumentCount = { kind: "unknown" };

  assert.deepEqual(await countAt([use("java.util.function.Supplier<String> s = opt::get", [], "java.util.Optional<String> opt")], "get", "opt::get"), unknown);
  assert.deepEqual(await countAt([use("list.get(0).get()", [], "java.util.List<java.util.Optional<String>> list")], "get", "list.get"), unknown);
  assert.deepEqual(await countAt([use("list.get(0)", [], "java.util.List<String> list")], "get", "(0)"), unknown);
  assert.deepEqual(await countAt([use("list.get(0)", [], "java.util.List<String> list"), API, REWRITING], "get", "list.get"), unknown);
});

test("a construction writes the number of arguments of its list, and a constructor accepts the count of its parameters", async () => {
  const made = java("Made.java", ["package app;", "", "public class Made {", "  public Made() {}", "  public Made(String code, String... rest) {}", "}"]);

  assert.deepEqual(await countAt([use("new Made(\"k\")", [], ""), made], "Made", "new Made"), { kind: "count", count: 1 });
  assert.deepEqual(await acceptedAt([made], made, 4, "Made"), { kind: "counts", count: 0 });
  assert.deepEqual(await acceptedAt([made], made, 5, "Made"), { kind: "counts", count: 1, upward: true });
});

test("a method accepts the count of its parameters, or one less and upward when its last has variable arity", async () => {
  const multi = java("Multi.java", ["package app;", "", "public class Multi {", "  public String get(String first, String... rest) { return first; }", "  public String all(String... rest) { return \"\"; }", "}"]);

  assert.deepEqual(await acceptedAt([API], API, 4, "get"), { kind: "counts", count: 1 });
  assert.deepEqual(await acceptedAt([multi], multi, 4, "get"), { kind: "counts", count: 1, upward: true });
  assert.deepEqual(await acceptedAt([multi], multi, 5, "all"), { kind: "counts", count: 0, upward: true });
});

test("an unplaced method, a receiver parameter and a call-rewriting annotation accept no stated count; a declared source generator leaves the stated count", async () => {
  const receiver = java("Api.java", ["package app;", "", "public class Api {", "  public String get(Api this, String key) { return key; }", "}"]);
  const generator = { path: "pom.xml", content: "<project><build><plugins><plugin><groupId>org.openapitools</groupId><artifactId>openapi-generator-maven-plugin</artifactId></plugin></plugins></build></project>\n" };
  const unknown: AcceptedCounts = { kind: "unknown" };

  assert.deepEqual(await acceptedAt([API], API, 3, "get"), unknown);
  assert.deepEqual(await acceptedAt([receiver], receiver, 4, "get"), unknown);
  assert.deepEqual(await acceptedAt([API, REWRITING], API, 4, "get"), unknown);
  assert.deepEqual(await acceptedAt([API], API, 4, "get", undefined, [generator]), { kind: "counts", count: 1 });
});

test("a class whose hierarchy only types outside the repository leave open names, for a call with arguments, the declarations of its arity at, above and below it", async () => {
  const problem = java("Problem.java", ["package app;", "", "class Problem extends Exception {", "  void setCode(String code) {}", "  void setCode(String code, int at) {}", "}"]);
  const detailed = java("Detailed.java", ["package app;", "", "class Detailed extends Problem {", "  void setCode(String code) {}", "  private void setCode(Object code) {}", "}"]);
  const unrelated = java("Unrelated.java", ["package app;", "", "class Unrelated {", "  void setCode(String code) {}", "}"]);
  const call = use("problem.setCode(\"x\")", [], "Problem problem");

  assert.deepEqual(await methodAt([problem, detailed, unrelated, call], "setCode"), { kind: "unproven", candidates: [place(detailed, 4), place(problem, 4)], open: true });
});

test("a closed hierarchy whose selection settles none names the declarations of the call's arity at, above and below the receiver's type, and none where a class below is not placed", async () => {
  const base = java("Base.java", ["package app;", "", "class Base {", "  void take(Integer code) {}", "  void take(String code) {}", "}"]);
  const sub = java("Sub.java", ["package app;", "", "class Sub extends Base {", "  void take(String code) {}", "}"]);
  const anonymous = java("Wiring.java", ["package app;", "", "class Wiring {", "  Base make() { return new Base() { void take(String code) {} }; }", "}"]);
  const call = use("base.take(System.getenv(\"x\"))", [], "Base base");

  assert.deepEqual(await methodAt([base, sub, call], "take"), { kind: "unproven", candidates: [place(base, 4), place(base, 5), place(sub, 4)] });
  assert.deepEqual(await methodAt([base, sub, anonymous, call], "take"), { kind: "unproven" });
});

test("an open hierarchy names no declarations where one may stand outside the read hierarchy: an unplaced class below, an unsettled supertype", async () => {
  const problem = java("Problem.java", ["package app;", "", "class Problem extends Exception {", "  void setCode(String code) {}", "}"]);
  const call = use("problem.setCode(\"x\")", [], "Problem problem");
  const anonymous = java("Wiring.java", ["package app;", "", "class Wiring {", "  Problem make() { return new Problem() { void setCode(String code) {} }; }", "}"]);
  const first = javaIn("a", "Base.java", ["package a;", "", "public class Base {}"]);
  const second = javaIn("b", "Base.java", ["package b;", "", "public class Base {}"]);
  const ambiguous = java("Problem.java", ["package app;", "", "import a.*;", "import b.*;", "", "class Problem extends Base {", "  void setCode(String code) {}", "}"]);
  const below = java("Odd.java", ["package app;", "", "import a.*;", "import b.*;", "", "class Odd extends Base {}", "class Problems extends java.util.ArrayList<Problem> {}"]);

  assert.deepEqual(await methodAt([problem, anonymous, call], "setCode"), { kind: "unproven" });
  assert.deepEqual(await methodAt([ambiguous, first, second, call], "setCode"), { kind: "unproven" });
  assert.deepEqual(await methodAt([problem, first, second, below, call], "setCode"), { kind: "unproven", candidates: [place(problem, 4)], open: true });
});

test("a class below the receiver's type through a type between them is among the declarations its call may run", async () => {
  const port = java("Port.java", ["package app;", "", "interface Port extends com.lib.Outside<String, Long> {", "  String findById(Long id);", "}"]);
  const mid = java("Mid.java", ["package app;", "", "interface Mid extends Port {}"]);
  const leaf = java("Leaf.java", ["package app;", "", "class Leaf implements Mid {", "  public String findById(Long id) { return null; }", "}"]);
  const call = use("port.findById(1L)", [], "Port port");

  assert.deepEqual(await methodAt([port, call], "findById"), { kind: "unproven", candidates: [place(port, 4)], open: true });
  assert.deepEqual(await methodAt([port, mid, leaf, call], "findById"), { kind: "unproven", candidates: [place(leaf, 4), place(port, 4)], open: true });
});

test("a supertype qualified with spaces or a line break places the types below it like one written without them", async () => {
  const port = java("Port.java", ["package app;", "", "interface Port extends com.lib.Outside<String, Long> {", "  String findById(Long id);", "}"]);
  const call = use("port.findById(1L)", [], "Port port");
  const spaced = java("Leaf.java", ["package app;", "", "class Leaf implements app . Port {", "  public String findById(Long id) { return null; }", "}"]);
  const mid = java("Mid.java", ["package app;", "", "interface Mid extends app.", "    Port {}"]);
  const below = java("Low.java", ["package app;", "", "class Low implements Mid {", "  public String findById(Long id) { return null; }", "}"]);
  const anonymous = java("Wire.java", ["package app;", "", "class Wire {", "  Object m() { return new app . Port() { public String findById(Long id) { return null; } }; }", "}"]);

  assert.deepEqual(await methodAt([port, spaced, call], "findById"), { kind: "unproven", candidates: [place(spaced, 4), place(port, 4)], open: true });
  assert.deepEqual(await methodAt([port, mid, below, call], "findById"), { kind: "unproven", candidates: [place(below, 4), place(port, 4)], open: true });
  assert.deepEqual(await methodAt([port, anonymous, call], "findById"), { kind: "unproven" });
});

test("a type whose supertype the sources leave unsettled under the name of the receiver's type may stand below it", async () => {
  const problem = java("Problem.java", ["package app;", "", "class Problem extends Exception {", "  void setCode(String code) {}", "}"]);
  const first = javaIn("a", "Problem.java", ["package a;", "", "public class Problem {}"]);
  const second = javaIn("b", "Problem.java", ["package b;", "", "public class Problem {}"]);
  const odd = javaIn("c", "Odd.java", ["package c;", "", "import a.*;", "import b.*;", "", "class Odd extends Problem {}"]);
  const call = use("problem.setCode(\"x\")", [], "Problem problem");

  assert.deepEqual(await methodAt([problem, first, second, call], "setCode"), { kind: "unproven", candidates: [place(problem, 4)], open: true });
  assert.deepEqual(await methodAt([problem, first, second, odd, call], "setCode"), { kind: "unproven" });
  const library = javaIn("c", "Odd.java", ["package c;", "", "class Odd extends com.lib.Problem {}"]);
  assert.deepEqual(await methodAt([problem, library, call], "setCode"), { kind: "unproven", candidates: [place(problem, 4)], open: true });
});

test("a call on a concrete class of a closed hierarchy names the one concrete method of the name and arity its class chain declares where every other one is abstract, and the declarations of the arity otherwise", async () => {
  const mapper = java("Mapper.java", ["package app;", "", "interface Mapper<S, T> {", "  T convert(S source);", "}"]);
  const shaped = java("Shaped.java", ["package app;", "", "interface Shaped {", "  default Integer convert(Object source) { return 0; }", "}"]);
  const plain = (head: string, members: readonly string[] = []) => java("Plain.java", ["package app;", "", `${head} {`, "  public Integer convert(String source) { return 1; }", ...members, "}"]);
  const call = use("this.mapper.convert(System.getenv(\"x\"))", ["  private Plain mapper;"], "");
  const concrete = plain("class Plain implements Mapper<String, Integer>");
  const twice = plain("class Plain implements Mapper<String, Integer>", ["  public Integer convert(Integer source) { return 2; }"]);
  const defaulted = plain("class Plain implements Mapper<String, Integer>, Shaped");
  const abstracted = plain("abstract class Plain implements Mapper<String, Integer>");
  const raw = plain("abstract class Plain implements Mapper");

  assert.deepEqual(await methodAt([mapper, concrete, call], "convert"), method(concrete, 4));
  assert.deepEqual(await methodAt([mapper, abstracted, call], "convert"), method(abstracted, 4));
  assert.deepEqual(await methodAt([mapper, raw, call], "convert"), { kind: "unproven", candidates: [place(mapper, 4), place(raw, 4)] });
  assert.deepEqual(await methodAt([mapper, shaped, defaulted, call], "convert"), { kind: "unproven", candidates: [place(mapper, 4), place(defaulted, 4), place(shaped, 4)] });
  assert.deepEqual(await methodAt([mapper, twice, call], "convert"), { kind: "unproven", candidates: [place(mapper, 4), place(twice, 4), place(twice, 5)] });
});

test("an interface whose hierarchy only types outside the repository leave open names the declarations of the call's arity at, above and below it, and none where a type below is not placed or may run a member the candidates miss", async () => {
  const custom = java("Custom.java", ["package app;", "", "interface Custom {", "  String getById(Long id, String at);", "}"]);
  const items = java("Items.java", ["package app;", "", "interface Items extends com.lib.Outside<String, Long>, Custom {}"]);
  const stored = java("Stored.java", ["package app;", "", "abstract class Stored implements Items {", "  public String getById(Long id, String at) { return null; }", "}"]);
  const other = java("Other.java", ["package app;", "", "class Other {", "  String getById(Long id, String at) { return null; }", "}"]);
  const call = use("items.getById(1L, \"x\")", [], "Items items");
  const first = javaIn("a", "Base.java", ["package a;", "", "public class Base {", "  public String getById(Long id, String at) { return null; }", "}"]);
  const second = javaIn("b", "Base.java", ["package b;", "", "public class Base {}"]);
  const withholding: Record<string, SourceFile | readonly SourceFile[]> = {
    unsettled: [first, second, java("Odd.java", ["package app;", "", "import a.*;", "import b.*;", "", "abstract class Odd extends Base implements Items {}"])],
    anonymous: java("Wiring.java", ["package app;", "", "class Wiring {", "  Items make() { return new Items() {}; }", "}"]),
    varargs: java("Custom.java", ["package app;", "", "interface Custom {", "  String getById(Long id, String... at);", "}"]),
    spread: java("Spread.java", ["package app;", "", "abstract class Spread implements Items {", "  public String getById(Object... any) { return null; }", "}"]),

    reference: java("Refs.java", ["package app;", "", "class Refs {", "  Object ref(Other other) { java.util.function.BiFunction<Long, String, String> made = other::getById; return made; }", "}"]),
  };

  assert.deepEqual(await methodAt([custom, items, stored, other, call], "getById"), { kind: "unproven", candidates: [place(custom, 4), place(stored, 4)], open: true });
  const enumerated = java("Kinds.java", ["package app;", "", "enum Kinds implements Items {", "  ONE;", "}"]);
  assert.deepEqual(await methodAt([custom, items, stored, other, call, enumerated], "getById"), { kind: "unproven", candidates: [place(custom, 4), place(stored, 4)], open: true });
  for (const [condition, added] of Object.entries(withholding)) {
    const replacing = [added].flat();
    const sources = [custom, items, stored, other, call].filter(({ path }) => !replacing.some((source) => source.path === path));
    assert.deepEqual(await methodAt([...sources, ...replacing], "getById"), { kind: "unproven" }, condition);
  }
});

test("a receiver whose hierarchy only one type outside the repository leaves open, where no repository type at, above or below it declares the name at the call's arity, is that outside type", async () => {
  const courses = java("Courses.java", ["package app;", "", "interface Courses extends com.lib.Outside<String, Long> {}"]);
  const port = java("Port.java", ["package app;", "", "interface Port {", "  String findById(Long id);", "}"]);
  const call = use("courses.findById(1L)", [], "Courses courses");
  const stored = java("Stored.java", ["package app;", "", "abstract class Stored implements Courses {", "  public String findById(Long id) { return null; }", "}"]);
  const anonymous = java("Wiring.java", ["package app;", "", "class Wiring {", "  Courses make() { return new Courses() {}; }", "}"]);
  const first = javaIn("a", "Base.java", ["package a;", "", "public interface Base {}"]);
  const second = javaIn("b", "Base.java", ["package b;", "", "public interface Base {}"]);
  const unsettled = java("Courses.java", ["package app;", "", "import a.*;", "import b.*;", "", "interface Courses extends com.lib.Outside<String, Long>, Base {}"]);
  const twice = java("Courses.java", ["package app;", "", "interface Courses extends com.lib.Outside<String, Long>, com.lib.Paged {}"]);
  const course = java("Course.java", ["package app;", "", "class Course extends com.lib.Entity {}"]);

  assert.deepEqual(await methodAt([courses, port, call], "findById"), { kind: "outside", type: "com.lib.Outside", module: "com.lib" });
  assert.deepEqual(await methodAt([courses, port, stored, call], "findById"), { kind: "unproven", candidates: [place(stored, 4)], open: true });
  assert.deepEqual(await methodAt([courses, port, anonymous, call], "findById"), { kind: "unproven" });
  assert.deepEqual(await methodAt([unsettled, first, second, port, call], "findById"), { kind: "unproven" });
  assert.deepEqual(await methodAt([twice, port, call], "findById"), { kind: "unproven" });
  assert.deepEqual(await methodAt([courses, port, java("Kept.java", ["package app;", "", "record Kept(String code) implements Courses {}"]), use("courses.code()", [], "Courses courses")], "code"), { kind: "unproven" });
  assert.deepEqual(await methodAt([course, port, use("course.findById(1L)", [], "Course course")], "findById"), { kind: "outside", type: "com.lib.Entity", module: "com.lib" });
});

test("the proof that binding may prove anything reads the sources of one project once, whichever reader asks, and reads them again for other inputs", async () => {
  const parser = await createJavaParser();
  const rewriting = java("Rewriting.java", ["package app;", "", "import lombok.experimental.ExtensionMethod;", "", "@ExtensionMethod(Object.class)", "class Rewriting {}"]);

  withJavaSources(parser, (parse) => {
    const { files, unparsed } = parse([STORE, JDBC]);
    const project = createJavaProject(files);
    let reads = 0;
    const counted = files.map((file) => ({ ...file, root: new Proxy(file.root, { get: (target, key) => { if (key === "namedChildren") reads++; const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value; } }) }));

    assert.equal(provesBinding(counted, project, unparsed, false), true);
    const scanned = reads;
    assert.ok(scanned > 0);
    assert.equal(provesBinding([...counted], project, unparsed, false), true);
    assert.equal(reads, scanned);
    assert.equal(provesBinding(counted, project, unparsed, true), false);
    assert.equal(provesBinding(counted, project, [{ path: "Gone.java", line: 1 }], false), false);
  });
  withJavaSources(parser, (parse) => {
    const { files, unparsed } = parse([STORE, JDBC, rewriting]);
    const project = createJavaProject(files);
    assert.equal(provesBinding(files.slice(0, 2), project, unparsed, false), true);
    assert.equal(provesBinding(files, project, unparsed, false), false);
  });
});

test("constructed, cast, parenthesized and conditional receivers use their expression type", async () => {
  assert.deepEqual(await methodAt([STORE, JDBC, use('new Jdbc().save("x")', [], "")]), { ...method(JDBC, 4), exact: true });
  assert.deepEqual(await methodAt([STORE, JDBC, use('((Jdbc) store).save("x")')]), method(JDBC, 4));
  assert.deepEqual(await methodAt([STORE, JDBC, use('(store).save("x")')]), method(STORE, 4));
  assert.deepEqual(await methodAt([STORE, JDBC, use('(flag ? jdbc : store).save("x")', [], "Store store, Jdbc jdbc, boolean flag")]), method(STORE, 4));
  assert.deepEqual(await methodAt([STORE, JDBC, use('new Jdbc() { }.save("x")', [], "")]), { kind: "unproven" });
});

test("a reference to a record accessor names generated code", async () => {
  const item = java("Item.java", ["package app;", "", "public record Item(String slug) {}"]);
  const call = use("java.util.function.Function<Item, String> f = Item::slug", [], "");
  assert.deepEqual(await methodAt([item, call], "slug", undefined, "Item::slug"), { kind: "generated" });
});

test("library static calls, constructions and constructor references are exact outside calls", async () => {
  assert.deepEqual(await methodAt([use('java.util.Collections.emptyList()', [], "")], "emptyList"), { kind: "outside", type: "java.util.Collections", exact: true, module: "java.util" });
  assert.deepEqual(await methodAt([use('new java.util.ArrayList<String>()', [], "")], "ArrayList"), { kind: "outside", type: "java.util.ArrayList", exact: true, module: "java.util" });
  assert.deepEqual(await methodAt([use('java.util.function.Supplier<java.util.ArrayList<String>> f = java.util.ArrayList<String>::new', [], "")], "ArrayList", undefined, "java.util.ArrayList<String>::new"), { kind: "outside", type: "java.util.ArrayList", exact: true, module: "java.util" });
  const inherited = java("Use.java", ["package app;", "import com.lib.Widget;", "class Use extends com.lib.Base {", " void run() { new Widget(); }", "}"]);
  assert.deepEqual(await methodAt([inherited], "Widget"), { kind: "outside", type: "com.lib.Widget", exact: true, module: "com.lib" });
});

test("an implicit java.lang name under an unread superclass needs declared signatures", async () => {
  const inherited = java("Use.java", ["package app;", "", "class Use extends com.lib.Base {", " void run() { new IllegalArgumentException(); }", "}"]);
  assert.deepEqual(await methodAt([inherited], "IllegalArgumentException"), { kind: "unknown" });
  const explicit = java("Use.java", ["package app;", "import java.lang.IllegalArgumentException;", "class Use extends com.lib.Base {", " void run() { new IllegalArgumentException(); }", "}"]);
  assert.deepEqual(await methodAt([explicit], "IllegalArgumentException"), { kind: "outside", type: "java.lang.IllegalArgumentException", module: "java.lang", exact: true });
  const qualified = java("Use.java", ["package app;", "", "class Use extends com.lib.Base {", " void run() { new java.lang.IllegalArgumentException(); }", "}"]);
  assert.deepEqual(await methodAt([qualified], "IllegalArgumentException"), { kind: "outside", type: "java.lang.IllegalArgumentException", module: "java.lang", exact: true });
  const signatures = jdkTypes();
  signatures["java.lang.IllegalArgumentException"] = signatures["java.lang.String"]!;
  assert.deepEqual(await methodWith(librariesOf(signatures), [inherited], "IllegalArgumentException"), { kind: "outside", type: "java.lang.IllegalArgumentException", module: "java.lang", exact: true });
});

test("library value receivers prove absence of function values only with a complete signature closure", async () => {
  const libs = librariesOf();
  const holder = use("holder.rr(null)", [], "java.util.Holder<String> holder");
  assert.deepEqual(await methodWith(libs, [holder], "rr"), { kind: "outside", type: "java.util.Holder", module: "java.util", noFunctionValue: true });
  assert.deepEqual(await methodAt([holder], "rr"), { kind: "outside", type: "java.util.Holder", module: "java.util" });
  assert.deepEqual(await methodWith(libs, [use("task.run()", [], "Runnable task")], "run"), { kind: "outside", type: "java.lang.Runnable", module: "java.lang" });
  assert.deepEqual(await methodWith(libs, [use('items.add("x")', [], "java.util.List<String> items")], "add"), { kind: "outside", type: "java.util.List", module: "java.util", noFunctionValue: true });
  const types = jdkTypes();
  delete types["java.util.Collection"];
  assert.deepEqual(await methodWith(librariesOf(types), [use('items.add("x")', [], "java.util.List<String> items")], "add"), { kind: "outside", type: "java.util.List", module: "java.util" });
  const inherited = jdkTypes();
  inherited["java.util.Task"] = { kind: "interface", abstract: true, typeParameters: [], supertypes: ["java.lang.Runnable"], members: [] };
  assert.deepEqual(await methodWith(librariesOf(inherited), [use("task.run()", [], "java.util.Task task")], "run"), { kind: "outside", type: "java.util.Task", module: "java.util" });
  inherited["java.util.Task"] = { ...inherited["java.util.Task"]!, supertypes: [], members: [member("run", ["java.lang.String[]"], "void", { abstract: true, varargs: true })] };
  assert.deepEqual(await methodWith(librariesOf(inherited), [use('task.run("a", "b")', [], "java.util.Task task")], "run"), { kind: "outside", type: "java.util.Task", module: "java.util" });
  inherited["java.util.Task"] = { ...inherited["java.util.Task"]!, members: [member("equals", ["int"], "boolean", { abstract: true })] };
  assert.deepEqual(await methodWith(librariesOf(inherited), [use("task.equals(1)", [], "java.util.Task task")], "equals"), { kind: "outside", type: "java.util.Task", module: "java.util" });
  inherited["java.util.Task"] = { ...inherited["java.util.Task"]!, members: [member("run", [], "void", { abstract: true }), member("equals", ["java.lang.Object"], "boolean", { abstract: true })] };
  assert.deepEqual(await methodWith(librariesOf(inherited), [use("task.run()", [], "java.util.Task task")], "run"), { kind: "outside", type: "java.util.Task", module: "java.util" });
  inherited["java.util.Task"] = { ...inherited["java.util.Task"]!, members: [member("run", ["int"], "void", { abstract: true }), member("run", [], "void")] };
  assert.deepEqual(await methodWith(librariesOf(inherited), [use("task.run()", [], "java.util.Task task")], "run"), { kind: "outside", type: "java.util.Task", module: "java.util", noFunctionValue: true });
});

test("a bare call names the outside type its one static import names, unless a class around it has, or may have, a method of the name", async () => {
  const importing = (header: string, call: string, members = "", from = "java.lang.Math") => java("Use.java", ["package app;", `import static ${from}.max;`, `${header} {`, `  void go() { ${call}; }`, `  ${members}`, "}"]);
  const answer = (source: SourceFile, member = "max", rest: readonly SourceFile[] = []) => methodAt([source, ...rest], member, undefined, `${member}(`);
  const unproven = { kind: "unproven" };
  const outside = { kind: "outside", type: "java.lang.Math", module: "java.lang", exact: true };
  assert.deepEqual(await answer(importing("class Use", "max(1, 2)")), outside);
  assert.deepEqual(await answer(importing("class Use", "class Local { void f() { max(1, 2); } }")), outside);
  const own = importing("class Use", "max(1, 2)", "int max(int a, int b) { return a; }");
  assert.deepEqual(await answer(own), method(own, 5));
  assert.deepEqual(await answer(importing("class Use extends com.lib.Base", "max(1, 2)")), unproven);
  assert.deepEqual(await answer(importing("class Use", "class Local extends com.lib.Base { void f() { max(1, 2); } }")), unproven);
  assert.deepEqual(await answer(importing("@lombok.Getter @lombok.experimental.Accessors(fluent = true) class Use", "max()", "int max;")), unproven);
  const twice = java("Use.java", ["package app;", "import static java.lang.Math.max; import static com.lib.Other.max;", "class Use {", "  void go() { max(1, 2); }", "}"]);
  assert.deepEqual(await answer(twice), unproven);
  const implicit = java("Use.java", ["package app;", "import static java.lang.String.valueOf;", "enum Use { A;", "  void go() { valueOf(\"A\"); }", "}"]);
  assert.deepEqual(await answer(implicit, "valueOf"), unproven);
  const holder = java("Holder.java", ["package app;", "class Holder {}"]);
  assert.deepEqual(await answer(importing("class Use", "max(1, 2)", "", "app.Holder.Made"), "max", [holder]), unproven);
});

test("a class body runs the constructor of its type where it holds only what the construction runs", async () => {
  const made = (body: string, type = "java.util.ArrayList<String>") => methodAt([use(`new ${type}() ${body}`, [], "")], type.split("<")[0]!.split(".").at(-1)!);
  const outside = { kind: "outside", type: "java.util.ArrayList", module: "java.util", exact: true };
  assert.deepEqual(await made("{ /* filled */ String first = \"\"; { add(first); } }"), outside);
  assert.deepEqual(await made("{ { add(\"\"); } public int size() { return 0; } }"), { kind: "unknown" });
  assert.deepEqual(await made("{ class Inner { void go() {} } }"), { kind: "unknown" });
  const base = java("Base.java", ["package app;", "", "abstract class Base {}"]);
  const extended = (body: string) => methodAt([base, use(`new Base() ${body}`, [], "")], "Base");
  assert.deepEqual(await extended("{ { hashCode(); } }"), { kind: "supplied", ...place(base, 3) });
  assert.deepEqual(await extended("{ void go() {} }"), { kind: "unknown" });
});

test("a method that shares only its name with one of Object is a member like any other", async () => {
  const plain = java("Plain.java", ["package app;", "", "class Plain {", "  static Plain clone(Object other) { return null; }", "  String toString(int width) { return \"\"; }", "}"]);
  const onPlain = (call: string) => use(call, [], "Plain plain, Object other");
  assert.deepEqual(await methodAt([plain, onPlain("Plain.clone(other)")], "clone"), method(plain, 4));
  assert.deepEqual(await methodAt([plain, onPlain("plain.toString(3)")], "toString"), method(plain, 5));
  assert.deepEqual(await methodAt([plain, onPlain("plain.clone()")], "clone"), { kind: "unproven" });
});

test("a bare call names the outside type of its only static import on demand, and none where two may offer the name", async () => {
  const importing = (...imports: string[]) => methodAt([java("Use.java", ["package app;", imports.map((name) => `import static ${name};`).join(" "), "class Use {", "  void go() { max(1, 2); }", "}"])], "max");
  const outside = { kind: "outside", type: "java.lang.Math", module: "java.lang", exact: true };
  assert.deepEqual(await importing("java.lang.Math.*"), outside);
  assert.deepEqual(await importing("com.lib.Other.*", "java.lang.Math.*"), { kind: "unproven" });
});

test("a bare call binds to the one static import that may bring a static method of the name, a single one before those on demand", async () => {
  const paths = java("Paths.java", ["package app;", "", "public class Paths extends Roots {", "  public static String separator(String a, String b) { return a; }", "}"]);
  const roots = java("Roots.java", ["package app;", "", "public class Roots {", "  public static String root() { return \"\"; }", "  public String current() { return \"\"; }", "}"]);
  const names = java("Names.java", ["package app;", "", "public class Names {", "  public static final String separator = \"/\";", "  static String own() { return \"\"; }", "}"]);
  const types = jdkTypes();
  types["java.io.File"] = { kind: "class", abstract: false, typeParameters: [], supertypes: ["java.lang.Object"], members: [member("root", [], "java.lang.String")], fields: [{ name: "separator", type: "java.lang.String", static: true }] };
  types["java.io.Paths"] = { kind: "class", abstract: false, typeParameters: [], supertypes: ["java.lang.Object"], members: [member("separator", ["int"], "int", { static: true })] };
  const labels = java("Labels.java", ["package app;", "", "public class Labels implements Marks { public static int separator; }", "interface Marks { static int separator(int at) { return at; } }"]);
  const calling = (call: string, ...imports: string[]) => [paths, roots, names, labels, java("Use.java", ["package app;", imports.map((name) => `import static ${name};`).join(" "), "class Use {", `  void go() { ${call}; }`, "}"])];
  const declared = (call: string, name: string, ...imports: string[]) => methodWith(librariesOf(types), calling(call, ...imports), name);
  const pair = "separator(\"a\", \"b\")";
  const unproven = { kind: "unproven" };
  assert.deepEqual(await declared(pair, "separator", "app.Paths.*", "java.io.File.separator"), method(paths, 4), "the JDK states a field of the name, not a method");
  assert.deepEqual(await methodAt(calling(pair, "app.Paths.*", "java.io.File.separator"), "separator"), unproven, "nothing states what the outside type declares");
  assert.deepEqual(await declared(pair, "separator", "app.Paths.*", "app.Names.separator"), method(paths, 4), "a repository type that declares only a field of the name");
  assert.deepEqual(await declared("root()", "root", "app.Paths.*", "java.io.File.*"), method(roots, 4), "an inherited static method, beside an instance method of the name");
  const outside = { kind: "outside", type: "java.io.Paths", module: "java.io", exact: true };
  assert.deepEqual(await declared("separator(1)", "separator", "app.Paths.*", "java.io.Paths.separator"), outside, "a single import of a method shadows the on-demand ones");
  assert.deepEqual(await declared("separator(1)", "separator", "app.Paths.*", "java.io.Paths.*"), unproven, "two on-demand imports overload one another");
  assert.deepEqual(await declared("separator(1)", "separator", "app.Labels.separator", "java.io.Paths.*"), outside, "a field beside a static method of its interface, which the class does not inherit");
});

test("a call on a value of a library class that is final, by its class file or in every release of the platform, runs exactly that class's member", async () => {
  const types = jdkTypes();
  types["java.time.Year"] = { kind: "class", abstract: false, final: true, typeParameters: [], supertypes: ["java.lang.Object"], members: [member("length", [], "int")] };
  const open = { ...types, "java.time.Year": { kind: "class" as const, abstract: false, typeParameters: [], supertypes: ["java.lang.Object"], members: [member("length", [], "int")] } };
  const call = use("year.length()", [], "java.time.Year year");
  const outside = { kind: "outside", type: "java.time.Year", module: "java.time" };
  assert.deepEqual(await methodWith(librariesOf(types), [call], "length"), { ...outside, exact: true });
  assert.deepEqual(await methodWith(librariesOf(open), [call], "length"), { ...outside, noFunctionValue: true });
  assert.deepEqual(await methodAt([call], "length"), outside);
  assert.deepEqual(await methodAt([use("text.length()", [], "String text")], "length"), { kind: "outside", type: "java.lang.String", module: "java.lang", exact: true });
  assert.deepEqual(await methodAt([use("map.size()", [], "java.util.HashMap<String, String> map")], "size"), { kind: "outside", type: "java.util.HashMap", module: "java.util" });
});

test("a library interface no default leaves with one abstract name is called through no function value, whatever overload a default stands beside", async () => {
  const abstract = (name: string, parameters: readonly string[] = []) => member(name, parameters, "void", { abstract: true });
  const callOver = (task: readonly ReturnType<typeof member>[], wide: readonly ReturnType<typeof member>[] = []) => {
    const types = jdkTypes();
    types["java.util.Wide"] = { kind: "interface", abstract: true, typeParameters: [], supertypes: [], members: wide };
    types["java.util.Task"] = { kind: "interface", abstract: true, typeParameters: [], supertypes: ["java.util.Wide"], members: task };
    return methodWith(librariesOf(types), [use("task.run()", [], "java.util.Task task")], "run");
  };
  const outside = { kind: "outside", type: "java.util.Task", module: "java.util" };
  assert.deepEqual(await callOver([abstract("run"), abstract("fill", ["T[]"]), member("fill", ["java.util.function.Supplier<T>"], "void")], [abstract("stop")]), { ...outside, noFunctionValue: true });
  assert.deepEqual(await callOver([member("stop", [], "void")], [abstract("run"), abstract("stop")]), outside);
  assert.deepEqual(await callOver([abstract("run"), abstract("run", ["int"]), member("run", ["long"], "void")]), outside);
});

test("super(...) names the outside class its superclass clause proves, never for this(...), a class of the repository or a name two packages may offer", async () => {
  const chained = (superclass: string, ...imports: string[]) => java("Use.java", ["package app;", `import java.util.*; ${imports.join(" ")}`, `class Use extends ${superclass} {`, "  Use() { super(3); }", "}"]);
  const outside = { kind: "outside", type: "java.util.ArrayList", module: "java.util", exact: true };
  assert.deepEqual(await methodAt([chained("java.util.ArrayList<String>")], "super"), outside);
  assert.deepEqual(await methodAt([chained("ArrayList<String>")], "super"), outside);
  assert.notEqual((await methodAt([chained("ArrayList<String>"), java("ArrayList.java", ["package app;", "class ArrayList<E> {}"])], "super")).kind, "outside");
  assert.deepEqual(await methodAt([chained("Missing", "import com.one.*;", "import com.two.*;")], "super"), { kind: "unknown" });
  assert.deepEqual(await methodAt([use("class Local extends java.util.ArrayList<String> { Local() { this(3); } Local(int size) {} }", [], "")], "this", undefined, "this(3)"), { kind: "unknown" });
});

test("library method references are exact only when every named member in the held closure is static", async () => {
  const statik = use("java.util.function.Function<Object,Object> f = java.util.Comparator::comparing", [], "");
  assert.deepEqual(await methodWith(librariesOf(), [statik], "comparing", "java.util.Comparator::"), { kind: "outside", type: "java.util.Comparator", module: "java.util", exact: true });
  assert.deepEqual(await methodAt([statik], "comparing", undefined, "java.util.Comparator::"), { kind: "outside", type: "java.util.Comparator", module: "java.util" });
  const virtual = use("java.util.function.Function<String,String> f = String::trim", [], "");
  assert.deepEqual(await methodWith(librariesOf(), [virtual], "trim", "String::"), { kind: "outside", type: "java.lang.String", module: "java.lang", exact: true });
  const generic = use("java.util.function.BiFunction<java.util.List<String>,Integer,String> f = java.util.List<String>::get", [], "");
  assert.deepEqual(await methodWith(librariesOf(), [generic], "get", "java.util.List<String>::"), { kind: "outside", type: "java.util.List", module: "java.util", noFunctionValue: true });
  const mixed = jdkTypes();
  mixed["java.util.Comparator"] = { ...mixed["java.util.Comparator"]!, members: [...mixed["java.util.Comparator"]!.members, member("comparing", [], "java.lang.Object")] };
  assert.deepEqual(await methodWith(librariesOf(mixed), [statik], "comparing", "java.util.Comparator::"), { kind: "outside", type: "java.util.Comparator", module: "java.util", noFunctionValue: true });
});

test("an anonymous library class calls its inherited member only with a complete closure and no local declaration", async () => {
  const source = use('new java.util.ArrayList<String>() { { add("x"); } }', [], "");
  assert.deepEqual(await methodWith(librariesOf(), [source], "add", "add("), { kind: "outside", type: "java.util.ArrayList", module: "java.util", exact: true });
  assert.deepEqual(await methodAt([source], "add", undefined, "add("), { kind: "unproven" });
  const missing = jdkTypes();
  delete missing["java.util.Collection"];
  assert.deepEqual(await methodWith(librariesOf(missing), [source], "add", "add("), { kind: "unproven" });
  const shadowed = use('new java.util.ArrayList<String>() { { add("x"); } }', ["  void add(String s) {}"], "");
  assert.deepEqual(await methodWith(librariesOf(missing), [shadowed], "add", 'add("x")'), { kind: "unproven" });
  const outer = use("new java.util.ArrayList<String>() { { touch(); } }", ["  void touch() {}"], "");
  assert.deepEqual(await methodWith(librariesOf(), [outer], "touch", "touch()"), method(outer, 5));
  const withStatic = jdkTypes();
  withStatic["java.util.ArrayList"] = { ...withStatic["java.util.ArrayList"]!, members: [member("touch", [], "void", { static: true })] };
  assert.deepEqual(await methodWith(librariesOf(withStatic), [outer], "touch", "touch()"), { kind: "outside", type: "java.util.ArrayList", module: "java.util", exact: true });
  const own = use('new java.util.ArrayList<String>() { boolean add(String s) { return true; } void go() { add("x"); } }', [], "");
  assert.notEqual((await methodWith(librariesOf(), [own], "add", 'add("x")')).kind, "outside");
});

test("an anonymous Object initializer searches the enclosing class for names Object cannot declare", async () => {
  const outer = use("new Object() { { touch(); } }", ["  void touch() {}"], "");
  assert.deepEqual(await methodAt([outer], "touch", undefined, "touch()"), method(outer, 5));
  const objectMethod = use("new Object() { { toString(); } }", ["  void touch() {}"], "");
  assert.deepEqual(await methodAt([objectMethod], "toString", undefined, "toString()"), { kind: "unproven" });
  const shadowable = java("Use.java", ["package app;", "", "class Use extends com.lib.Base {", " void run() { new Object() { { touch(); } }; }", " void touch() {}", "}"]);
  assert.deepEqual(await methodAt([shadowable], "touch", undefined, "touch()"), { kind: "unproven" });
});


test("a field argument selects the most specific reachable overload", async () => {
  const sink = java("Sink.java", ["package app;", "class Sink {", "  void put(Object x) {}", "  void put(String x) {}", "}"]);
  const call = use("sink.put(name)", ["  private String name;"], "Sink sink");
  assert.deepEqual(await methodAt([sink, call], "put"), method(sink, 4));
});

test("each call of one member that starts at one place names its own method by the callee its site spells, and none where the site spells none of them", async () => {
  const box = java("Box.java", ["package app;", "", "class Box {", "  Leaf get(String key) { return null; }", "}"]);
  const leaf = java("Leaf.java", ["package app;", "", "class Leaf {", "", "  void get() {}", "}"]);
  const call = use('box.get("(").get()', [], "Box box");
  const at = { file: call.path, line: 4, column: call.content.split("\n")[3]!.indexOf("box.get") + 1, member: "get" };
  const callees = ["box.get", "box.get().get", 'box.get("(")\n  .get', "box.get().get().get", undefined];
  const answers = await createJavaNameBindings(createJavaParser, [box, leaf, call]).receiverMethods(callees.map((callee) => (callee === undefined ? at : { ...at, callee })));
  assert.deepEqual(answers, [method(box, 4), method(leaf, 5), method(leaf, 5), { kind: "unproven" }, { kind: "unproven" }]);
});

test("the member each link of a call chain settles is read once, whatever the length of the chain", async () => {
  const parser = await createJavaParser();
  const read = (links: number): number => withJavaSources(parser, (parse) => {
    const { files } = parse([java("Use.java", ["package app;", "class Use {", "  Use next() { return this; }", `  void run(Use use) { use${".next()".repeat(links)}; }`, "}"])]);
    const project = createJavaProject(files);
    let selections = 0;
    const resolver = createResolver({ ...project, classChain: (type) => (selections++, project.classChain(type)) });
    const outermost = files[0]!.root.descendantsOfType("method_invocation")[0]!;
    assert.ok("method" in resolver.methodOf(outermost, files[0]!)!);
    return selections;
  });
  const [ten, twenty, thirty] = [read(10), read(20), read(30)];
  assert.equal(thirty - twenty, twenty - ten);
});
