import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const directory = fileURLToPath(new URL("./", import.meta.url));
test("only the receiver owners return outside method answers in the TypeScript adapters", () => {
  const owners = readdirSync(directory).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".testing.ts") && /\{\s*kind: "outside",\s*type:/.test(readFileSync(new URL(file, import.meta.url), "utf8")));
  assert.deepEqual(owners.sort(), ["receiver-typing.ts", "this-receiver-methods.ts"]);
});

test("trace reads declared types only for returned methods and nominal annotated receivers", () => {
  const trace = fileURLToPath(new URL("../../application/trace/", import.meta.url));
  const files = readdirSync(trace).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".testing.ts"));
  const readers = files.filter((file) => /\.declaredTypes\(/.test(readFileSync(join(trace, file), "utf8")));
  assert.deepEqual(readers, ["trace-walk.ts"]);
  const code = readFileSync(join(trace, readers[0]!), "utf8");
  assert.equal((code.match(/\.declaredTypes\(/g) ?? []).length, 2);
  assert.match(code.slice(code.indexOf("const returnedMethod"), code.indexOf("const settleReceiver")), /\.declaredTypes\(/);
  assert.match(code.slice(code.indexOf("if (annotated.length > 0)"), code.indexOf("const placedCalls")), /\.declaredTypes\(/);
});
