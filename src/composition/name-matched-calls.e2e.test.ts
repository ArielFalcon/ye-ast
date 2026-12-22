import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { composeQueries } from "./compose.ts";
import type { ImpactValue } from "../core/domain/impact/impact-fact.ts";
import type { Fact } from "../core/domain/shared/fact.ts";

const java = (name: string, lines: readonly string[], pack = "p"): [string, string] => [`src/main/java/${pack}/${name}.java`, `${[`package ${pack};`, ...lines].join("\n")}\n`];

const FILES: Record<string, string> = Object.fromEntries([
  java("Pet", ["public class Pet {", "  public String title() { return \"\"; }", "}"]),
  java("VetRepository", ["import org.springframework.data.repository.CrudRepository;", "public interface VetRepository extends CrudRepository<Pet, Integer> {", "  Pet findByName(String name);", "}"]),
  java("Client", ["public interface Client extends com.acme.Remote { }"]),
  java("LocalClient", ["public class LocalClient implements Client {", "  public Object fetch() { return null; }", "}"]),
  java("Homonyms", ["public class Homonyms {", "  public Object findAll() { return null; }", "}"]),
  java("Uses", ["import java.util.List;", "public class Uses {", "  private VetRepository vets;", "  private Client client;", "  private Homonyms homonyms;",
    "  Object inherited() { return vets.findAll(); }", "  Object derived() { return vets.findByName(\"a\"); }", "  Object own() { return homonyms.findAll(); }", "  Object below() { return client.fetch(); }", "  void inferred(List<Pet> pets) { pets.forEach(pet -> pet.title()); }", "}"]),
  java("Desk", ["public class Desk extends com.acme.Counter {", "  Object supplied() { return pet.title(); }", "}"]),
  java("Item", ["public class Item implements com.acme.Priced {", "  public int price() { return 1; }", "}"]),
  java("Billing", ["import com.acme.Item;", "public class Billing {", "  int total(Item item) { return item.price(); }", "}"]),
  java("Store", ["public interface Store<E> {", "  void update(E entity);", "}"]),
  java("StoreImpl", ["public abstract class StoreImpl<E> implements Store<E> {", "  public void update(E entity) { }", "}"]),
  java("PetStore", ["public class PetStore extends StoreImpl<Pet> {", "  void change(Pet pet) { super.update(pet); }", "}"]),
  java("Money", ["public class Money {", "  public Money(int cents) { }", "}"]),
  java("Money", ["public class Money {", "  public Money(int cents) { }", "}"], "q"),
  java("Cashier", ["import q.Money;", "public class Cashier {", "  Object full() { return new p.Money(5); }", "  Object imported() { return new Money(5); }", "}"]),
  java("Visits", ["import java.util.List;", "public record Visits(List<String> items) {", "  public Visits() { this(List.of()); }", "}"]),
  java("Clinic", ["import java.util.List;", "public class Clinic {", "  Visits some(List<String> names) { return new Visits(names); }", "  Visits none() { return new Visits(); }", "}"]),
  ["src/threads.ts", "export class Threads {\n  open(): void {}\n}\n"],
  ["src/win.ts", "import { Threads } from './threads';\nexport function link(url: string) {\n  return globalThis.open(url);\n}\nexport function start(threads: Threads) {\n  threads.open();\n}\n"],
  ["tsconfig.json", '{ "compilerOptions": { "strict": true, "module": "ESNext", "moduleResolution": "bundler" }, "include": ["src"] }\n'],
]);

let root: string;
let repo: string;
let scratchRoot: string;

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };

before(async () => {
  root = await mkdtemp(join(tmpdir(), "ye-ast-name-matched-calls-"));
  repo = join(root, "repo");
  scratchRoot = join(root, "scratch");
  await mkdir(scratchRoot);
  for (const [path, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: ENV });
  execFileSync("git", ["add", "."], { cwd: repo, env: ENV });
  execFileSync("git", ["commit", "-qm", "fixture"], { cwd: repo, env: ENV });
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

async function ask(file: string, symbol: string): Promise<Exclude<Fact<ImpactValue>, { status: "unknown" }>> {
  const result = await composeQueries({ scratchRoot }).impact.callers({ repo, repoId: "name-matched-calls", revision: "HEAD", targets: [{ file, symbol }], budget: { depth: 1 } });
  assert.ok(result.ok && result.value.status !== "unknown", JSON.stringify(result));
  return result.value;
}
const inJava = (type: string, symbol: string, pack = "p") => ask(`src/main/java/${pack}/${type}.java`, symbol);

/** Each caller, with how the answer knows it. */
const callers = ({ value }: { value: ImpactValue }): string[] => value.symbols.flatMap(({ file, symbol, depth, via }) => (depth > 0 && via?.basis === "call" ? [`${basename(file)}:${symbol} ${via.derivation}`] : []));
/** The places a cut names as calls that may run the declaration by its name alone. */
const byName = (fact: Awaited<ReturnType<typeof ask>>): string[] => (fact.status === "partial" ? fact.cuts.filter(({ reason }) => reason === "name-only").flatMap(({ at }) => at.slice(1).map((place) => basename(place))) : []);

test("a member the receiver's stated type inherits from outside the repository is no call of a homonym, and a call the type offers stays one", async () => {
  const fact = await inJava("Homonyms", "Homonyms.findAll");

  assert.deepEqual([fact.status, callers(fact)], ["complete", ["Uses.java:own resolved"]]);
});

test("a call the receiver's type inherits from outside stays a call of the one method below that type it can run", async () => {
  assert.deepEqual(callers(await inJava("LocalClient", "LocalClient.fetch")), ["Uses.java:below resolved"]);
});

test("a call generated code supplies stays a call of the declaration its receiver's type writes", async () => {
  assert.deepEqual(callers(await inJava("VetRepository", "VetRepository.findByName")), ["Uses.java:derived resolved"]);
});

test("a call nothing but its name ties to a method is a name match: one on a receiver whose type is inferred, or on a field a type from outside declares", async () => {
  assert.deepEqual(callers(await inJava("Pet", "Pet.title")), ["Desk.java:supplied name-match", "Uses.java:inferred name-match"]);
});

test("a call on a type from outside the repository that may run a method of its name is a cut, never a caller", async () => {
  const fact = await inJava("Item", "Item.price");

  assert.deepEqual([callers(fact), byName(fact).filter((place) => place.endsWith("price"))], [[], ["Billing.java:4 price"]]);
});

test("super.m() calls the member of the superclass that has a body, never the abstract one its contract declares", async () => {
  const fact = await inJava("Store", "Store.update");

  assert.deepEqual(callers(fact), ["PetStore.java:change proven"]);
  assert.equal(basename(fact.value.symbols.find(({ symbol }) => symbol === "change")!.via!.file), "StoreImpl.java");
});

test("a construction by a qualified name is one of the type that name spells, not of the homonym its file imports", async () => {
  assert.deepEqual(callers(await inJava("Money", "Money.Money")), ["Cashier.java:full proven"]);
  assert.deepEqual(callers(await inJava("Money", "Money.Money", "q")), ["Cashier.java:imported resolved"]);
});

test("a construction of a record by its components is no call of the constructor it writes with another number of parameters", async () => {
  assert.deepEqual(callers(await ask("src/main/java/p/Visits.java", "Visits.Visits")), ["Clinic.java:none resolved"]);
});

test("a member of a global object no source declares is a name match, not a call of a class's method", async () => {
  assert.deepEqual(callers(await ask("src/threads.ts", "Threads.open")), ["win.ts:link name-match", "win.ts:start proven"]);
});

test("an outlined body states as unproved the method a call names only by its name or that its receiver's type cannot have", async () => {
  const answer = await composeQueries({ scratchRoot }).outline.outline({ repo, repoId: "name-matched-calls", revision: "HEAD", focus: ["Desk.supplied", "Uses.inherited", "Uses.own"].map((symbol) => ({ file: `src/main/java/p/${symbol.split(".")[0]}.java`, symbol })) });
  assert.ok(answer.ok && answer.value.status === "partial", JSON.stringify(answer));

  const methods = answer.value.value.focus!.flatMap(({ uses: used }) => used!.flatMap((use) => ("declaration" in use && use.declaration.kind === "method" ? [`${basename(use.declaration.file)}:${use.declaration.name}`] : [])));
  assert.deepEqual(methods, ["Homonyms.java:findAll"]);
  assert.deepEqual(answer.value.cuts.filter(({ reason }) => reason === "use-unproven").flatMap(({ at }) => at.slice(1).map((place) => basename(place))), ["Desk.java:3 title", "Uses.java:7 findAll"]);
});
