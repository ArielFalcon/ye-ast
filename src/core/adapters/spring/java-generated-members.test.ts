import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import type { ReceiverMethod } from "../../ports/import-origins.port.ts";
import { createJavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { createJavaNameBindings } from "./java-name-bindings.adapter.ts";

const DIRECTORY = new URL("./fixtures/lombok/", import.meta.url);
const GENERATED: ReceiverMethod = { kind: "generated" };
const UNPROVEN: ReceiverMethod = { kind: "unproven" };

function sources(replace: (name: string, content: string) => string = (_, content) => content) {
  return readdirSync(DIRECTORY).map((name) => ({ path: `src/main/java/app/${name}`, content: replace(name, readFileSync(new URL(name, DIRECTORY), "utf8")) }));
}

/** What the call that the statement starting with `statement` makes of `member` is resolved to. */
async function callOf(statement: string, member: string, files = sources(), paths?: readonly string[]): Promise<ReceiverMethod | undefined> {
  const use = files.find(({ path }) => path.endsWith("/Use.java"))!;
  const lines = use.content.split("\n");
  const index = lines.findIndex((line) => line.trim().startsWith(statement));
  assert.notEqual(index, -1, statement);
  const column = lines[index]!.indexOf(statement) + 1;
  const [found] = await createJavaNameBindings(createJavaParser, files, paths).receiverMethods([{ file: use.path, line: index + 1, column, member }]);
  return found;
}

test("a Lombok class annotation generates the accessors of its non-static fields: getters for @Data, setters only for non-final fields, is/set for a primitive boolean", async () => {
  assert.deepEqual(await callOf("person.getName", "getName"), GENERATED);
  assert.deepEqual(await callOf("person.setName", "setName"), GENERATED);
  assert.deepEqual(await callOf("person.isActive", "isActive"), GENERATED);
  assert.deepEqual(await callOf("person.isAdmin", "isAdmin"), GENERATED);
  assert.deepEqual(await callOf("person.setAdmin", "setAdmin"), GENERATED);
  assert.deepEqual(await callOf("person.getBoxed", "getBoxed"), GENERATED);
  assert.deepEqual(await callOf("person.getId", "getId"), GENERATED);
  assert.deepEqual(await callOf("person.setId", "setId"), UNPROVEN);
  assert.deepEqual(await callOf("person.getCount", "getCount"), UNPROVEN);
  assert.deepEqual(await callOf("person.getMissing", "getMissing"), UNPROVEN);
});

test("@Value generates getters and no setters", async () => {
  assert.deepEqual(await callOf("value.getId", "getId"), GENERATED);
  assert.deepEqual(await callOf("value.setId", "setId"), UNPROVEN);
});

test("a method the class declares wins over the generated one, and its neighbours stay generated", async () => {
  assert.deepEqual(await callOf("declared.getLabel", "getLabel"), { kind: "method", file: "src/main/java/app/Declared.java", start: 7, nameLine: 7 });
  assert.deepEqual(await callOf("declared.getOther", "getOther"), GENERATED);
});

test("a field annotation covers only its field, and only the accessor it asks for", async () => {
  assert.deepEqual(await callOf("only.getShown", "getShown"), GENERATED);
  assert.deepEqual(await callOf("only.setWritten", "setWritten"), GENERATED);
  assert.deepEqual(await callOf("only.getHidden", "getHidden"), UNPROVEN);
  assert.deepEqual(await callOf("only.setShown", "setShown"), UNPROVEN);
});

test("an annotation that is not Lombok's, or that changes the access, settles nothing", async () => {
  assert.deepEqual(await callOf("not.getName", "getName"), UNPROVEN);
  assert.deepEqual(await callOf("restricted.getName", "getName"), UNPROVEN);
});

test("a lombok.config in the snapshot leaves every generated member unsettled", async () => {
  const files = sources();
  assert.deepEqual(await callOf("person.getName", "getName", files, [...files.map(({ path }) => path), "lombok.config"]), UNPROVEN);
  assert.deepEqual(await callOf("person.getName", "getName", files, [...files.map(({ path }) => path), "src/main/lombok.config.md"]), GENERATED);
});

test("@Builder generates builder(), a setter per settable field and build(), whose result is the built type", async () => {
  assert.deepEqual(await callOf("Order.builder().id", "builder"), GENERATED);
  assert.deepEqual(await callOf("Order.builder().id", "id"), GENERATED);
  assert.deepEqual(await callOf("Order.builder().id(\"a\").owner", "owner"), GENERATED);
  assert.deepEqual(await callOf("Order.builder().id(\"a\").owner(null).build()", "build"), GENERATED);
  assert.deepEqual(await callOf("Order.builder().id(\"a\").owner(null).build().getOwner", "getOwner"), GENERATED);
  assert.deepEqual(await callOf("Order.builder().version", "version"), UNPROVEN);
  assert.deepEqual(await callOf("Order.builder().missing", "missing"), UNPROVEN);
  assert.deepEqual(await callOf("Plain.builder().name", "name"), UNPROVEN);
});

test("a record generates the accessor of each component it does not declare, typed as the component", async () => {
  assert.deepEqual(await callOf("pair.owner().getName", "getName"), GENERATED);
  assert.deepEqual(await callOf("pair.owner", "owner"), GENERATED);
  assert.deepEqual(await callOf("pair.left", "left"), { kind: "method", file: "src/main/java/app/Pair.java", start: 3, nameLine: 3 });
  assert.deepEqual(await callOf("pair.right", "right"), UNPROVEN);
});

test("an access level on @Getter or @Setter keeps the generated names, a field-level NONE removes only its field, and other annotations of the class unsettle nothing", async () => {
  assert.deepEqual(await callOf("levels.getName", "getName"), GENERATED);
  assert.deepEqual(await callOf("levels.setName", "setName"), GENERATED);
  assert.deepEqual(await callOf("levels.setHidden", "setHidden"), GENERATED);
  assert.deepEqual(await callOf("levels.getSecret", "getSecret"), UNPROVEN);
  assert.deepEqual(await callOf("levels.setFrozen", "setFrozen"), UNPROVEN);
});

test("an annotation whose arguments or siblings may change the names stays unsettled", async () => {
  assert.deepEqual(await callOf("conflicting.getName", "getName"), UNPROVEN);
  assert.deepEqual(await callOf("unmodelled.getCached", "getCached"), UNPROVEN);
  assert.deepEqual(await callOf("unmodelled.setMarked", "setMarked"), UNPROVEN);
  assert.deepEqual(await callOf("unmodelled.getPlain", "getPlain"), UNPROVEN);
  assert.deepEqual(await callOf("fluent.getName", "getName"), UNPROVEN);
});

test("a member Lombok generates on a superclass of the project settles a call on a subclass receiver, unless the hierarchy hides it", async () => {
  assert.deepEqual(await callOf("child.getBaseName", "getBaseName"), GENERATED);
  assert.deepEqual(await callOf("child.setBaseName", "setBaseName"), GENERATED);
  assert.deepEqual(await callOf("child.getOwn", "getOwn"), UNPROVEN);
  assert.deepEqual(await callOf("redeclaring.getShadowed", "getShadowed"), { kind: "method", file: "src/main/java/app/Redeclaring.java", start: 3, nameLine: 3 });
  assert.deepEqual(await callOf("redeclaring.getBaseName", "getBaseName"), GENERATED);
  assert.deepEqual(await callOf("leaf.getBaseName", "getBaseName"), UNPROVEN);
  assert.deepEqual(await callOf("under.getName", "getName"), GENERATED);
});

test("@SuperBuilder generates the builder of the class and of every superclass that also carries it, and none when a superclass does not", async () => {
  assert.deepEqual(await callOf("SuperLeaf.builder().rootField", "builder"), GENERATED);
  assert.deepEqual(await callOf("SuperLeaf.builder().rootField", "rootField"), GENERATED);
  assert.deepEqual(await callOf("SuperLeaf.builder().rootField(\"r\").leafField", "leafField"), GENERATED);
  assert.deepEqual(await callOf("SuperLeaf.builder().rootField(\"r\").leafField(\"l\").build()", "build"), GENERATED);
  assert.deepEqual(await callOf("SuperLeaf.builder().rootField(\"r\").leafField(\"l\").build().getRootField", "getRootField"), GENERATED);
  assert.deepEqual(await callOf("SuperLeaf.builder().missing", "missing"), UNPROVEN);
  assert.deepEqual(await callOf("SuperUnmarked.builder().ownField", "ownField"), UNPROVEN);
  assert.deepEqual(await callOf("SuperOrphan.builder().ownField", "ownField"), UNPROVEN);
});

test("@Builder.Default makes a final field with an initializer settable by the builder, a static or an undefaulted final field is not", async () => {
  assert.deepEqual(await callOf("Defaults.builder().label", "label"), GENERATED);
  assert.deepEqual(await callOf("Defaults.builder().kind", "kind"), UNPROVEN);
  assert.deepEqual(await callOf("Defaults.builder().version", "version"), UNPROVEN);
  assert.deepEqual(await callOf("SuperLeaf.builder().defaulted", "defaulted"), GENERATED);
  assert.deepEqual(await callOf("SuperLeaf.builder().locked", "locked"), GENERATED);
  assert.deepEqual(await callOf("SuperLeaf.builder().version", "version"), UNPROVEN);
  assert.deepEqual(await callOf("SuperLeaf.builder().kind", "kind"), UNPROVEN);
});

test("a @Singular field leaves the builder unsettled", async () => {
  assert.deepEqual(await callOf("Singles.builder().items", "builder"), UNPROVEN);
});

test("a member Lombok generates for a field of a class of the sources is settled when the hierarchy is open only through superclasses that resolve to a known outside type, and one it does not generate is the outside superclass's", async () => {
  assert.deepEqual(await callOf("libbed.getTitle", "getTitle"), GENERATED);
  assert.deepEqual(await callOf("libbed.setTitle", "setTitle"), GENERATED);
  assert.deepEqual(await callOf("libbedChild.getTitle", "getTitle"), GENERATED);
  assert.deepEqual(await callOf("Libbuilt.builder().title", "builder"), GENERATED);
  assert.deepEqual(await callOf("libbed.getParentOnly", "getParentOnly"), { kind: "outside", type: "external.lib.Thing", module: "external.lib" });
});

test("an outside supertype that does not resolve to a known type, or an outside interface, keeps the members unsettled", async () => {
  assert.deepEqual(await callOf("unresolved.getTitle", "getTitle"), UNPROVEN);
  assert.deepEqual(await callOf("wild.getTitle", "getTitle"), UNPROVEN);
  assert.deepEqual(await callOf("implementing.getTitle", "getTitle"), UNPROVEN);
});

test("an on-demand import of the Lombok package reads its annotations and AccessLevel, but not one a visible type or another Lombok package names", async () => {
  assert.deepEqual(await callOf("wildcarded.getName", "getName"), GENERATED);
  assert.deepEqual(await callOf("wildcarded.setName", "setName"), GENERATED);
  assert.deepEqual(await callOf("wildcarded.getSecret", "getSecret"), UNPROVEN);
  const files = (imports: string, extra: readonly { path: string; content: string }[] = []) => [
    { path: "src/main/java/app/Use.java", content: "package app;\nclass Use {\n  void run(Holder holder) {\n    holder.getName();\n  }\n}\n" },
    { path: "src/main/java/app/Holder.java", content: `package app;\n${imports}\n@Getter\npublic class Holder {\n  private String name;\n}\n` },
    ...extra,
  ];
  assert.deepEqual(await callOf("holder.getName", "getName", files("import lombok.*;")), GENERATED);
  assert.deepEqual(await callOf("holder.getName", "getName", files("import lombok.*;", [{ path: "src/main/java/app/Getter.java", content: "package app;\n@interface Getter {}\n" }])), UNPROVEN);
  assert.deepEqual(await callOf("holder.getName", "getName", files("import lombok.experimental.*;")), UNPROVEN);
  assert.deepEqual(await callOf("holder.getName", "getName", files("import vendor.*;")), UNPROVEN);
});
