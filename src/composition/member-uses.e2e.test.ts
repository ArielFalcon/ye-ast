import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { composeQueries } from "./compose.ts";

/**
 * A field, a property or an enum constant asked in `callers` answers who reads it and who writes it, as its language
 * binds each place (ADR-0176); a place on a receiver the sources do not type is a cut, never a caller.
 */
const java = (name: string, lines: readonly string[]): [string, string] => [`src/main/java/p/${name}.java`, `${["package p;", ...lines].join("\n")}\n`];

const FILES: Record<string, string> = Object.fromEntries([
  java("Pet", [
    "import lombok.*;",
    "public class Pet {",
    "  @Getter @Setter private String name;",
    "  protected int age;",
    "  int id;",
    "  Pet(String name) { this.name = name; }",
    "  void older() { age++; }",
    "  int both() { return age + this.age; }",
    "  static class Tag { String name; String read(Pet pet) { return name + pet.name; } }",
    "  class Bowl { int age; int owner() { return Pet.this.age; } }",
    "}",
  ]),
  java("Puppy", [
    "class Puppy extends Pet {",
    "  Puppy() { super(\"p\"); age = 1; }",
    "  int local(int age) { return age; }",
    "  int above() { return super.age; }",
    "}",
  ]),
  java("Client", [
    "import lib.Lib;",
    "import lib.Thing;",
    "class Client {",
    "  String label(Pet pet) { return pet.getName(); }",
    "  void rename(Pet pet) { pet.setName(\"x\"); }",
    "  Object ref() { return (java.util.function.Function<Pet, String>) Pet::getName; }",
    "  int outside(Thing thing) { return thing.id + thing.getName().length(); }",
    "  int open() { return Lib.make().id; }",
    "  int typed(Pet pet) { return pet.id; }",
    "  Object other(Visits visits) { return visits.items(); }",
    "  int kinds(Kind kind, Other other) {",
    "    switch (kind) { case A: return 1; default: }",
    "    switch (other) { case A: return 2; default: }",
    "    return kind == Kind.A || other == Other.A ? 3 : 4;",
    "  }",
    "}",
  ]),
  java("Kind", ["enum Kind { A, B }"]),
  java("Order", ["import lombok.Builder;", "@Builder", "public class Order {", "  int total;", "  static int count;", "}"]),
  java("Shop", [
    "class Shop {",
    "  Order sell() { return Order.builder().total(3).build(); }",
    "}",
  ]),
  java("Imports", ["import static p.Kind.B;", "import static p.Order.*;", "class Imports {", "  Kind kind() { count = 2; return B; }", "}"]),
  java("Money", [
    "class Money {",
    "  private long cents;",
    "  long cents() { return cents; }",
    "  Money cents(long cents) { this.cents = cents; return this; }",
    "  static long of(Money money) { return money.cents(); }",
    "  long half() { return cents / 2; }",
    "}",
  ]),
  java("Other", ["enum Other { A }"]),
  java("Coin", [
    "record Coin(long cents, String... tags) {",
    "  int count() { return tags.length; }",
    "}",
  ]),
  java("Purse", [
    "class Purse {",
    "  long of(Object held) { return held instanceof Coin(long value,",
    "    String[] labels) ? value : 0; }",
    "  long token(Object held) { return held instanceof Token(long value, String word) ? value : 0; }",
    "}",
  ]),
  java("Token", ["record Token(long cents, String tags) {}"]),
  java("Titled", ["interface Titled { String getTitle(); }"]),
  java("Book", ["import lombok.Data;", "@Data", "class Book implements Titled {", "  private String title;", "  private String cover;", "}"]),
  java("Label", ["import lombok.Data;", "import lombok.With;", "import lombok.experimental.Accessors;", "@Data", "@Accessors(chain = true)", "class Label {", "  @With private String text;", "  private String size;", "}"]),
  java("Memo", ["import lombok.Data;", "import lombok.experimental.Accessors;", "@Data", "@Accessors(chain = true)", "class Memo {", "  private String text;", "}"]),
  java("Tick", ["import lombok.With;", "class Tick {", "  @With private String mark;", "}"]),
  java("Note", ["class Note {", "  String getText() { return \"\"; }", "}"]),
  java("Desk", [
    "import lib.Lib;",
    "class Desk {",
    "  String title(Book book) { return book.getTitle(); }",
    "  String titled(Titled any) { return any.getTitle(); }",
    "  void text(Label label) { label.withText(\"x\").setSize(\"y\"); }",
    "  String far() { return Lib.make().getText(); }",
    "  String note(Note note, Memo memo) { return note.getText() + memo.getText(); }",
    "  Tick marked(Tick tick) { return tick.withMark(\"x\"); }",
    "}",
  ]),
  java("Op", ["enum Op {", "  ADD { int run() { return 1; } },", "  SUB;", "  int run() { return 0; }", "}"]),
  java("Calc", ["class Calc {", "  int add() { return Op.ADD.run(); }", "}"]),
  java("Visits", [
    "import java.util.List;",
    "record Visits(List<String> items) {",
    "  Visits { items = List.copyOf(items); }",
    "  int count() { return items.size(); }",
    "}",
  ]),
]);

const TS: Record<string, string> = {
  "package.json": "{ \"dependencies\": { \"@angular/core\": \"20.0.0\", \"far\": \"1.0.0\" } }\n",
  "package-lock.json": `${JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { far: "1.0.0" } }, "node_modules/far": { version: "1.0.0" } } })}\n`,
  "tsconfig.json": "{ \"compilerOptions\": { \"strict\": true, \"target\": \"ES2022\", \"module\": \"ES2022\", \"moduleResolution\": \"bundler\" }, \"include\": [\"web\"] }\n",
  "web/model.ts": [
    "export interface Sized { size: number }",
    "export interface Vet { name: string; id: number }",
    "export class Log implements Sized {",
    "  size = 0;",
    "  constructor(public label: string, private readonly secret: string) { this.size = label.length + secret.length; }",
    "}",
    "export enum Mode { On, Off }",
    "export class Site { label = \"\"; adopt(): void { this.tidy(); } tidy(): void {} }",
  ].join("\n") + "\n",
  "web/use.ts": [
    "import { Log, Mode, type Sized, type Vet } from \"./model\";",
    "import { fetchVet } from \"far\";",
    "export function build(name: string): Vet { return { name, id: 1 }; }",
    "export function first({ name }: Vet): string { return name; }",
    "export function rename(vet: Vet): void { vet.name = \"x\"; }",
    "export function loose(): string { return fetchVet().name; }",
    "export function shaped(): void { fetchVet(({ name }) => name); }",
    "export function other(site: { name: string }): string { return site.name + window.name; }",
    "export function measure(sized: Sized): number { return sized.size; }",
    "export function labelled(log: Log): string { return log.label + Mode.On; }",
    "export function hidden(): string { return fetchVet().secret; }",
    "export const draft = { name: \"x\", id: 2 };",
    "export const label = { name: \"x\" };",
    "export function taken(vet: Vet): string { let name; ({ name } = vet); return name; }",
    "export function flat(): Sized { return { size: 3 }; }",
  ].join("\n") + "\n",
  "web/far.ts": [
    "import { load, tag } from \"far\";",
    "import type { Vet } from \"./model\";",
    "export function loaded(): string { return load<Vet>().name; }",
    "export function tagged(): string { return tag().name; }",
  ].join("\n") + "\n",
  "web/cart.ts": [
    "import { Base } from \"far\";",
    "import type { Vet } from \"./model\";",
    "export class Cart {",
    "  #items = 0;",
    "  add(other: Cart): void { this.#items += other.#items; }",
    "  has(value: object): boolean { return #items in value; }",
    "}",
    "export class Far extends Base { own(): unknown { return this.name; } }",
    "export function copied(vet: Vet): object { return { ...vet }; }",
    "export function without(vet: Vet): object { const { name, ...others } = vet; return others; }",
    "export function when(date: Date): unknown { return (date as Date & { [key: string]: unknown }).name ?? date.name; }",
  ].join("\n") + "\n",
  "web/keys.ts": [
    "import type { Vet } from \"./model\";",
    "function prop<T, K extends keyof T>(from: T, key: K): T[K] { return from[key]; }",
    "export function chosen(vet: Vet, key: \"id\" | \"far\"): unknown { return (vet as Vet & { far: string })[key]; }",
    "export function anyOf(vet: Vet, key: string, at: number, all: string[]): unknown { return [(vet as never as Record<string, string>)[key], all[at]]; }",
    "export function keyed(vet: Vet): number { return prop(vet, \"id\") + keyless(); }",
    "export function keyless(): number { return form.get(\"id\"); }",
    "declare const form: { get(name: string): number };",
    "export function shows(page: any): unknown { return page.shown(); }",
  ].join("\n") + "\n",
  "web/card.component.ts": [
    "import { Component, EventEmitter, Input, Output, input, model } from \"@angular/core\";",
    "@Component({ selector: \"app-card\", standalone: true, template: \"<b>{{ heading }}</b>\", host: { \"(click)\": \"pick(rank)\", \"[class.on]\": \"chosen\", \"class\": \"heading\" } })",
    "export class CardComponent {",
    "  @Input() heading = \"\";",
    "  @Input(\"tone\") shade = \"\";",
    "  @Output() closed = new EventEmitter<void>();",
    "  open = model(false);",
    "  size = input.required<number>({ alias: \"wide\" });",
    "  chosen = false;",
    "  rank = 0;",
    "  pick(rank: number): void { this.rank = rank; }",
    "}",
  ].join("\n") + "\n",
  "web/shell.ts": "import { VetComponent } from \"./vet.component\";\nexport const shell = [VetComponent];\n",
  "web/lost.component.ts": "import { Component } from \"@angular/core\";\n@Component({ selector: \"app-lost\", standalone: true, templateUrl: \"./lost.component.html\" })\nexport class LostComponent { kept = 1; }\n",
  "kiosk/tsconfig.json": "{ \"compilerOptions\": { \"strict\": true, \"target\": \"ES2020\", \"moduleResolution\": \"bundler\", \"module\": \"ES2022\" }, \"include\": [\".\"] }\n",
  "kiosk/page.ts": "import { tag } from \"far\";\nexport function shown(): string { return tag().name; }\n",
  "web/vet.component.ts": [
    "import { Component, computed, inject } from \"@angular/core\"; import { Log, Site } from \"./model\"; import { CardComponent } from \"./card.component\";",
    "@Component({ selector: \"app-vet\", standalone: true, imports: [CardComponent], templateUrl: \"./vet.component.html\" })",
    "export class VetComponent {",
    "  title = \"\";",
    "  size = 1;",
    "  shown = computed(() => this.size);",
    "  wide = this.shown.length;",
    "  save(): void {}",
    "  log = inject(Log);",
    "  text = this.log.label;",
    "  site = new Site();",
    "  sitesOf(): Site[] { this.tidyUp(); return [this.site]; }",
    "  tidyUp(): void {}",
    "}",
  ].join("\n") + "\n",
  "web/vet.component.html": "<h1>{{ title }}</h1>\n<input [(ngModel)]=\"title\" />\n<p *ngFor=\"let size of sizes\">{{ size }}</p>\n<b (click)=\"save()\">{{ vet?.label }}</b>\n<i>{{ site?.label }}</i>\n<i>{{ log.label }}{{ (vets | first).label }}</i>\n@for (each of sitesOf(); track each) { <i>{{ each.label }}</i> }\n<app-card [heading]=\"title\" tone=\"red\" [wide]=\"size\" [(open)]=\"size\" rank=\"3\" (closed)=\"save()\" />\n<b (click)=\"vet.adopt()\"></b>\n<i>{{ vet.adopt }}</i>\n",
};

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };

let root: string;
let repo: string;
let queries: ReturnType<typeof composeQueries>;

/** What `npm install` would give the fixture: one package, at the version its lockfile states. */
const INSTALLED = {
  "far/package.json": "{ \"name\": \"far\", \"version\": \"1.0.0\", \"types\": \"index.d.ts\" }\n",
  "far/index.d.ts": "export declare function fetchVet(read?: (vet: { name: string }) => string): any;\nexport declare function load<T>(): T;\nexport declare function tag(): { name: string };\n",
};

before(async () => {
  root = await mkdtemp(join(tmpdir(), "ye-ast-member-uses-"));
  repo = join(root, "repo");
  const scratchRoot = join(root, "scratch");
  await mkdir(scratchRoot);
  for (const [path, text] of Object.entries({ ...FILES, ...TS })) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  for (const [install, version] of [["installed", "1.0.0"], ["stale", "2.0.0"]] as const) {
    await mkdir(join(root, install, "far"), { recursive: true });
    for (const [path, text] of Object.entries(INSTALLED)) await writeFile(join(root, install, path), text.replace("1.0.0", version));
  }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: ENV });
  execFileSync("git", ["add", "."], { cwd: repo, env: ENV });
  execFileSync("git", ["commit", "-qm", "fixture"], { cwd: repo, env: ENV });
  queries = composeQueries({ scratchRoot, indexCache: join(root, "cache") });
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The direct users of a member, each with the lines that read it and, marked `=`, those that write it; and the places of the cuts at it. */
async function usersOf(file: string, target: string | number, install?: "installed" | "stale"): Promise<{ status: string; users: string[]; open: string[] }> {
  const path = file.includes("/") ? file : `src/main/java/p/${file}.java`;
  const result = await queries.impact.callers({ repo, repoId: "fixture", revision: "main", targets: [typeof target === "string" ? { file: path, symbol: target } : { file: path, start: target, end: target }], ...(install === undefined ? {} : { buildOutputs: [{ kind: "node-modules", at: "", path: join(root, install) }] }) });
  assert.ok(result.ok, JSON.stringify(result));
  assert.ok(result.value.status !== "unknown", JSON.stringify(result.value));
  const cuts = result.value.status === "partial" ? result.value.cuts : [];
  return {
    status: result.value.status,
    users: result.value.value.symbols.filter(({ depth, via }) => depth === 1 && via !== undefined && via.basis !== "contains").map(({ symbol: user, file: at, via }) => `${user} ${basename(via!.resource ?? at)}:${via!.lines!.map((line) => (via!.writes?.includes(line) ? `${line}=` : line)).join(",")}`).sort(),
    open: cuts.flatMap(({ kind, at }) => (kind === "build-output" ? [kind] : at.slice(1).map((place) => place.split("/").at(-1)!))),
  };
}

test("the users of a Java field read or write it through the types around them, a receiver of its type, or the accessors generated for it", async () => {
  assert.deepEqual(await usersOf("Pet", "Pet.name"), { status: "complete", users: ["Pet Pet.java:7=", "label Client.java:5", "read Pet.java:10", "ref Client.java:7", "rename Client.java:6="], open: [] });
  assert.deepEqual(await usersOf("Pet", "Pet.age"), { status: "complete", users: ["Puppy Puppy.java:3=", "above Puppy.java:5", "both Pet.java:9", "older Pet.java:8=", "owner Pet.java:11"], open: [] });
  assert.deepEqual((await usersOf("Order", "Order.total")).users, ["sell Shop.java:3="], "a builder's setter writes the field");
});

test("a place on a receiver the sources do not type is a cut at the member, and one on a library's type is nothing", async () => {
  assert.deepEqual(await usersOf("Pet", "Pet.id"), { status: "partial", users: ["typed Client.java:10"], open: ["Client.java:9 id"] });
});

test("an enum constant is used where it is named and where a switch over its type labels it", async () => {
  assert.deepEqual(await usersOf("Kind", "Kind.A"), { status: "complete", users: ["kinds Client.java:13,15"], open: [] });
  assert.deepEqual((await usersOf("Kind", "Kind.B")).users, ["kind Imports.java:5"], "through a static import");
  assert.deepEqual((await usersOf("Order", "Order.count")).users, ["kind Imports.java:5="]);
});

test("a record component is read through its field and its accessor, and a compact constructor writes its parameter", async () => {
  assert.deepEqual(await usersOf("Visits", "Visits.items"), { status: "complete", users: ["count Visits.java:5", "other Client.java:11"], open: [] });
});

test("a record pattern uses every component by its position, and its type; a component of any number of values is one", async () => {
  assert.deepEqual(await usersOf("Coin", "Coin.cents"), { status: "complete", users: ["of Purse.java:3"], open: [] });
  assert.deepEqual(await usersOf("Coin", "Coin.tags"), { status: "complete", users: ["count Coin.java:3", "of Purse.java:4"], open: [] });
  assert.deepEqual((await usersOf("Coin", "Coin")).users, ["Purse Purse.java:3"]);
});

test("a generated accessor that implements a declared method uses its field, called on the class or on the type above", async () => {
  assert.deepEqual(await usersOf("Book", "Book.title"), { status: "complete", users: ["title Desk.java:4", "titled Desk.java:5"], open: [] });
});

test("a field whose generator is not modelled opens every call its members may have, never one bound to another type", async () => {
  assert.deepEqual((await usersOf("Label", "Label.text")).open, ["Desk.java:6 text", "Desk.java:7 text"]);
  assert.deepEqual((await usersOf("Label", "Label.size")).open, ["Desk.java:6 size"]);
  assert.deepEqual((await usersOf("Tick", "Tick.mark")).open, ["Desk.java:9 mark"]);
});

test("an enum constant with a body of its own is used where it is named", async () => {
  assert.deepEqual(await usersOf("Op", "Op.ADD"), { status: "complete", users: ["add Calc.java:3"], open: [] });
});

test("a name a method and a field share asks for the method, and the field's own line for the field", async () => {
  assert.deepEqual((await usersOf("Money", "Money.cents")).users, ["of Money.java:6"]);
  assert.deepEqual((await usersOf("Money", 3)).users, ["cents Money.java:4", "cents Money.java:5=", "half Money.java:7"]);
  assert.deepEqual((await usersOf("Visits", 3)).users, ["other Client.java:11"], "a record's header is the record's line, not a component's");
});

test("a TypeScript property is used by a read, a destructuring, a typed object literal and an assignment, and a place the compiler types as nothing is a cut", async () => {
  assert.deepEqual(await usersOf("web/model.ts", "Vet.name"), { status: "partial", users: ["build use.ts:3=", "copied cart.ts:9", "first use.ts:4", "rename use.ts:5=", "taken use.ts:14", "without cart.ts:10"], open: ["page.ts:2 name", "cart.ts:8 name","far.ts:3 name", "far.ts:4 name", "use.ts:12 name", "use.ts:6 name", "use.ts:7 name"] }, "an object of the interface's shape may be one; an object that lacks a member is not");
  assert.deepEqual((await usersOf("web/model.ts", "Mode.On")).users, ["labelled use.ts:10"]);
});

test("a private name is the one its class declares, on any value and in a check of what holds it", async () => {
  assert.deepEqual(await usersOf("web/cart.ts", "Cart.#items"), { status: "complete", users: ["add cart.ts:5=", "has cart.ts:6"], open: [] });
});

test("a spread and the rest of a pattern use the members they take without writing their names", async () => {
  assert.deepEqual((await usersOf("web/model.ts", "Vet.id")).users.filter((user) => user.includes("cart.ts")), ["copied cart.ts:9", "without cart.ts:10"]);
});

test("a declared node_modules types what the sources alone cannot: a library's value of the member's type uses it, one of the library's own type is nothing", async () => {
  assert.deepEqual(await usersOf("web/model.ts", "Vet.name", "installed"), { status: "partial", users: ["build use.ts:3=", "copied cart.ts:9", "first use.ts:4", "loaded far.ts:3", "rename use.ts:5=", "taken use.ts:14", "without cart.ts:10"], open: ["cart.ts:8 name", "use.ts:12 name", "use.ts:6 name"] });
});

test("a node_modules its lockfile contradicts types nothing: the places stay open, and the cut says why", async () => {
  const [without, stale] = [await usersOf("web/model.ts", "Vet.name"), await usersOf("web/model.ts", "Vet.name", "stale")];
  assert.deepEqual([stale.users, stale.open.toSorted()], [without.users, [...without.open, "build-output"].toSorted()]);
});

test("a template reads a member of the type its component gives the value, and nothing of another type's", async () => {
  assert.deepEqual(await usersOf("web/model.ts", "Site.label"), { status: "partial", users: ["VetComponent vet.component.html:5,7"], open: ["vet.component.html:4 label", "vet.component.html:6 label"] });
});

test("a property is read through the interface its class implements, and the property of the class answers to the interface's", async () => {
  assert.deepEqual((await usersOf("web/model.ts", "Log.size")).users, ["constructor model.ts:5=", "measure use.ts:9"]);
  assert.deepEqual((await usersOf("web/model.ts", "Sized.size")).users, ["flat use.ts:15=", "measure use.ts:9", "size model.ts:4="]);
});

test("a parameter property is used in its constructor and through the class, and only the class can name a private one", async () => {
  assert.deepEqual(await usersOf("web/model.ts", "Log.label"), { status: "partial", users: ["VetComponent vet.component.html:6", "constructor model.ts:5", "labelled use.ts:10", "text vet.component.ts:10"], open: ["vet.component.html:4 label", "vet.component.html:6 label"] }, "a field is typed by what it is injected with");
  const secret = await usersOf("web/model.ts", "Log.secret");
  assert.deepEqual([secret.users, secret.open.filter((place) => place.endsWith(" secret"))], [["constructor model.ts:5"], []]);
});

test("a component's template uses the property it names, never a variable of its own", async () => {
  assert.deepEqual((await usersOf("web/vet.component.ts", "VetComponent.title")).users, ["VetComponent vet.component.html:1,2=,8"]);
  assert.deepEqual((await usersOf("web/vet.component.ts", "VetComponent.size")).users, ["VetComponent vet.component.html:8=", "shown vet.component.ts:6"]);
});

test("a template that binds an input or an output of a component uses it, by its name or its alias, and an attribute of another name uses nothing", async () => {
  const usersOfCard = async (member: string) => (await usersOf("web/card.component.ts", `CardComponent.${member}`)).users;
  assert.deepEqual(await usersOfCard("heading"), ["CardComponent card.component.ts:2", "VetComponent vet.component.html:8="]);
  assert.deepEqual([await usersOfCard("shade"), await usersOfCard("size"), await usersOfCard("open")], [["VetComponent vet.component.html:8="], ["VetComponent vet.component.html:8="], ["VetComponent vet.component.html:8="]]);
  assert.deepEqual(await usersOfCard("closed"), ["VetComponent vet.component.html:8"]);
});

test("a binding of a component to its host element uses the members its expression names", async () => {
  assert.deepEqual((await usersOf("web/card.component.ts", "CardComponent.chosen")).users, ["CardComponent card.component.ts:2"]);
  assert.deepEqual((await usersOf("web/card.component.ts", "CardComponent.rank")).users, ["CardComponent card.component.ts:2", "pick card.component.ts:11="]);
});

test("a method a template calls on a value nothing types is a cut at the method, and a read that calls nothing is not", async () => {
  assert.deepEqual(await usersOf("web/model.ts", "Site.adopt"), { status: "partial", users: [], open: ["vet.component.html:9 adopt"] });
  assert.deepEqual(await usersOf("web/model.ts", "Site.tidy"), { status: "partial", users: ["adopt model.ts:8"], open: ["vet.component.html:9 adopt"] }, "at the method a walk passes too");
});

test("a key that may name the member is a cut: a computed one its type allows, and a string given as the key of a type", async () => {
  const { users, open } = await usersOf("web/model.ts", "Vet.id");
  assert.deepEqual([users.filter((user) => user.includes("keys.ts")), open.filter((place) => place.startsWith("keys.ts"))], [[], ["keys.ts:3 id", "keys.ts:5 id"]]);
});

test("a property whose initializer calls with a function is read where it is named, not only where it is called", async () => {
  const shown = await usersOf("web/vet.component.ts", "VetComponent.shown");
  assert.deepEqual([shown.users, shown.open.filter((place) => place.endsWith(" shown"))], [["shows keys.ts:8", "wide vet.component.ts:7"], []], "a class's call on an untyped value is the call binder's");
});

test("a template that cannot be read may name any member of its component", async () => {
  assert.deepEqual(await usersOf("web/lost.component.ts", "LostComponent.kept"), { status: "partial", users: [], open: ["lost.component.ts:2 source-unreadable", "lost.component.ts:2 kept"] });
});

async function reachedFrom(method: string) {
  const result = await queries.impact.callers({ repo, repoId: "fixture", revision: "main", targets: [{ file: "web/vet.component.ts", symbol: `VetComponent.${method}` }] });
  assert.ok(result.ok && result.value.status !== "unknown");
  return new Map(result.value.value.symbols.map(({ symbol, via }) => [symbol, via]));
}

test("a method a request names is shown with the lines of its component's template that run it, on the class that holds it", async () => {
  const via = (await reachedFrom("save")).get("VetComponent");
  assert.deepEqual([via?.symbol, via?.resource, via?.lines, via?.basis, via?.derivation], ["save", "web/vet.component.html", [4, 8], "call", "proven"]);
});

test("a component whose template runs a method of its own that a walk only passes stays the type that holds it, and opens nothing", async () => {
  const reached = await reachedFrom("tidyUp");
  assert.deepEqual([reached.get("VetComponent")?.basis, reached.has("sitesOf"), reached.has("shell")], ["contains", true, false]);
});
