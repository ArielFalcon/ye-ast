import { test } from "node:test";
import assert from "node:assert/strict";
import type { Node } from "web-tree-sitter";
import { createJavaParser } from "../tree-sitter/java-parser.adapter.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { LibraryReading } from "../../ports/library-signatures.port.ts";
import { ancestorsOf, readHierarchy } from "./java-dispatch-targets.ts";
import { createExpressionTyping, EXPRESSION_KINDS, type JavaExpressionType, type JavaType } from "./java-expression-types.ts";
import { selectOverload } from "./java-overloads.ts";
import { jdkTypes, librariesOf, member } from "./java-library.testing.ts";
import { parseTypeText } from "./java-library-type-text.ts";
import { withJavaSources } from "./java-project.ts";
import { createJavaProject, type JavaFile } from "./java-symbols.ts";

function java(path: string, lines: readonly string[]): SourceFile {
  return { path: `src/main/java/app/${path}`, content: `${lines.join("\n")}\n` };
}

const DECLARATIONS: ReadonlySet<string> = new Set([
  "variable_declarator",
  "formal_parameter",
  "spread_parameter",
  "catch_formal_parameter",
  "resource",
  "enhanced_for_statement",
  "instanceof_expression",
  "type_pattern",
  "record_pattern_component",
  "method_declaration",
  "constructor_declaration",
  "class_declaration",
  "interface_declaration",
  "enum_declaration",
  "record_declaration",
]);

/** Whether the node is a value or a type written where an expression may stand, not the name a declaration states. */
function isUse(node: Node): boolean {
  const parent = node.parent;
  if (parent?.type === "inferred_parameters" || (parent?.type === "lambda_expression" && parent.childForFieldName("parameters")?.id === node.id)) return false;
  return !(parent !== null && DECLARATIONS.has(parent.type) && parent.childForFieldName("name")?.id === node.id);
}

interface Read {
  file: JavaFile;
  typing: ReturnType<typeof createExpressionTyping>;
  typeOf(text: string): JavaExpressionType;
}

/** Reads `Use.java` over `sources` and `libraries` while the trees are held. */
async function overSources<T>(sources: readonly SourceFile[], libraries: LibraryReading | undefined, use: (read: Read) => T): Promise<T> {
  const parser = await createJavaParser();
  return withJavaSources(parser, (parse) => {
    const { files } = parse(sources);
    const project = createJavaProject(files);
    const hierarchy = readHierarchy(files, project, libraries);
    const typing = createExpressionTyping({
      project,
      ...(libraries === undefined ? {} : { libraries }),
      above: (type) => ancestorsOf(type, hierarchy),
      ancestors: (type) => {
        const above = ancestorsOf(type, hierarchy);
        return above.some((ancestor) => hierarchy.outside.has(ancestor)) ? undefined : above;
      },
    });
    const file = files.find(({ path }) => path.endsWith("/Use.java"))!;
    const typeOf = (text: string): JavaExpressionType => {
      const node = file.root.descendantsOfType(EXPRESSION_KINDS).filter((candidate) => candidate !== null && candidate.text === text && isUse(candidate))[0];
      assert.ok(node !== undefined, `${text} is not a use of ${file.path}`);
      return typing.typeOf(node, file);
    };
    return use({ file, typing, typeOf });
  });
}

/** A type with each `TypeDecl` replaced by its qualified name, so `deepEqual` compares data. */
const plain = (type: unknown): unknown =>
  JSON.parse(JSON.stringify(type, (key, value) => (key === "type" && typeof value === "object" && value !== null && "fqn" in value ? value.fqn : value)));

/** The type of the first use of `Use.java` whose text is `text`, read over `sources` and `libraries`. */
function typeAt(sources: readonly SourceFile[], text: string, libraries?: LibraryReading): Promise<unknown> {
  return overSources(sources, libraries, ({ typeOf }) => plain(typeOf(text)));
}

const ORDER = java("Order.java", ["package app;", "", "public class Order {", "  public java.util.List<String> lines() { return null; }", "}"]);

test("library wildcard text preserves variance and bound only inside type arguments", () => {
  assert.deepEqual(parseTypeText("java.util.Map<? super T, ? extends java.lang.String>"), { kind: "class", name: "java.util.Map", args: [
    { kind: "wildcard", bound: { variance: "super", type: { kind: "variable", name: "T" } } },
    { kind: "wildcard", bound: { variance: "extends", type: { kind: "class", name: "java.lang.String", args: [] } } },
  ] });
  assert.deepEqual(parseTypeText("? super T"), { kind: "other" });
});

test("lambda parameters use all potentially compatible declared targets and wildcard bounds", async () => {
  const use = java("Use.java", ["package app;", "class Use {", "  void run(java.util.List<Order> orders, java.util.Tester tester) {",
    "    orders.forEach(a -> a.lines());",
    "    java.util.function.Consumer<? super Order> c = b -> b.lines();",
    "    java.util.function.Consumer<? extends Order> d = e -> e.lines();",
    "    java.util.function.Consumer<?> raw = f -> f.toString();",
    "    tester.same(g -> g.toString()); tester.different(h -> h.toString()); tester.generic(i -> i.toString());",
    "    java.util.Bounded<? extends Order> bounded = j -> j.lines();",
    "    java.util.Bounded<? super Order> lower = k -> k.lines();",
    "    ((java.util.function.Consumer<Order>) (l -> l.lines())).toString();",
    "    tester.ambiguous(m -> m.toString()); tester.many(n -> n.toString()); tester.filtered(o -> o.toString());",
    "    accept(p -> p.lines()); generic(q -> q.toString()); tester.upper(r -> r.toString()); tester.bounded(s -> s.toString()); tester.missing(t -> t.toString());",
    "    java.util.Wrapper<?> wrapper = u -> u.toString(); tester.conflict(v -> v.toString());",
    "    tester.genericArguments(w -> w.toString()); tester.sameArguments(x -> x.toString());",
    "  }", "  void accept(java.util.function.Consumer<Order> action) {}", "  <T> void generic(T action) {}", "}"]);
  const types = jdkTypes();
  types["java.util.Other"] = { kind: "interface", abstract: true, typeParameters: ["T"], supertypes: [], members: [member("accept", ["T"], "void", { abstract: true })] };
  types["java.util.Tester"] = { kind: "interface", abstract: true, typeParameters: [], supertypes: [], members: [
    member("same", ["java.util.function.Consumer<java.lang.String>"], "void"),
    member("same", ["java.lang.String"], "void"),
    member("different", ["java.util.function.Consumer<java.lang.String>"], "void"),
    member("different", ["java.util.Other<java.lang.Boolean>"], "void"),
    member("generic", ["T"], "void", { typeParameters: ["T"] }),
    member("generic", ["java.util.function.Consumer<java.lang.String>"], "void"),
    member("ambiguous", ["java.util.Ambiguous<java.lang.String>"], "void"),
    member("many", ["java.util.function.Consumer<? super java.lang.String>[]"], "void", { varargs: true }),
    member("filtered", ["java.util.function.Consumer<java.lang.String>"], "void"),
    member("filtered", ["java.util.NotFunctional"], "void"),
    member("filtered", ["java.util.ObjectLike"], "void"),
    member("upper", ["java.util.function.Consumer<? extends java.lang.String>"], "void"),
    member("bounded", ["java.util.Bounded<? extends java.lang.String>"], "void"),
    member("missing", ["java.util.Unavailable"], "void"),
    member("conflict", ["java.util.ChildFn"], "void"),
    member("conflict", ["java.util.function.Consumer<java.lang.String>"], "void"),
    member("genericArguments", ["java.util.function.Consumer<java.util.List<java.lang.String>>"], "void"),
    member("genericArguments", ["java.util.Other<java.util.List<java.lang.Boolean>>"], "void"),
    member("sameArguments", ["java.util.function.Consumer<java.util.List<java.lang.String>>"], "void"),
    member("sameArguments", ["java.util.Other<java.util.List<java.lang.String>>"], "void"),
  ] };
  types["java.util.Bounded"] = { kind: "interface", abstract: true, typeParameters: ["T extends java.lang.Object"], supertypes: [], members: [member("accept", ["T"], "void", { abstract: true })] };
  types["java.util.Ambiguous"] = { kind: "interface", abstract: true, typeParameters: ["T"], supertypes: [], members: [member("accept", ["T"], "void", { abstract: true }), member("accept", ["java.lang.String"], "void", { abstract: true })] };
  types["java.util.NotFunctional"] = { kind: "interface", abstract: true, typeParameters: [], supertypes: [], members: [member("first", ["java.lang.String"], "void", { abstract: true }), member("second", ["java.lang.String"], "void", { abstract: true })] };
  types["java.util.ObjectLike"] = { kind: "interface", abstract: true, typeParameters: [], supertypes: [], members: [member("accept", ["java.lang.Boolean"], "void", { abstract: true }), member("equals", ["java.lang.String"], "boolean", { abstract: true })] };
  types["java.util.Wrapper"] = { kind: "interface", abstract: true, typeParameters: ["T"], supertypes: [], members: [member("accept", ["java.util.List<T>"], "void", { abstract: true })] };
  types["java.util.BaseFn"] = { kind: "interface", abstract: true, typeParameters: [], supertypes: [], members: [member("accept", ["java.lang.Boolean"], "void", { abstract: true })] };
  types["java.util.ChildFn"] = { kind: "interface", abstract: true, typeParameters: [], supertypes: ["java.util.BaseFn"], members: [member("accept", ["java.lang.String"], "void", { abstract: true })] };
  const libs = librariesOf(types);
  for (const name of ["a", "b", "e", "k", "l", "p"]) assert.deepEqual(await typeAt([ORDER, use], name, libs), { kind: "repository", type: "app.Order" });
  for (const name of ["f", "h", "i", "j", "m", "q", "s", "u", "v", "w"]) assert.deepEqual(await typeAt([ORDER, use], name, libs), { kind: "unknown", cause: "inference-needed" });
  assert.deepEqual(await typeAt([ORDER, use], "x", libs), { kind: "library", fqn: "java.util.List", basis: "declared-jdk", args: [{ kind: "library", fqn: "java.lang.String", basis: "declared-jdk" }] });
  assert.deepEqual(await typeAt([ORDER, use], "g", libs), { kind: "library", fqn: "java.lang.String", basis: "declared-jdk" });
  assert.deepEqual(await typeAt([ORDER, use], "n", libs), { kind: "library", fqn: "java.lang.String", basis: "declared-jdk" });
  assert.deepEqual(await typeAt([ORDER, use], "o", libs), { kind: "library", fqn: "java.lang.String", basis: "declared-jdk" });
  assert.deepEqual(await typeAt([ORDER, use], "r", libs), { kind: "library", fqn: "java.lang.String", basis: "declared-jdk" });
  assert.deepEqual(await typeAt([ORDER, use], "t", libs), { kind: "unknown", cause: "signatures-absent" });
});
const U1_USE = java("Use.java", [
  "package app;",
  "import java.util.List;",
  "import java.util.Optional;",
  "class Use {",
  "  List<String> items;",
  "  void run(Order order, Optional<Order> maybe, Object any) {",
  "    order.lines();",
  "    maybe.get();",
  "    ((List<String>) any).stream();",
  "    new java.util.ArrayList<String>();",
  "    missing.call();",
  "  }",
  "}",
]);

test("an expression's type is a repository type, a library type with its arguments, or unknown with its cause", async () => {
  const libs = librariesOf();
  const sources = [ORDER, U1_USE];

  assert.deepEqual(await typeAt(sources, "order", libs), { kind: "repository", type: "app.Order" });
  assert.deepEqual(await typeAt(sources, "order.lines()", libs), {
    kind: "library",
    fqn: "java.util.List",
    basis: "declared-jdk",
    args: [{ kind: "library", fqn: "java.lang.String", basis: "declared-jdk" }],
  });
  assert.deepEqual(await typeAt(sources, "maybe.get()", libs), { kind: "repository", type: "app.Order" });
  assert.deepEqual(await typeAt(sources, "((List<String>) any).stream()", libs), {
    kind: "library",
    fqn: "java.util.stream.Stream",
    basis: "declared-jdk",
    args: [{ kind: "library", fqn: "java.lang.String", basis: "declared-jdk" }],
  });
  assert.deepEqual(await typeAt(sources, "missing", libs), { kind: "unknown", cause: "name-unbound" });
  assert.deepEqual(await typeAt(sources, "order.lines()"), {
    kind: "library",
    fqn: "java.util.List",
    basis: "named",
    args: [{ kind: "library", fqn: "java.lang.String", basis: "named" }],
  });
});

test("a field read past a proven library type is not itself a type name without signatures", async () => {
  const use = java("Use.java", [
    "package app;", "import java.lang.System;", "import lib.lowercase;", "class Use {",
    " void run() { System.out.println(1); java.lang.System.out.println(2); lowercase.field.call(); org.lib.Type.field.call(); java.util.Map.Entry.comparingByKey(); }", "}",
  ]);
  for (const expression of ["System.out", "java.lang.System.out", "lowercase.field"]) {
    assert.deepEqual(await typeAt([use], expression), { kind: "unknown", cause: "signatures-absent" });
  }
  assert.equal((await typeAt([use], "org.lib.Type.field") as { kind: string }).kind, "unknown");
  assert.deepEqual(await typeAt([use], "java.lang.System"), { kind: "type-name", names: { kind: "library", fqn: "java.lang.System", basis: "named" } });
  const types = jdkTypes();
  types["java.util.Map"] = { kind: "interface", abstract: true, typeParameters: [], supertypes: [], members: [] };
  types["java.util.Map.Entry"] = { kind: "interface", abstract: true, typeParameters: [], supertypes: [], members: [] };
  assert.deepEqual(await typeAt([use], "java.util.Map.Entry", librariesOf(types)), { kind: "type-name", names: { kind: "library", fqn: "java.util.Map.Entry", basis: "declared-jdk" } });
});

test("only a static field of a library type name is typed from its signatures", async () => {
  const use = java("Use.java", ["package app;", "class Use {", "  void run(Boolean value) { Boolean.TRUE.booleanValue(); Boolean.COUNT++; Boolean.NAMES.clone(); Boolean.ITEMS.size(); Boolean.AMBIG.toString(); Boolean.instanceField.toString(); value.instanceField.toString(); }", "}"]);
  const types = jdkTypes();
  types["java.lang.Boolean"] = { ...types["java.lang.Boolean"]!, fields: [
    ...types["java.lang.Boolean"]!.fields!,
    { name: "COUNT", type: "int", static: true },
    { name: "NAMES", type: "java.lang.String[]", static: true },
    { name: "ITEMS", type: "java.util.List<java.lang.String>", static: true },
    { name: "AMBIG", type: "java.lang.String", static: true },
    { name: "AMBIG", type: "java.lang.Boolean", static: true },
    { name: "instanceField", type: "java.lang.String", static: false },
  ] };
  const libraries = librariesOf(types);
  assert.deepEqual(await typeAt([use], "Boolean.TRUE", libraries), { kind: "library", fqn: "java.lang.Boolean", basis: "declared-jdk" });
  assert.deepEqual(await typeAt([use], "Boolean.TRUE"), { kind: "unknown", cause: "signatures-absent" });
  assert.deepEqual(await typeAt([use], "Boolean.COUNT", libraries), { kind: "primitive", name: "int" });
  assert.deepEqual(await typeAt([use], "Boolean.NAMES", libraries), { kind: "array", element: { kind: "library", fqn: "java.lang.String", basis: "declared-jdk" } });
  assert.deepEqual(await typeAt([use], "Boolean.ITEMS", libraries), { kind: "library", fqn: "java.util.List", basis: "declared-jdk", args: [{ kind: "library", fqn: "java.lang.String", basis: "declared-jdk" }] });
  assert.deepEqual(await typeAt([use], "Boolean.AMBIG", libraries), { kind: "unknown", cause: "member-unsettled" });
  assert.deepEqual(await typeAt([use], "Boolean.instanceField", libraries), { kind: "unknown", cause: "signatures-absent" });
  assert.deepEqual(await typeAt([use], "value.instanceField", libraries), { kind: "unknown", cause: "signatures-absent" });
});

const SUBTYPES = [
  java("Base.java", ["package app;", "", "public class Base {}"]),
  java("Child.java", ["package app;", "", "public class Child extends Base {}"]),
  java("Open.java", ["package app;", "", "public class Open extends com.lib.Thing {}"]),
  java("Use.java", [
    "package app;",
    "class Use {",
    "  void run(Base base, Child child, Open open, String text) {",
    "    Object nothing = null;",
    "    base.toString();",
    "    child.toString();",
    "    open.toString();",
    "    text.trim();",
    "    nothing.toString();",
    "  }",
    "}",
  ]),
];

test("a value is below a type by the declared hierarchy, and undecided where it is open", async () => {
  await overSources(SUBTYPES, librariesOf(), ({ typeOf, typing, file }) => {
    const base = typeOf("base") as JavaType;
    const child = typeOf("child") as JavaType;
    const open = typeOf("open") as JavaType;
    const text = typeOf("text") as JavaType;
    const nothing = typeOf("null") as JavaType;

    assert.equal(typing.isSubtype(child, base, file), "yes");
    assert.equal(typing.isSubtype(base, child, file), "no");
    assert.equal(typing.isSubtype(open, base, file), "undecided");
    assert.equal(typing.isSubtype(nothing, base, file), "yes");
    assert.equal(typing.isSubtype(text, base, file), "no");
  });
  await overSources(SUBTYPES, undefined, ({ typeOf, typing, file }) => {
    const base = typeOf("base") as JavaType;
    const text = typeOf("text") as JavaType;
    assert.equal(typing.isSubtype(text, base, file), "undecided");
  });
});

test("generic arguments must agree before conditional types or subtyping are proven", async () => {
  const box = java("Box.java", ["package app;", "class Box<T> { T get() { return null; } }"]);
  const use = java("Use.java", [
    "package app;", "import java.util.List;", "class Use {",
    " void run(boolean flag, Box<Order> orders, Box<String> strings, Box<Order> same, Box<Order>[] orderArrays, Box<String>[] stringArrays, List<Order> listedOrders, List<String> listedStrings, Box<?> anyOrder, Box<?> anyString) {",
    "  (flag ? orders : strings).get(); (flag ? orders : same).get();",
    "  Object array = flag ? orderArrays : stringArrays; Object list = flag ? listedOrders : listedStrings; Object wildcard = flag ? anyOrder : anyString;",
    " }", "}",
  ]);
  await overSources([ORDER, box, use], librariesOf(), ({ typeOf, typing, file }) => {
    assert.deepEqual(plain(typeOf("flag ? orders : strings")), { kind: "unknown", cause: "union-type" });
    assert.deepEqual(plain(typeOf("flag ? orders : same")), { kind: "repository", type: "app.Box", args: [{ kind: "repository", type: "app.Order" }] });
    assert.deepEqual(plain(typeOf("flag ? orderArrays : stringArrays")), { kind: "unknown", cause: "union-type" });
    assert.deepEqual(plain(typeOf("flag ? listedOrders : listedStrings")), { kind: "unknown", cause: "union-type" });
    assert.deepEqual(plain(typeOf("flag ? anyOrder : anyString")), { kind: "unknown", cause: "union-type" });
    assert.notEqual(typing.isSubtype(typeOf("orders") as JavaType, typeOf("strings") as JavaType, file), "yes");
    assert.notEqual(typing.isSubtype(typeOf("listedOrders") as JavaType, typeOf("listedStrings") as JavaType, file), "yes");
  });
});

test("a member's type is what the receiver states for the type variable it writes and at most its bound where nothing states it, and a member of a value at most of a type has none, since a type below may declare it again", async () => {
  const sources = [
    java("Animal.java", ["package app;", "class Animal {}"]),
    java("Dog.java", ["package app;", "class Dog extends Animal {}"]),
    java("Size.java", ["package app;", "enum Size { S, L }"]),
    java("Box.java", ["package app;", "class Box<T extends Animal, S extends Size> { T item; T[] many; S size; T one() { return item; } Animal pet() { return item; } <T> T as(Object x) { return null; } }"]),
    java("DogBox.java", ["package app;", "class DogBox extends Box<Dog, Size> {}"]),
    java("Holder.java", ["package app;", "class Holder<B extends DogBox> { B box; }"]),
    java("Use.java", ["package app;", "class Use {", " void run(DogBox dogs, Box<Dog, Size> own, SomeBox<?, ?> open, SomeHolder<?> holder) {", "  use(dogs.item, dogs.one(), own.many, own.as(dogs), open.item, open.size, holder.box, holder.box.pet(), holder.box.size, dogs.pet());", " }", "}"]),
    java("SomeBox.java", ["package app;", "class SomeBox<A extends Dog, B extends Size> extends Box<A, B> {}"]),
    java("SomeHolder.java", ["package app;", "class SomeHolder<C extends DogBox> extends Holder<C> {}"]),
  ];
  const dog = { kind: "repository", type: "app.Dog" };
  const animal = { kind: "repository", type: "app.Animal" };
  assert.deepEqual(await typeAt(sources, "dogs.item"), dog);
  assert.deepEqual(await typeAt(sources, "dogs.one()"), dog);
  assert.deepEqual(await typeAt(sources, "own.many"), { kind: "array", element: dog });
  assert.deepEqual(await typeAt(sources, "own.as(dogs)"), { kind: "unknown", cause: "type-variable" });
  assert.deepEqual(await typeAt(sources, "open.item"), { ...animal, atMost: true, bound: true });
  assert.deepEqual(await typeAt(sources, "open.size"), { kind: "repository", type: "app.Size", bound: true });
  assert.deepEqual(await typeAt(sources, "holder.box"), { kind: "repository", type: "app.DogBox", atMost: true, bound: true });
  for (const member of ["holder.box.pet()", "holder.box.size"]) assert.deepEqual(await typeAt(sources, member), { kind: "unknown", cause: "type-variable" }, member);
  assert.deepEqual(await typeAt(sources, "dogs.pet()"), animal);
});

test("a type variable a library class bounds is at most it unless its signature, or without signatures the language, lets nothing extend it", async () => {
  const sources = [
    java("Box.java", ["package app;", "class Box<T extends java.util.Optional<String>, S extends String> { T found; S text; }"]),
    java("Some.java", ["package app;", "class Some<A extends java.util.Optional<String>, B extends String> extends Box<A, B> {}"]),
    java("Use.java", ["package app;", "class Use { void run(Some<?, ?> box) { use(box.found, box.text); } }"]),
  ];
  const sealed = jdkTypes();
  for (const fqn of ["java.util.Optional", "java.lang.String"]) sealed[fqn] = { ...sealed[fqn]!, final: true };
  const read = async (text: string, libraries?: LibraryReading) => {
    const { fqn, atMost } = (await typeAt(sources, text, libraries)) as { fqn: string; atMost?: true };
    return [fqn, atMost === true];
  };
  assert.deepEqual(await read("box.found", librariesOf(sealed)), ["java.util.Optional", false]);
  assert.deepEqual(await read("box.found", librariesOf()), ["java.util.Optional", true]);
  assert.deepEqual(await read("box.text", librariesOf()), ["java.lang.String", true]);
  assert.deepEqual(await read("box.text"), ["java.lang.String", false]);
});

test("a type variable a member writes among its type arguments is what the receiver states, at any depth, and keeps its declaration's reading for a raw receiver, a wildcard or a variable of the method", async () => {
  const sources = [
    java("Animal.java", ["package app;", "class Animal {}"]),
    java("Dog.java", ["package app;", "class Dog extends Animal {}"]),
    java("Page.java", ["package app;", "import java.util.*;", "class Page<K, T extends Animal> { List<Optional<T>> items; List<Optional<T>>[] rows; Page<T, Dog> next() { return null; } <T> List<T> as(Object x) { return null; } }"]),
    java("DogPage.java", ["package app;", "class DogPage<L> extends Page<L, Dog> {}"]),
    java("Use.java", ["package app;", "class Use {", " void run(Page<String, Dog> own, DogPage<String> dogs, Page raw, Page<String, ?> open) {", "  use(own.items, own.rows, own.next(), own.as(dogs), dogs.items, raw.items, open.items);", " }", "}"]),
  ];
  const dog = { kind: "repository", type: "app.Dog" };
  const items = (argument: unknown) => ({ kind: "library", fqn: "java.util.List", basis: "declared-jdk", args: [{ kind: "library", fqn: "java.util.Optional", basis: "declared-jdk", args: [argument] }] });
  const read = (text: string) => typeAt(sources, text, librariesOf());
  assert.deepEqual(await read("own.items"), items(dog));
  assert.deepEqual(await read("own.rows"), { kind: "array", element: items(dog) });
  assert.deepEqual(await read("dogs.items"), items(dog));
  assert.deepEqual(await read("own.next()"), { kind: "repository", type: "app.Page", args: [dog, dog] });
  const declared = { kind: "repository", type: "app.Animal", bound: true, atMost: true };
  assert.deepEqual(await read("raw.items"), items(declared));
  assert.deepEqual(await read("open.items"), items(declared));
  assert.deepEqual(await read("own.as(dogs)"), { kind: "library", fqn: "java.util.List", basis: "declared-jdk", args: [{ kind: "unknown", cause: "type-variable" }] });
});

const U2_USE = java("Use.java", [
  "package app;", "import java.util.List;", "class Use {",
  " void run(Order order, List<Order> orders, Object any) {",
  "  var kept = order; kept.lines();",
  "  for (Order each : orders) { each.lines(); }",
  "  if (any instanceof Order typed) { typed.lines(); }",
  "  try { any.hashCode(); } catch (IllegalStateException | IllegalArgumentException failed) { failed.getMessage(); }",
  "  var self = self;", " }", "}",
]);

test("a local's type is its declaration's, and a var local's its initializer's", async () => {
  for (const name of ["kept", "each", "typed"]) assert.deepEqual(await typeAt([ORDER, U2_USE], name), { kind: "repository", type: "app.Order" });
  assert.deepEqual(await typeAt([ORDER, U2_USE], "failed"), { kind: "unknown", cause: "union-type" });
  assert.deepEqual(await typeAt([ORDER, U2_USE], "self"), { kind: "unknown", cause: "recursive" });
});

function framesNow(): number {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = Infinity;
  const frames = new Error().stack!.split("\n").length;
  Error.stackTraceLimit = limit;
  return frames;
}

/** Reads `lines` as a method body of a `Use` whose calls the overload selection settles, with the members asked and the frames on the stack at each; `outermost` types the first argument of every call of the name. */
async function selecting<T>(lines: readonly string[], use: (read: { typeOf(text: string, last?: boolean): unknown; outermost(call: string): unknown[]; asked: readonly string[]; stacks: readonly number[] }) => T, members: readonly string[] = []): Promise<T> {
  const parser = await createJavaParser();
  return withJavaSources(parser, (parse) => {
    const { files } = parse([ORDER, java("Use.java", ["package app;", "class Use {", " Use f(int x) { return this; }", " String f(String x) { return x; }", " Use h(Use x, Use y, Use z) { return x; }", " Use h(Use x, Use y, String z) { return x; }", ...members, " void run(Use svc) {", ...lines, " }", "}"])]);
    const project = createJavaProject(files);
    const asked: string[] = [];
    const stacks: number[] = [];
    const typing: ReturnType<typeof createExpressionTyping> = createExpressionTyping({
      project,
      above: (type) => [type],
      ancestors: (type) => [type],
      selected: (invocation, file) => {
        asked.push(invocation.text);
        stacks.push(framesNow());
        const name = invocation.childForFieldName("name")?.text;
        const selection = selectOverload(project.types.flatMap((type) => type.methods).filter((method) => method.name === name), invocation, file, typing);
        return selection.kind === "selected" ? { method: selection.methods[0]! } : undefined;
      },
    });
    const file = files.find(({ path }) => path.endsWith("/Use.java"))!;
    const outermost = (call: string) => file.root.descendantsOfType("method_invocation").filter((node) => node?.childForFieldName("name")?.text === call).map((node) => plain(typing.typeOf(node!.childForFieldName("arguments")!.namedChildren[0]!, file)));
    return use({ asked, stacks, outermost, typeOf: (text, last = false) => plain(typing.typeOf(file.root.descendantsOfType(EXPRESSION_KINDS).filter((node) => node !== null && node.text === text && isUse(node)).at(last ? -1 : 0)!, file)) });
  });
}

test("a var whose initializer reads it is recursive whichever expression is asked first, and leaves the variables beside it typed", async () => {
  const lines = ["  var self = svc.f(self);", "  var next = svc.f(1);", "  use(self, next);"];
  const recursive = { kind: "unknown", cause: "recursive" };
  const unsettled = { kind: "unknown", cause: "member-unsettled" };
  for (const order of [["self", "svc.f(self)", "last"], ["last", "svc.f(self)", "self"], ["svc.f(self)", "self", "last"]]) {
    await selecting(lines, ({ typeOf }) => {
      const answers = new Map(order.map((asked) => [asked, asked === "last" ? typeOf("self", true) : typeOf(asked)]));
      assert.deepEqual([answers.get("self"), answers.get("last"), answers.get("svc.f(self)")], [recursive, recursive, unsettled], `asked first: ${order[0]}`);
      assert.deepEqual(typeOf("next", true), { kind: "repository", type: "app.Use" });
    });
  }
});

test("a chain of var links that each use the one before twice types every link once", async () => {
  const links = Array.from({ length: 30 }, (_, index) => index + 1);
  await selecting(["  var v0 = svc;", "  var other = unread();", ...links.map((link) => `  var v${link} = svc.h(v${link - 1}, v${link - 1}, other);`), "  use(v30);"], ({ typeOf, asked }) => {
    assert.deepEqual(typeOf("v30", true), { kind: "repository", type: "app.Use" });
    assert.equal(asked.length, links.length + 1);
  });
  await selecting(["  var v0 = 1;", ...links.map((link) => `  var v${link} = svc.w(v${link - 1}) + svc.w(v${link - 1});`), "  use(v30);"], ({ typeOf, asked }) => {
    assert.deepEqual(typeOf("v30", true), { kind: "primitive", name: "int" });
    assert.equal(asked.length, 2 * links.length);
  }, [" int w(int x) { return x; }"]);
});

test("operands, receivers, arguments and variables that nest deeper are read at no deeper a stack", async () => {
  const shapes: Record<string, (depth: number) => string[]> = {
    operands: (depth) => [`  use(svc.w(1)${" + 1".repeat(depth)});`],
    receivers: (depth) => [`  use(svc${".f(1)".repeat(depth)});`],
    arguments: (depth) => [`  use(${"svc.g(".repeat(depth)}svc${")".repeat(depth)});`],
    variables: (depth) => ["  var s0 = svc.f(1);", ...Array.from({ length: depth }, (_, index) => `  var s${index + 1} = s${index};`), `  use(s${depth});`],
  };
  for (const [shape, lines] of Object.entries(shapes)) {
    const deepest = (depth: number) => selecting(lines(depth), ({ outermost, stacks }) => {
      assert.notEqual((outermost("use")[0] as { kind: string }).kind, "unknown");
      return Math.max(...stacks);
    }, [" Use g(Use x) { return x; }", " int w(int x) { return x; }"]);
    assert.equal(await deepest(40), await deepest(4), shape);
  }
});

test("a type variable whose bound names it again is its bound, with that argument recursive", async () => {
  const use = java("Use.java", ["package app;", "class Pair<A, B> { A a; B b; }", "class Use {", " <T extends Comparable<T>, K extends Order, A extends Pair<B, K>, B extends Pair<A, K>, X extends Y, Y extends X> void run(T one, A a, B b, X x) {", "  use(one, a, b, a.b, a.a, x);", " }", "}"]);
  const recursive = { kind: "unknown", cause: "recursive" };
  const order = { kind: "repository", type: "app.Order", bound: true };
  const pair = { kind: "repository", type: "app.Pair", args: [recursive, order], bound: true };
  assert.deepEqual(await typeAt([ORDER, use], "one"), { kind: "library", fqn: "java.lang.Comparable", basis: "named", args: [recursive], bound: true });
  await overSources([ORDER, use], undefined, ({ typeOf }) => assert.deepEqual(["b", "a", "a.b", "a.a", "x"].map((text) => plain(typeOf(text))), [pair, pair, order, recursive, recursive]));
});

test("each expression form has one rule", async () => {
  const shelf = java("Shelf.java", ["package app;", "public class Shelf {", " public static final Order FIRST = null;", " public Order top;", " public Order[] all;", "}"]);
  const use = java("Use.java", ["package app;", "class Use {", " void run(Shelf shelf, boolean flag, int count) {", " shelf.top.lines(); Shelf.FIRST.lines(); shelf.all[0].lines();", " (flag ? shelf.top : null).lines();", " String text = \"a\" + count; long total = count + 1L;", " shelf.toString().trim(); new Order().lines(); new Order() { }.lines();", " }", "}"]);
  const sources = [ORDER, shelf, use];
  for (const text of ["shelf.top", "Shelf.FIRST", "shelf.all[0]", "(flag ? shelf.top : null)"]) assert.deepEqual(await typeAt(sources, text), { kind: "repository", type: "app.Order" });
  assert.deepEqual(await typeAt(sources, '\"a\" + count'), { kind: "library", fqn: "java.lang.String", basis: "named" });
  assert.deepEqual(await typeAt(sources, "count + 1L"), { kind: "primitive", name: "long" });
  assert.deepEqual(await typeAt(sources, "shelf.toString()"), { kind: "library", fqn: "java.lang.String", basis: "named" });
  assert.deepEqual(await typeAt(sources, "new Order()"), { kind: "repository", type: "app.Order", exact: true });
  assert.deepEqual(await typeAt(sources, "new Order() { }"), { kind: "unknown", cause: "form-not-read" });
});

test("variable forms preserve array dimensions and infer enhanced-for elements", async () => {
  const use = java("Use.java", ["package app;", "class Use {", " void run(Order[] orders, java.util.List<Order> listed, Order... rest) {", " Order local[] = orders; local.clone(); rest.clone();", " for (var each : orders) { each.lines(); }", " for (var item : listed) { item.lines(); }", " }", "}"]);
  assert.deepEqual(await typeAt([ORDER, use], "local"), { kind: "array", element: { kind: "repository", type: "app.Order" } });
  assert.deepEqual(await typeAt([ORDER, use], "rest"), { kind: "array", element: { kind: "repository", type: "app.Order" } });
  assert.deepEqual(await typeAt([ORDER, use], "each"), { kind: "repository", type: "app.Order" });
  assert.deepEqual(await typeAt([ORDER, use], "item", librariesOf()), { kind: "repository", type: "app.Order" });
});

test("numeric, boolean, array and wrapper expressions follow their language rules", async () => {
  const use = java("Use.java", ["package app;", "class Use {", " void run(int count, long wide, boolean flag) {", " Object[] values = new Order[2][];", " Object a = count << wide; Object b = -count; Object c = !flag;", " Object d = count == wide; Object e = count++; Object f = count = 2;", " Object g = Order.class; Object h = 'x'; Object i = 2.0f;", " Object j = new Order[2][];", " }", "}"]);
  for (const expression of ["count << wide", "-count", "count++", "count = 2"]) assert.deepEqual(await typeAt([ORDER, use], expression), { kind: "primitive", name: "int" });
  for (const expression of ["!flag", "count == wide"]) assert.deepEqual(await typeAt([ORDER, use], expression), { kind: "primitive", name: "boolean" });
  assert.deepEqual(await typeAt([ORDER, use], "'x'"), { kind: "primitive", name: "char" });
  assert.deepEqual(await typeAt([ORDER, use], "2.0f"), { kind: "primitive", name: "float" });
  assert.deepEqual(await typeAt([ORDER, use], "new Order[2][]"), { kind: "array", element: { kind: "array", element: { kind: "repository", type: "app.Order" } } });
});

test("a conditional over primitives and wrappers has the type the language gives it, and none where a constant or an inference it rests on is not read", async () => {
  /** Each conditional with the type javac 25 gives it; `undefined` where the reading leaves it open. */
  const conditionals: readonly (readonly [string, string | undefined])[] = [
    ["b ? s : y", "short"], ["b ? c : s", "int"], ["b ? c : y", "int"], ["b ? s : i", "int"], ["b ? c : 0L", "long"],
    ["b ? c : 0", "char"], ["b ? 65535 : c", "char"], ["b ? c : 65536", "int"], ["b ? c : -1", "int"], ["b ? y : -128", "byte"], ["b ? y : 128", "int"], ["b ? s : (32767)", "short"], ["b ? c : ~0", "int"],
    ["b ? c : call()", "int"], ["b ? c : count", "int"], ["b ? c : late", "int"], ["b ? c : this.count", "int"], ["b ? c : i + 1", "int"], ["b ? c : local", "int"],
    ["b ? c : ZERO", undefined], ["b ? c : Use.ZERO", undefined], ["b ? c : fixed", undefined], ["b ? c : 1 + 1", undefined],
    ["b ? i : I", "int"], ["b ? S : Y", "short"], ["b ? C : 0", "char"], ["b ? C : I", "int"], ["b ? c : I", "int"], ["b ? c : boxed", "int"], ["b ? I : L", "long"], ["b ? true : B", "boolean"],
    ["b ? id(I) : 0", undefined], ["b ? true : i", undefined], ["b ? t : 5", undefined], ["b ? c : t", undefined],
  ];
  const use = java("Use.java", ["package app;", "class Use {", " static final int ZERO = 0; int count; final int late; Use() { late = 1; }", " int call() { return 1; }", " Integer id(Integer x) { return x; }",
    " <T extends Character> void run(boolean b, byte y, short s, char c, int i, Byte Y, Short S, Character C, Integer I, Long L, Boolean B, T t) {", "  int local = 0; final int fixed = 3; final Integer boxed = 3;", ...conditionals.map(([text]) => `  use(${text});`), " }", "}"]);
  await overSources([use], undefined, ({ typeOf }) => {
    assert.deepEqual(conditionals.map(([text]) => [text, ((type) => type.kind === "primitive" ? type.name : undefined)(typeOf(text))]), conditionals);
  });
});

test("a primitive passed as a library type variable makes the variable its wrapper", async () => {
  const use = java("Use.java", ["package app;", "import java.util.Optional;", "class Use {", " void run(int id, Integer boxed) { use(Optional.ofNullable(id).get(), Optional.ofNullable(boxed).get()); }", "}"]);
  for (const value of ["id", "boxed"]) assert.deepEqual(await typeAt([use], `Optional.ofNullable(${value}).get()`, librariesOf()), { kind: "library", fqn: "java.lang.Integer", basis: "named" }, value);
});

test("return typing drops only overloads proven inapplicable", async () => {
  const use = java("Use.java", ["package app;", "class Use {", " String choose(String x) { return x; }", " int choose(int x) { return x; }", " void run() { choose(\"x\"); choose(unknown()); }", "}"]);
  assert.deepEqual(await typeAt([use], 'choose("x")'), { kind: "library", fqn: "java.lang.String", basis: "named" });
  assert.deepEqual(await typeAt([use], "choose(unknown())"), { kind: "unknown", cause: "member-unsettled" });
});

test("a simple name beside an on-demand import is the platform type that offers it, unless a nearer declaration or an unread supertype may bind it", async () => {
  const use = (imported: string, header = "class Use") => java("Use.java", ["package app;", `import ${imported}.*;`, `${header} {`, "  void run(Long id, Map.Entry pair) { id.intValue(); pair.getKey(); }", "}"]);
  const unresolved = { kind: "unknown", cause: "type-unresolved" };

  assert.deepEqual(await typeAt([use("vendor")], "id"), { kind: "library", fqn: "java.lang.Long", basis: "named" });
  assert.deepEqual(await typeAt([use("java.util")], "pair"), { kind: "library", fqn: "java.util.Map.Entry", basis: "named" });
  assert.deepEqual(await typeAt([use("vendor.*;import java.util")], "pair"), { kind: "library", fqn: "java.util.Map.Entry", basis: "named" });
  assert.deepEqual(await typeAt([use("vendor")], "pair"), unresolved);
  assert.deepEqual(await typeAt([use("vendor"), java("Long.java", ["package app;", "public class Long {}"])], "id"), { kind: "repository", type: "app.Long" });
  assert.deepEqual(await typeAt([use("vendor", "class Use extends com.lib.Base")], "id"), unresolved);
});

test("each link of a call chain asks which member it names once, though the member reading types the same receiver again", async () => {
  const parser = await createJavaParser();
  withJavaSources(parser, (parse) => {
    const chain = `start()${".next()".repeat(6)}`;
    const { files } = parse([java("Use.java", ["package app;", "class Use {", "  Use start() { return this; }", "  Use next() { return this; }", `  void run() { ${chain}; }`, "}"])]);
    const project = createJavaProject(files);
    const asked: string[] = [];
    const typing: ReturnType<typeof createExpressionTyping> = createExpressionTyping({
      project,
      above: (type) => [type],
      ancestors: (type) => [type],
      selected: (invocation, file) => {
        asked.push(invocation.text);
        const receiver = invocation.childForFieldName("object");
        if (receiver !== null) typing.typeOf(receiver, file);
        return undefined;
      },
    });
    const outermost = files[0]!.root.descendantsOfType("method_invocation").find((node) => node?.text === chain)!;

    assert.deepEqual(plain(typing.typeOf(outermost, files[0]!)), { kind: "repository", type: "app.Use" });
    assert.deepEqual(asked.toSorted(), [...new Set(asked)].toSorted());
    assert.equal(asked.length, 7);
  });
});
