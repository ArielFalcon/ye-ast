import assert from "node:assert/strict";
import test from "node:test";
import type { DerivedFacts } from "../../ports/derived-facts.port.ts";
import { createJavaParser } from "./java-parser.adapter.ts";
import { createJavaMemberNames } from "./java-member-names.adapter.ts";

const read = (lines: readonly string[], path = "src/A.java", reader = createJavaMemberNames(createJavaParser)) => reader.memberNames({ path, content: lines.join("\n") });

test("Java method and constructor references name their referenced declarations", async () => {
  const result = await read(["class A { void run() { list.map(this::fmt); list.map(A::new); } String fmt(String s) { return s; } }"]);
  assert.deepEqual(result.calls?.filter((call) => call.kind === "references").map(({ name, callee }) => [name, callee]), [["fmt", "fmt"], ["A", "A"]]);
});

test("declarations retain method and constructor spans and their exact type containers", async () => {
  const answer = await read(["class Box {", "  Box() {}", "  void run() {}", "  interface Port { void send(); }", "}"]);
  const callables = answer.declarations.filter(({ invoked }) => invoked);
  assert.deepEqual(callables.map(({ name, kind, span, container }) => [name, kind, span.start, container]), [
    ["Box", "method", { line: 2, column: 2 }, { line: 1, column: 0 }],
    ["run", "method", { line: 3, column: 2 }, { line: 1, column: 0 }],
    ["send", "method", { line: 4, column: 19 }, { line: 4, column: 2 }],
  ]);
  assert.ok(callables.every(({ span }) => span.end.column > span.start.column));
});

test("every type and every member of a type is a declaration of its kind, under the declaration that holds it", async () => {
  const { declarations } = await read([
    "package p;",
    "record Point(@Min(1) int x, int y) {",
    "  static final int LIMIT = 1; static int count;",
    "  Point { }",
    "}",
    "@interface Check { String message() default \"\"; int LEVEL = 2; }",
    "interface Port { int MAX = 1, MIN = 0; }",
    "enum Color { RED { int code() { return 1; } } }",
  ]);
  const at = ({ line, column }: { line: number; column: number }) => `${line}:${column}`;
  const names = new Map([["1:0", "p"], ...declarations.map(({ name, span }) => [at(span.start), name] as const)]);
  assert.deepEqual(declarations.map(({ name, kind, container }) => `${kind} ${container === undefined ? "" : names.get(at(container))}.${name}`), [
    "class p.Point", "field Point.x", "field Point.y", "constant Point.LIMIT", "field Point.count", "method Point.Point",
    "interface p.Check", "method Check.message", "constant Check.LEVEL", "interface p.Port", "constant Port.MAX", "constant Port.MIN",
    "enum p.Color", "enum_member Color.RED", "method RED.code",
  ]);
});

/** Each form: its source, the declared name read, and the signature of every declaration of that name, in source order. */
const SIGNATURES: readonly (readonly [form: string, lines: readonly string[], name: string, signatures: readonly (string | undefined)[]])[] = [
  ["a parameter list over several lines holds no comment, annotation or dropped modifier", [
    "class A {",
    "  @GetMapping(\"/owners\")",
    "  public static final List<@NonNull /* never null */ Owner> find(",
    "      @RequestParam(defaultValue = \"1\") final int page, // the page",
    "      /* the names */ String... names",
    "  ) throws IOException, app.Missing { return null; }",
    "}",
  ], "find", ["public static List<Owner> find(int page, String... names) throws IOException, app.Missing"]],
  ["bounds and wildcards are spaced by their tokens, not by the source", ["interface A { <K,V extends Comparable<?  super V>&Serializable> Map . Entry<K,V> sort(Map<K,V>source); }"], "sort", ["<K, V extends Comparable<? super V> & Serializable> Map.Entry<K, V> sort(Map<K, V> source)"]],
  ["array dimensions written after a name stay there", ["class A { int[] rows(A this, String cells[])[] { return null; } }"], "rows", ["int[] rows(String cells[])[]"]],
  ["each overload has its own", ["class A { void put(int a) {} void put(String a, int b) {} }"], "put", ["void put(int a)", "void put(String a, int b)"]],
  ["a class and its generic constructor", ["public abstract class Box<T> extends Base<T> implements Port, Other<T> { protected <U> Box(U value) {} }"], "Box", ["public abstract Box<T> extends Base<T> implements Port, Other<T>", "protected <U> Box(U value)"]],
  ["a record states its components, and its compact constructor none", ["record Point<T>(@Min(1) int x, T... rest) implements Shape { public Point { } }"], "Point", ["Point<T>(int x, T... rest) implements Shape", "public Point"]],
  ["an interface", ["class A { private interface Port<T> extends B, C<T> { int LIMIT = 1; } }"], "Port", ["private Port<T> extends B, C<T>"]],
  ["an enum", ["public enum Color implements Paint { RED }"], "Color", ["public Color implements Paint"]],
  ["an annotation type", ["public @interface Audited { String value() default \"x\"; }"], "Audited", ["public Audited"]],
  ["a field carries none, whatever it holds", ["class A { private Supplier<Integer> supply = () -> 1; }"], "supply", [undefined]],
];

test("a declaration carries its header as its signature", async () => {
  const signatures = await Promise.all(SIGNATURES.map(async ([form, lines, name]) => [form, (await read(lines)).declarations.filter((one) => one.name === name).map(({ signature }) => signature)]));
  assert.deepEqual(signatures, SIGNATURES.map(([form, , , expected]) => [form, expected]));
});

test("methods and fields of classes, interfaces, local and anonymous classes are names", async () => {
  assert.deepEqual((await read([
    "public class A {",
    "  private int count, total;",
    "  void run() {",
    "    class Local { void localOnly() {} }",
    "    Runnable task = new Runnable() { public void anonymousOnly() {} };",
    "  }",
    "  interface Port { int LIMIT = 1; void send(); }",
    "}",
  ])).names, ["LIMIT", "anonymousOnly", "count", "localOnly", "run", "send", "total"]);
});

test("a record's components are its accessor names, beside its own methods", async () => {
  assert.deepEqual((await read(["public record Point(int x, int y) {", "  int sum() { return x + y; }", "}"])).names, ["sum", "x", "y"]);
});

test("enum constants are names", async () => {
  assert.deepEqual((await read(["enum Color { RED, GREEN; void paint() {} }"])).names, ["GREEN", "RED", "paint"]);
});

test("a source that does not parse declares none", async () => {
  let created = 0;
  const reader = createJavaMemberNames(async () => (created += 1, createJavaParser()));
  assert.deepEqual(await read(["class {"], "src/A.java", reader), { names: [], functionValueCalls: [], callables: [], declarations: [], receiverBindings: [], functionValues: [] });
  assert.equal(created, 1);
});

test("every method is a callable: overridable unless static, private or final, with a body only when written", async () => {
  assert.deepEqual((await read([
    "public interface Port {",
    "  void send();",
    "  default void run() {}",
    "  static void helper() {}",
    "  private void inner() {}",
    "}",
    "abstract class Base {",
    "  @Deprecated",
    "  abstract void area();",
    "  final void fixed() {}",
    "}",
  ])).callables, [
    { name: "send", start: 2, nameLine: 2, body: false, overridable: true },
    { name: "run", start: 3, nameLine: 3, body: true, overridable: true },
    { name: "helper", start: 4, nameLine: 4, body: true, overridable: false },
    { name: "inner", start: 5, nameLine: 5, body: true, overridable: false },
    { name: "area", start: 8, nameLine: 9, body: false, overridable: true },
    { name: "fixed", start: 10, nameLine: 10, body: true, overridable: false },
  ]);
});

test("a member call is a function-value call when its own file binds the receiver to a lambda or a method reference: this.<field>, a bare field, a local or an assignment", async () => {
  assert.deepEqual((await read([
    "public class A {",
    "  Supplier<Integer> supply = () -> 1;",
    "  Runnable task = this::work;",
    "  Runnable later;",
    "  Runnable throughThis;",
    "  void work() {",
    "    Runnable local = A::helper;",
    "    later = () -> {};",
    "    this.throughThis = this::work;",
    "    this.supply.get();",
    "    task.run();",
    "    local.run();",
    "    later.run();",
    "    throughThis.run();",
    "  }",
    "}",
  ])).functionValueCalls, [
    { line: 10, receiver: "supply", member: "get" },
    { line: 11, receiver: "task", member: "run" },
    { line: 12, receiver: "local", member: "run" },
    { line: 13, receiver: "later", member: "run" },
    { line: 14, receiver: "throughThis", member: "run" },
  ]);
});

test("a value is a function value through parentheses and casts at any depth, and a conditional is one when either branch is", async () => {
  assert.deepEqual((await read([
    "public class W {",
    "  Supplier<Integer> field = ((Supplier<Integer>) (() -> 1));",
    "  Runnable later;",
    "  void go(boolean flag, Runnable other, Runnable plain) {",
    "    Runnable paren = (this::go2);",
    "    Runnable chosen = flag ? other : (flag ? () -> {} : other);",
    "    Runnable neither = flag ? other : plain;",
    "    later = (Runnable) (flag ? this::go2 : other);",
    "    field.get();",
    "    paren.run();",
    "    chosen.run();",
    "    neither.run();",
    "    later.run();",
    "  }",
    "  void go2() {}",
    "}",
  ])).functionValueCalls, [
    { line: 9, receiver: "field", member: "get" },
    { line: 10, receiver: "paren", member: "run" },
    { line: 11, receiver: "chosen", member: "run" },
    { line: 13, receiver: "later", member: "run" },
  ]);
});

test("a receiver bound to a non-function value, or shadowed by a parameter or a local, is no function-value call", async () => {
  assert.deepEqual((await read([
    "public class B {",
    "  Supplier<Integer> supply = () -> 1;",
    "  List<Integer> items = new ArrayList<>();",
    "  void take(Supplier<Integer> supply) { supply.get(); }",
    "  void list() { items.add(1); }",
    "  void shadow() { Supplier<Integer> supply = other(); supply.get(); }",
    "}",
  ])).functionValueCalls, []);
});

/** The 1-based place of the `occurrence`-th `needle` in `lines`. */
function placeOf(lines: readonly string[], needle: string, occurrence = 1): { line: number; column: number } {
  let seen = 0;
  for (const [index, text] of lines.entries()) {
    for (let column = text.indexOf(needle); column >= 0; column = text.indexOf(needle, column + 1)) if (++seen === occurrence) return { line: index + 1, column: column + 1 };
  }
  throw new Error(`${needle} is not written`);
}

test("a member call on a parameter, a local, a typed lambda parameter or a private field of the enclosing class is held by the type its one declaration states", async () => {
  const lines = [
    "package app;",
    "import java.util.List;",
    "import java.util.Map;",
    "import org.springframework.web.client.RestTemplate;",
    "class Orders {",
    "  private final RestTemplate rest;",
    "  private Map.Entry<String, String> entry;",
    "  Orders(RestTemplate rest) { this.rest = rest; }",
    "  void run(List<String> items) {",
    "    items.add(\"a\");",
    "    this.rest.getForObject(\"/x\", String.class);",
    "    entry.getKey();",
    "    String label = \"x\";",
    "    label.trim();",
    "    for (String each : items) each.strip();",
    "    items.forEach((String item) -> item.length());",
    "  }",
    "}",
  ];
  const annotated = (call: string, receiver: string, member: string, type: string, declared: string, occurrence = 1) => {
    const at = placeOf(lines, call);
    const head = placeOf(lines, declared, occurrence);
    return { ...at, receiver, member, holds: { kind: "annotated", type, ...head } };
  };
  assert.deepEqual((await read(lines)).receiverBindings, [
    annotated("items.add", "items", "add", "List", "List<String> items"),
    annotated("this.rest.getForObject", "rest", "getForObject", "RestTemplate", "RestTemplate rest;"),
    annotated("entry.getKey", "entry", "getKey", "Map", "Map.Entry"),
    annotated("label.trim", "label", "trim", "String", "String label"),
    annotated("each.strip", "each", "strip", "String", "String each"),
    annotated("items.forEach", "items", "forEach", "List", "List<String> items"),
    annotated("item.length", "item", "length", "String", "String item"),
  ]);
});

test("a receiver whose stated type a type variable of its class or of its method binds is held by a scoped annotation, which no class of the name types", async () => {
  const lines = ["package app;", "class Gen<Repo extends Other> {", "  void put(Repo r) { r.save(); }", "  <T extends Other> void each(T t) { t.save(); }", "}"];
  const scoped = (call: string, receiver: string, type: string, declared: string) => ({ ...placeOf(lines, call), receiver, member: "save", holds: { kind: "annotated", type, ...placeOf(lines, declared), scoped: true } });

  assert.deepEqual((await read(lines)).receiverBindings, [scoped("r.save", "r", "Repo", "Repo r"), scoped("t.save", "t", "T", "T t")]);
});

test("a bare record component is the private field its record declares, in an instance method and in the compact constructor", async () => {
  const lines = ["package app;", "record Order(Delivery delivery, int count) {", "  Order { delivery.check(); }", "  Money total() { return delivery.fee(); }", "}"];
  const held = (call: string) => ({ ...placeOf(lines, call), receiver: "delivery", holds: { kind: "annotated", type: "Delivery", ...placeOf(lines, "Delivery delivery") } });

  assert.deepEqual((await read(lines)).receiverBindings.map(({ member, ...binding }) => binding), [held("delivery.check"), held("delivery.fee")]);
});

test("this.<component> in a record is the private field its record declares", async () => {
  const lines = ["package app;", "record Order(Delivery delivery) {", "  Money total() { return this.delivery.fee(); }", "}"];

  assert.deepEqual((await read(lines)).receiverBindings, [{ ...placeOf(lines, "this.delivery.fee"), receiver: "delivery", member: "fee", holds: { kind: "annotated", type: "Delivery", ...placeOf(lines, "Delivery delivery") } }]);
});

test("a local of a record component's name types the bare call, and a parameter of the name in another method keeps it from the component", async () => {
  const local = ["package app;", "record Order(Delivery delivery) {", "  Money total() { Other delivery = null; return delivery.fee(); }", "}"];
  assert.deepEqual((await read(local)).receiverBindings.map(({ receiver, holds }) => [receiver, holds.kind === "annotated" ? holds.type : holds.kind]), [["delivery", "Other"]]);
  assert.deepEqual((await read(["package app;", "record Order(Delivery delivery) { Money total() { return delivery.fee(); } Order with(Delivery delivery) { return null; } }"])).receiverBindings, []);
});

test("a record component is no receiver in a static context of its record, nor when the file names it through another receiver", async () => {
  for (const body of [
    "record Order(Delivery delivery) { static Money total() { return delivery.fee(); } }",
    "record Order(Delivery delivery) { static { delivery.fee(); } }",
    "record Order(Delivery delivery) { Money total(Order other) { other.delivery.check(); return delivery.fee(); } }",
  ]) assert.deepEqual((await read(["package app;", body])).receiverBindings, [], body);
});

test("a call on a var, varargs, untyped lambda or multi-catch variable, a pattern variable whose scope is not settled, or on a field that is not private, is declared twice, is named through another receiver or reflection, or is shadowed, is held by no annotation", async () => {
  const header = ["package app;", "import java.util.Map;", "import org.springframework.web.client.RestTemplate;"];
  for (const body of [
    ["class A { void run(String... names) { var built = new StringBuilder(); built.append(\"a\"); names.clone(); } }"],
    ["class A { void run() { java.util.List.of(\"a\").forEach(name -> name.trim()); } }"],
    ["class A { RestTemplate shared; void run() { shared.getForObject(\"/y\", String.class); } }"],
    ["class A { private Map<String, String> other; void run() { this.other.get(\"k\"); } static void copy(A from) { from.other.clear(); } }"],
    ["class A { private Map<String, String> patterned; void run(Object value) { if (!(value instanceof Map patterned)) { for (;;) { } } patterned.size(); } }"],
    ["class A { private Map<String, String> failed; void run() { try { run(); } catch (IllegalStateException | IllegalArgumentException failed) { failed.getMessage(); } } }"],
    ["class A { private Map<String, String> cache; void run() throws Exception { cache.get(\"k\"); getClass().getDeclaredField(\"x\"); } }"],
    ["class A { private Map<String, String> cache, cache; void run() { cache.get(\"k\"); } }"],
    ["class A { int[] counts; private int size; void run() { counts.clone(); } }"],
  ]) assert.deepEqual((await read([...header, ...body])).receiverBindings, [], body[0]);
});

test("a variable of a field's name declared anywhere in the type body but as a field, in another method, a constructor's lambda or an initializer, keeps a bare call from the field; a nested type's field does not", async () => {
  const header = ["package app;", "import java.util.Map;"];
  for (const body of [
    "class A { private Map<String, String> cache; void run() { cache.get(\"k\"); } void other() { String cache = \"\"; } }",
    "class A { private Map<String, String> cache; { Object cache = null; } void run() { cache.get(\"k\"); } }",
    "class A { private Map<String, String> cache; A() { Runnable r = () -> { int cache = 1; }; } void run() { cache.get(\"k\"); } }",
  ]) assert.deepEqual((await read([...header, body])).receiverBindings, [], body);
  const lines = [...header, "class A { private Map<String, String> cache; static class B { private String cache; } void run() { cache.get(\"k\"); } }"];
  assert.deepEqual((await read(lines)).receiverBindings.map(({ receiver, holds }) => [receiver, holds.kind === "annotated" ? holds.type : holds.kind]), [["cache", "Map"]]);
});

test("an anonymous initializer executes while its methods, lambdas and references remain function values", async () => {
  const values = (await read([
    "class A {",
    "  void run() { Runnable r = () -> go(); list.forEach(this::send);",
    "    Object t = new HashMap<>() {",
    "      { put(\"a\", service.get()); }",
    "      public void later() { deferred(); }",
    "    };",
    "  }",
    "}",
  ])).functionValues;
  assert.deepEqual(values.map(({ start, end }) => [start.line, start.column, end.line, end.column]), [[2, 28, 2, 38], [2, 53, 2, 63], [5, 6, 5, 41]]);
});

test("given derived facts, a Java source is parsed once by its content across readers, and answers what it answers without facts", async () => {
  const kept = new Map<string, string>();
  const facts: DerivedFacts = {
    ofFile(slot, file, derive) {
      const key = JSON.stringify([slot, file.path, file.content]);
      if (!kept.has(key)) kept.set(key, JSON.stringify(derive()));
      return JSON.parse(kept.get(key)!);
    },
    ofInputs: (_slot, _inputs, derive) => derive(),
    ofReads: (_slot, _subject, _answerNow, derive) => derive(() => undefined),
    fingerprint: (inputs) => JSON.stringify(inputs),
    drain: () => ({ hits: 0, misses: 0, diskHits: 0, admitted: 0, admittedBytes: 0, evicted: 0, skipped: 0, factBytes: 0, retainedBytes: 0 }),
  };
  let parsed = 0;
  const counting = async () => {
    const parser = await createJavaParser();
    return { ...parser, parse: (file: Parameters<typeof parser.parse>[0]) => (parsed += 1, parser.parse(file)) };
  };
  const file = { path: "src/A.java", content: ["class A {", "  void run() { B b = new B(); b.go(); Runnable r = () -> run(); }", "}"].join("\n") };
  const alone = await createJavaMemberNames(createJavaParser).memberNames(file);

  const first = await createJavaMemberNames(counting).memberNames(file, facts);
  const again = await createJavaMemberNames(counting).memberNames({ ...file }, facts);

  assert.ok(alone.receiverBindings.length > 0 && (alone.calls?.length ?? 0) > 0);
  assert.equal(parsed, 1);
  assert.deepEqual(first, alone);
  assert.deepEqual(again, alone);
});
