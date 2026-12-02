import { test } from "node:test";
import assert from "node:assert/strict";
import { composeLanguagePacks } from "./language-packs.ts";
import { createModuleDependenciesReader } from "../core/adapters/typescript/module-dependencies.adapter.ts";

test("the TypeScript pack hands framework cell types to its origins reader", async () => {
  const modules = createModuleDependenciesReader();
  const [typescript] = composeLanguagePacks(async () => assert.fail(), { typescript: modules, java: modules }, {
    runOf: () => undefined,
    projections: new Set(),
    typeOf: ({ module, path }) => module === "view-kit" && path.join(".") === "cell" ? { name: "Cell", members: new Set(["set"]), callable: true } : undefined,
  });
  const body = "class Panel { value = cell(); run() { this.value.set(); } }";
  const origins = typescript!.origins([
    { path: "package.json", content: JSON.stringify({ dependencies: { "view-kit": "1.0.0" } }) },
    { path: "src/panel.ts", content: 'import { cell } from "view-kit";\n' + body },
  ]);
  assert.deepEqual(await origins.receiverMethods([{ file: "src/panel.ts", line: 2, column: body.indexOf("this.value") + 1, member: "set" }]), [{ kind: "outside", type: "view-kit#Cell", module: "view-kit", noFunctionValue: true }]);
});
