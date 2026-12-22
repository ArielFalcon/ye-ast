import { test } from "node:test";
import assert from "node:assert/strict";
import { createJavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { withJavaSources } from "./java-project.ts";
import { createJavaProject } from "./java-symbols.ts";
import { createExpressionTyping } from "./java-expression-types.ts";
import { readHierarchy, ancestorsOf } from "./java-dispatch-targets.ts";
import { selectOverload } from "./java-overloads.ts";
import { createResolver } from "./java-receiver-methods.ts";

test("overloads use the first applicable phase and retain undecided candidates", async () => {
  const parser = await createJavaParser();
  withJavaSources(parser, (parse) => {
    const { files } = parse([{ path: "Sink.java", content: `class Sink {
 void put(Object x) {}
 void put(String x) {}
 void put(long x) {}
 void put(Integer x) {}
 void log(String x, Object... rest) {}
 void log(String x) {}
 String name;
 void run(int count, Object any, java.util.List<String> names) {
  put(name);
  put(count);
  put(any);
  log("a");
  log("a", count);
  put(unknown());
  put(names.get(0));
 }
}` }]);
    const file = files[0]!;
    const project = createJavaProject(files);
    const hierarchy = readHierarchy(files, project);
    const typing = createExpressionTyping({ project, above: (type) => ancestorsOf(type, hierarchy), ancestors: (type) => ancestorsOf(type, hierarchy) });
    const owner = project.typesOf(file)[0]!;
    const calls = file.root.descendantsOfType("method_invocation").filter((node) => node !== null && node.childForFieldName("name")?.text !== "unknown" && node.childForFieldName("name")?.text !== "get");
    const actual = calls.map((call) => {
      const result = selectOverload(owner.methods.filter((method) => method.name === call.childForFieldName("name")?.text), call, file, typing);
      return result.kind === "none" ? [result.kind] : [result.kind, result.methods.map((method) => method.node.startPosition.row + 1), ...(result.kind === "selected" ? [result.phase] : [])];
    });
    assert.deepEqual(actual, [["selected", [3], 1], ["selected", [4], 1], ["selected", [2], 1], ["selected", [7], 1], ["selected", [6], 3], ["candidates", [2, 3, 4, 5]], ["candidates", [2, 3, 4, 5]]]);
  });
});

test("specificity requires a proven subtype and unknown applicability blocks later phases", async () => {
  const parser = await createJavaParser();
  withJavaSources(parser, (parse) => {
    const { files } = parse([{ path: "Types.java", content: `class Base {}
class Child extends Base {}
class Other {}
class Sink {
 void pick(Base x) {}
 void pick(Child x) {}
 void clash(Child x) {}
 void clash(Other x) {}
 void box(Integer x) {}
 void box(long x, long y) {}
 void unsure(String x) {}
 void unsure(Integer x) {}
 void variable(Object... x) {}
 void variable(String... x) {}
 <T> void maybe(T x) {}
 void maybe(String x) {}
 <T extends Child> void array(T[] x) {}
 void array(Object[] x) {}
 void run(Child child, int count) {
  pick(null);
  clash(null);
  box(count);
  box(count, count);
  box(true, true);
  unsure(unknown());
  variable();
  variable("x", "y");
  maybe(null);
  array(null);
 }
}` }]);
    const file = files[0]!;
    const project = createJavaProject(files);
    const hierarchy = readHierarchy(files, project);
    const typing = createExpressionTyping({ project, above: (type) => ancestorsOf(type, hierarchy), ancestors: (type) => ancestorsOf(type, hierarchy) });
    const owner = project.typesOf(file).find((type) => type.name === "Sink")!;
    const calls = file.root.descendantsOfType("method_invocation").filter((node) => node !== null && node.childForFieldName("name")?.text !== "unknown");
    const results = calls.map((call) => {
      const selection = selectOverload(owner.methods.filter((method) => method.name === call.childForFieldName("name")?.text), call, file, typing);
      return selection.kind === "none" ? [selection.kind] : [selection.kind, selection.methods.map((method) => method.node.startPosition.row + 1), ...(selection.kind === "selected" ? [selection.phase] : [])];
    });
    assert.deepEqual(results, [["selected", [6], 1], ["candidates", [7, 8]], ["selected", [9], 2], ["selected", [10], 1], ["none"], ["candidates", [11, 12]], ["selected", [14], 3], ["selected", [14], 3], ["candidates", [15, 16]], ["candidates", [17, 18]]]);
  });
});

/** What `selectOverload` answers for each call of `Use.java`, as the lines of the methods it keeps. */
async function selections(sources: readonly { path: string; content: string }[], calls: string): Promise<unknown[]> {
  const parser = await createJavaParser();
  return withJavaSources(parser, (parse) => {
    const { files } = parse(sources);
    const project = createJavaProject(files);
    const hierarchy = readHierarchy(files, project);
    const typing = createExpressionTyping({ project, above: (type) => ancestorsOf(type, hierarchy), ancestors: (type) => ancestorsOf(type, hierarchy) });
    return files.flatMap((file) => file.root.descendantsOfType(calls).filter((node) => node !== null && node.childForFieldName("name")?.text !== "unread").map((call) => {
      const name = call.childForFieldName("name")?.text;
      const candidates = project.types.flatMap((type) => (name === undefined ? type.constructors.filter(({ parameterTypes }) => parameterTypes.length === 1 && type.file === file) : type.methods.filter((method) => method.name === name)));
      const result = selectOverload(candidates, call, file, typing);
      return result.kind === "none" ? [result.kind] : [result.kind, result.methods.map((method) => method.node.startPosition.row + 1), ...(result.kind === "selected" ? [result.phase] : [])];
    }));
  });
}

test("overloads that differ in a java.lang type are told apart where both files import packages on demand", async () => {
  const shelf = { path: "Shelf.java", content: `package app;
import vendor.*;
interface Shelf {
 Book find(String code, Store store);
 Book find(Long id, Store store);
}` };
  const use = { path: "Use.java", content: `package app;
import vendor.*;
class Use {
 void run(Shelf shelf, Long id, String code, Store store) {
  shelf.find(id, store);
  shelf.find(code, store);
 }
}` };
  const store = { path: "Store.java", content: "package app;\nclass Store {}" };
  assert.deepEqual(await selections([shelf, use, store], "method_invocation"), [["selected", [5], 1], ["selected", [4], 1]]);
});

test("the only signature a call may name is selected without a proof of its arguments, while a proof against it still excludes it", async () => {
  const use = { path: "Use.java", content: `class Use<T> {
 void one(int x) {}
 void open(T x) {}
 void two(Long x) {}
 void two(String x) {}
 void run() {
  one(unread());
  open(unread());
  one("x");
  two(unread());
 }
}` };
  assert.deepEqual(await selections([use], "method_invocation"), [["selected", [2], undefined], ["selected", [3], undefined], ["none"], ["candidates", [4, 5]]]);
});

test("an unproven constructor call selects the only written constructor only where neither a record nor a constructor-generating annotation may add one", async () => {
  const constructed = (header: string) => ({ path: "Use.java", content: `${header} {
 Use(String x) {}
 Use(String x, int y) { this(unread()); }
}` });
  assert.deepEqual(await selections([constructed("class Use")], "explicit_constructor_invocation"), [["selected", [2], undefined]]);
  assert.deepEqual(await selections([constructed("@Entity class Use")], "explicit_constructor_invocation"), [["selected", [2], undefined]]);
  assert.deepEqual(await selections([constructed("@AllArgsConstructor class Use")], "explicit_constructor_invocation"), [["candidates", [2]]]);
  assert.deepEqual(await selections([constructed("record Use(int size)")], "explicit_constructor_invocation"), [["candidates", [2]]]);
});

const ANIMALS = [
  { path: "Animal.java", content: "class Animal {}" },
  { path: "Dog.java", content: "class Dog extends Animal {}" },
  { path: "Box.java", content: "class Box<T extends Animal> { T item; T[] many; T[] all() { return many; } T one() { return item; } }" },
  { path: "DogBox.java", content: "class DogBox extends Box<Dog> {}" },
];

/** What each call of `sink`, `sinks` and `sunk` in `Use.java` selects, by the names of the parameter types it keeps. */
async function sunk(statements: readonly string[], more: readonly { path: string; content: string }[] = []): Promise<unknown[]> {
  const use = { path: "Use.java", content: `class Use {
 void sink(Animal x) {}
 void sink(Dog x) {}
 void sinks(Animal[] x) {}
 void sinks(Dog[] x) {}
 void sinks(String x) {}
 <T extends Animal> T[] fill(T x) { return null; }
${statements.join("\n")}
}` };
  const parser = await createJavaParser();
  return withJavaSources(parser, (parse) => {
    const { files } = parse([use, ...ANIMALS, ...more]);
    const project = createJavaProject(files);
    const resolver = createResolver(project);
    const owner = project.types.find((type) => type.name === "Use")!;
    return files[0]!.root.descendantsOfType("method_invocation").filter((call) => /^s[iu]nks?$/.test(call?.childForFieldName("name")?.text ?? "")).map((call) => {
      const result = selectOverload(owner.methods.filter((method) => method.name === call!.childForFieldName("name")!.text), call!, files[0]!, resolver.typing);
      return result.kind === "none" ? result.kind : [result.kind, ...result.methods.map((method) => method.parameterTypes[0])];
    });
  });
}

test("an argument whose type the receiver or its hierarchy states selects by that type, through a field, an array, a call and a var", async () => {
  assert.deepEqual(await sunk(["void run(DogBox dogs, Box<Dog> box) {", "sink(dogs.item);", "sink(dogs.one());", "sinks(box.many);", "sinks(box.all());", "sink(dogs.all()[0]);", "var kept = dogs.item; sink(kept);", "}"]),
    [["selected", "Dog"], ["selected", "Dog"], ["selected", "Dog[]"], ["selected", "Dog[]"], ["selected", "Dog"], ["selected", "Dog"]]);
});

test("an argument known only through a type variable's bound proves neither identity with the bound nor that a type below it does not apply", async () => {
  const open = [
    { path: "OpenBox.java", content: "class OpenBox<T extends Animal> extends Box<T> { Animal[] pick(String x) { return null; } T[] pick(Integer x) { return null; } }" },
    { path: "Cell.java", content: "class Cell<V extends Comparable> { V[] values; }" },
  ];
  const both = ["candidates", "Animal", "Dog"];
  const arrays = ["candidates", "Animal[]", "Dog[]"];
  assert.deepEqual(await sunk(["void sunk(int x) {}", "void sunk(Object... x) {}", "void run(OpenBox<?> open, Box<? extends Dog> narrowed, Cell<?> cell, Dog dog, boolean flag, Animal any) {", "sink(open.item);", "sinks(narrowed.many);", "sinks(fill(dog));", "sink(fill(dog)[0]);", "var kept = open.item; sink(kept);", "sinks(open.pick(unread()));", "sunk(cell.values[0]);", "sink(flag ? open.item : dog);", "sink(flag ? any : open.item);", "sink(flag ? open.item : any);", "}"], open),
    [both, arrays, arrays, both, both, arrays, ["candidates", "int", "Object[]"], both, ["selected", "Animal"], ["selected", "Animal"]]);
});

test("a type variable in scope where the argument is written is decided by its bound", async () => {
  assert.deepEqual(await sunk(["<T extends Animal> void run(T one, T[] many, Object any) {", "sink(one);", "sinks(many);", "sink((T) any);", "for (T each : many) sink(each);", "}"]),
    [["selected", "Animal"], ["selected", "Animal[]"], ["selected", "Animal"], ["selected", "Animal"]]);
});
