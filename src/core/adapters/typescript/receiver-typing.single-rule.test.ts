import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(new URL("./", import.meta.url));
test("only the receiver owners return outside method answers in the TypeScript adapters", () => {
  const owners = readdirSync(directory).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".testing.ts") && /\{\s*kind: "outside",\s*type:/.test(readFileSync(new URL(file, import.meta.url), "utf8")));
  assert.deepEqual(owners.sort(), ["receiver-typing.ts", "this-receiver-methods.ts"]);
});
