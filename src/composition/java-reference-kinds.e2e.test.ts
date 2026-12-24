import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { composeQueries } from "./compose.ts";

/**
 * Names Java keeps apart that the graph matches by their spelling: `Facade` writes a package segment spelled as a method,
 * and `fromString` returns a type spelled as its own constructor. `Orders` names the method where the language lets it, as
 * a method reference.
 */
const API = "src/main/java/app/api/ShippingApi.java";
const FACADE = "src/main/java/app/facade/Facade.java";
const PAYMENT = "src/main/java/app/model/PaymentType.java";
const ORDERS = "src/main/java/app/facade/Orders.java";
const FILES: Record<string, string> = {
  [API]: ["package app.api;", "", "public class ShippingApi {", "  public String shipping(String order) {", "    return order;", "  }", "}", ""].join("\n"),
  "src/main/java/app/model/shipping/Parcel.java": "package app.model.shipping;\n\npublic class Parcel {}\n",
  [FACADE]: ["package app.facade;", "", "public class Facade {", "  String describe(app.model.shipping.Parcel parcel) {", "    return parcel.toString();", "  }", "}", ""].join("\n"),
  [ORDERS]: ["package app.facade;", "", "import app.api.ShippingApi;", "import java.util.List;", "", "public class Orders {", "  List<String> all(ShippingApi api, List<app.model.shipping.Parcel> parcels, List<String> orders) {", "    return orders.stream().map(api::shipping).toList();", "  }", "}", ""].join("\n"),
  [PAYMENT]: ["package app.model;", "", "public enum PaymentType {", "  CARD(\"card\");", "", "  private final String code;", "", "  PaymentType(String code) {", "    this.code = code;", "  }", "", "  public static PaymentType fromString(String text) {", "    return null;", "  }", "}", ""].join("\n"),
};

let root: string;
let repo: string;
let queries: ReturnType<typeof composeQueries>;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "ye-ast-java-reference-kinds-"));
  repo = join(root, "repo");
  await mkdir(join(root, "scratch"));
  for (const [path, content] of Object.entries(FILES)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), content);
  }
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"]]) execFileSync("git", ["-C", repo, ...args]);
  queries = composeQueries({ scratchRoot: join(root, "scratch") });
});
after(async () => rm(root, { recursive: true, force: true }));

async function directUsersOf(file: string, symbol: string): Promise<string[]> {
  const result = await queries.impact.callers({ repo, repoId: "java-reference-kinds", revision: "HEAD", targets: [{ file, symbol }] });
  assert.ok(result.ok && result.value.status !== "unknown", JSON.stringify(result));
  return result.value.value.symbols.filter(({ via }) => via?.asked).map(({ symbol: user }) => user);
}

test("a package segment spelled as a Java method is no use of it, and a method reference is", async () => {
  assert.deepEqual(await directUsersOf(API, "ShippingApi.shipping"), ["all"]);
});

test("a Java type spelled as its constructor is a use of the type, not of the constructor", async () => {
  assert.deepEqual(await directUsersOf(PAYMENT, "PaymentType.PaymentType"), ["CARD"]);
  assert.ok((await directUsersOf(PAYMENT, "PaymentType")).includes("fromString"));
});

test("what a Java method names in a type is no step of its trace nor an outside call", async () => {
  const result = await queries.trace.walk({ repo, repoId: "java-reference-kinds", revision: "HEAD", targets: [{ file: FACADE, symbol: "Facade.describe" }, { file: PAYMENT, symbol: "PaymentType.fromString" }] });
  assert.ok(result.ok && result.value.status !== "unknown", JSON.stringify(result));
  assert.deepEqual(result.value.value.steps.map(({ symbol, leaves, external }) => ({ symbol, runs: leaves?.length ?? 0, outside: external?.length ?? 0 })), [{ symbol: "describe", runs: 0, outside: 1 }, { symbol: "fromString", runs: 0, outside: 0 }]);
});
