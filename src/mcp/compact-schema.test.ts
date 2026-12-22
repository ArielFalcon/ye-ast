import { test } from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { z } from "zod";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import { compactInput, crossField } from "./compact-schema.ts";
import { createMcpServer, type McpDeps } from "./server.ts";
import { openSession } from "./test-session.testing.ts";
import { COMPOSE_INPUT } from "./composition-input.ts";
import { TOOL_INPUTS } from "./query-schema.ts";
import type { QueryFamily } from "../core/ports/evidence-composition.port.ts";

function discoveryServer() {
  const unused = <T extends object>(): T => new Proxy({} as T, {
    get() { throw new Error("unexpected query during discovery"); },
  });
  return createMcpServer({
    entrypoints: unused<McpDeps["entrypoints"]>(),
    impact: unused<McpDeps["impact"]>(),
    outline: unused<McpDeps["outline"]>(),
    trace: unused<McpDeps["trace"]>(),
    workspace: unused<McpDeps["workspace"]>(),
    workspaceImpact: unused<McpDeps["workspaceImpact"]>(),
    contractConsequences: unused<McpDeps["contractConsequences"]>(),
    decisions: unused<McpDeps["decisions"]>(),
    digest: unused<McpDeps["digest"]>(),
    evidenceComposition: unused<McpDeps["evidenceComposition"]>(),
    version: "0",
    repository: { path: "/work/shop", repoId: "shop" },
    redaction: {
      redact: value => value,
      redactError: value => String(value),
      redactValue: value => value,
      detect: () => ({ redacted: false, patterns: [], count: 0 }),
      containsSecret: () => false,
    },
  });
}

test("catalogue advertises useful guides within budget", async () => {
  const session = await openSession(discoveryServer());
  try {
    const tools = await session.listTools();
    const bytes = Buffer.byteLength(JSON.stringify({ tools }));
    const outputs = tools.reduce((sum, tool) => sum + (tool.outputSchema === undefined ? 0 : Buffer.byteLength(JSON.stringify(tool.outputSchema))), 0);
    console.log(`discovery bytes: ${bytes}; input schema bytes: ${Buffer.byteLength(JSON.stringify(tools.map(tool => tool.inputSchema)))}; output schema bytes: ${outputs}; instructions chars: ${session.instructions?.length}`);
    assert.ok(Buffer.byteLength(session.instructions!) <= 3_200);
    for (const rule of [
      /answer: answers\/<tool>\/<key>\*\/answer\.json[^\n]*jq[^\n]*_meta "ye-ast\/result"/,
      /unknown never means no impact/,
      /then … and its end \(…\/b\.ts, ….Bean\); calls take it in full/,
      /head and stateId/,
      /merge-base commit/,
      /page \{limit, cursor\?\} alone pages/,
      /isError is a fault, not an empty fact/,
    ]) assert.match(session.instructions!, rule);

    const originals = tools.filter(tool => tool.name !== "ye_ast_compose");
    assert.ok(bytes < 24_000);
    assert.equal(outputs, 0);
    const compose = tools.find(tool => tool.name === "ye_ast_compose");
    assert.ok(compose);
    assert.equal(compose.outputSchema, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(compose.inputSchema)) < 40_000);
    assert.equal(compose.inputSchema.type, "object");
    assert.ok(compose.inputSchema.properties?.queries);
    assert.equal(createHash("sha256").update(JSON.stringify(canonicalConstraints(compose.inputSchema))).digest("hex"), COMPOSE_CONSTRAINTS, "ye_ast_compose: argument contract");
    new AjvJsonSchemaValidator().getValidator(compose.inputSchema);
    for (const tool of originals) {
      assert.equal(tool.inputSchema.type, "object");
      assert.ok(Object.keys(tool.inputSchema.properties ?? {}).length > 0);
      new AjvJsonSchemaValidator().getValidator(tool.inputSchema);
      assert.equal(createHash("sha256").update(JSON.stringify(canonicalConstraints(tool.inputSchema))).digest("hex"), INPUT_CONSTRAINTS[tool.name], `${tool.name}: argument contract`);
      for (const key of ["allOf", "anyOf", "oneOf"]) {
        assert.equal(key in tool.inputSchema, false, `${tool.name}: ${key}`);
      }
      assert.equal(tool.outputSchema, undefined);
    }
  } finally { await session.close(); }
});

/** Arguments each tool accepts, to which a test adds the field it is about. */
const MINIMAL: Record<string, Record<string, unknown>> = {
  ye_ast_compose: {},
  ye_ast_entrypoints: {},
  ye_ast_impact: { base: "main" },
  ye_ast_callers: { targets: [{ file: "src/S.java", symbol: "S.find" }] },
  ye_ast_trace: { targets: [{ file: "src/S.java", symbol: "S.find" }] },
  ye_ast_contract_consequences: { base: "main" },
};
const runtimeOf = (tool: string) => tool === "ye_ast_compose" ? COMPOSE_INPUT : TOOL_INPUTS[tool.slice("ye_ast_".length) as QueryFamily];

test("an opaque field publishes the shape a fault answers with and an example the server accepts", async () => {
  const session = await openSession(discoveryServer());
  try {
    const seen: string[] = [];
    for (const { name, inputSchema } of await session.listTools()) for (const [field, schema] of Object.entries(inputSchema.properties ?? {}) as [string, { type?: string; description?: string; properties?: object; items?: { type?: string; description?: string; properties?: object } }][]) {
      const described = field === "queries" ? schema.items! : schema;
      if (described.type !== "object" || described.properties !== undefined) continue;
      assert.deepEqual(Object.keys(described).toSorted(), ["description", "type"], `${name}.${field}`);
      seen.push(`${name}.${field}`);
      if (field === "replay") continue;
      const given = (value: unknown) => ({ ...MINIMAL[name], [field]: field === "queries" ? [value] : value, ...(field === "select" ? { page: { limit: 1 } } : {}) });
      const example: unknown = JSON.parse(/Example: (\{.*\})$/.exec(described.description!)![1]!);
      assert.equal(runtimeOf(name).safeParse(given(example)).success, true, `${name}.${field} example`);
      for (const wrong of ["text", { ...example as object, unheard: 1 }]) {
        const result = await session.callTool(name, given(wrong) as Record<string, unknown>) as { isError?: boolean; content: { text: string }[] };
        assert.equal(result.isError, true, `${name}.${field}`);
        const fault = result.content[0]!.text;
        const shape = field === "select" ? wrong === "text" ? /"kind":"cut-places"/ : /unheard/ : / is (\{.*?\})(?:, with name one of .*ye_ast_trace.*)?$/;
        const stated = shape.exec(fault);
        assert.ok(stated !== null, fault);
        if (stated[1] !== undefined) assert.ok(described.description!.startsWith(stated[1]), `${fault} / ${described.description}`);
        if (wrong !== "text") assert.match(fault, /unheard/);
      }
    }
    assert.deepEqual(seen.toSorted(), ["ye_ast_callers.budget", "ye_ast_callers.replay", "ye_ast_callers.select", "ye_ast_callers.workspace", "ye_ast_compose.queries", "ye_ast_contract_consequences.workspace", "ye_ast_entrypoints.select", "ye_ast_impact.budget", "ye_ast_impact.replay", "ye_ast_impact.select", "ye_ast_impact.workspace", "ye_ast_trace.budget", "ye_ast_trace.workspace"]);
  } finally { await session.close(); }
});

test("listed input schemas reject the cross-field combinations the runtime rejects, except inside an opaque selection", async () => {
  const session = await openSession(discoveryServer());
  try {
    const tools = new Map((await session.listTools()).map((tool) => [tool.name, tool.inputSchema]));
    const replay = { version: 1, declaration: `ws-r1:${"c".repeat(64)}`, snapshots: [{ repo: "shop", kind: "sha", sha: "a".repeat(40) }] };
    const targets = [{ file: "src/S.java", symbol: "S.find" }];
    const hypothesis = { method: "GET", path: "/o", target: "response", property: "name", change: "nullable" };
    const cut = (owner: object) => ({ kind: "cut-places", owner, cutIndex: 0 });
    const handler = (owner: object) => ({ kind: "handler-origins", owner, handler: { path: "a", symbol: "h", line: 1 } });
    const page = { limit: 1 };
    const cases: [QueryFamily, Record<string, unknown>, boolean | "runtime"][] = [
      ["callers", { targets, select: cut({ kind: "fact" }), page }, true],
      ["callers", { targets, select: cut({ kind: "fact" }) }, false],
      ["callers", { targets, page }, true],
      ["trace", { targets, page: { limit: 0 } }, false],
      ["trace", { targets, page }, true],
      ["callers", { targets, select: cut({ kind: "section", repo: "r" }), page }, "runtime"],
      ["callers", { targets, workspace: {}, select: cut({ kind: "section", repo: "r" }), page }, true],
      ["callers", { targets, select: { kind: "workspace-link-evidence", linkId: "l" }, page }, "runtime"],
      ["callers", { targets, workspace: {}, select: { kind: "workspace-link-evidence", linkId: "l" }, page }, true],
      ["impact", { base: "main", select: handler({ kind: "local" }), page }, true],
      ["impact", { base: "main", workspace: {}, select: handler({ kind: "local" }), page }, "runtime"],
      ["impact", { base: "main", workspace: {}, select: handler({ kind: "section", repo: "r" }), page }, true],
      ["entrypoints", { select: cut({ kind: "entrypoints" }), page }, true],
      ["entrypoints", { live: true, revision: "main" }, false],
      ["entrypoints", { live: true }, true],
      ["entrypoints", { revision: "main" }, true],
      ["impact", { base: "main", live: true, head: "x" }, false],
      ["callers", { targets, replay }, false],
      ["callers", { targets, replay, workspace: {} }, true],
      ["impact", { base: "main", workspace: {}, live: false }, false],
      ["impact", { base: "main", live: true, offline: true }, false],
      ["impact", { base: "main", live: true, offline: true, workspace: {} }, true],
      ["impact", { base: "main", offline: true }, true],
      ["outline", {}, false],
      ["outline", { files: ["a.ts"], focus: [{ file: "a.ts", line: 1 }] }, false],
      ["outline", { focus: [{ file: "a.ts", line: 1 }] }, true],
      ["workspace", { live: true, revision: "main" }, false],
      ["workspace", { repos: [{ path: "/w/a", live: true, revision: "main" }] }, false],
      ["workspace", { repos: [{ path: "/w/a", live: true }] }, true],
      ["contract_consequences", { hypotheses: [hypothesis] }, true],
      ["contract_consequences", { hypotheses: [hypothesis], live: true }, true],
      ["contract_consequences", { base: "main", head: "x" }, true],
      ["contract_consequences", {}, false],
      ["contract_consequences", { hypotheses: [] }, false],
      ["contract_consequences", { hypotheses: [hypothesis], base: "main" }, false],
      ["contract_consequences", { hypotheses: [hypothesis], head: "x" }, false],
      ["contract_consequences", { base: "main", revision: "main" }, false],
      ["contract_consequences", { base: "main", live: true }, false],
      ["contract_consequences", { base: "main", live: false }, true],
      ["contract_consequences", { hypotheses: [hypothesis], live: true, revision: "main" }, false],
    ];
    for (const [family, args, expected] of cases) {
      const listed = new AjvJsonSchemaValidator().getValidator(tools.get(`ye_ast_${family}`)!)(args).valid;
      const runtime = TOOL_INPUTS[family].safeParse(args).success;
      assert.deepEqual([listed, runtime], [expected !== false, expected === true], `${family} ${JSON.stringify(args)}`);
    }
  } finally { await session.close(); }
});

test("input guide publishes declared cross-field constraints on a plain root and refuses root combinators", async () => {
  const original = z.strictObject({ a: z.string(), b: z.number().optional(), nested: z.object({ value: z.boolean() }) })
    .refine(value => !(value.a === "x" && value.b !== undefined))
    .meta(crossField({ dependentSchemas: { b: { properties: { a: { not: { const: "x" } } } } } }));
  const wrapped = compactInput(original);
  const raw = original["~standard"].jsonSchema.input({ target: "draft-2020-12" });
  const guide = wrapped["~standard"].jsonSchema.input({ target: "draft-2020-12" });
  for (const key of ["type", "properties", "required", "additionalProperties"]) assert.deepEqual(guide[key], raw[key]);
  const validate = new AjvJsonSchemaValidator().getValidator(guide);
  const bad = { a: "x", b: 1, nested: { value: true } };
  assert.equal(validate(bad).valid, false);
  assert.ok("issues" in await wrapped["~standard"].validate(bad));
  assert.equal(validate({ ...bad, a: "y" }).valid, true);
  const combined = compactInput(z.strictObject({ a: z.string() }).meta({ allOf: [{ required: ["a"] }] }));
  assert.throws(() => combined["~standard"].jsonSchema.input({ target: "draft-2020-12" }));
});

test("a listed schema drops the keywords that tell a caller nothing, wherever they sit, and keeps the ones that bound a value", () => {
  const schema = compactInput(z.strictObject({ id: z.string().min(1), code: z.string().min(2), any: z.int().positive(), few: z.int().positive().max(9), list: z.array(z.strictObject({ maximum: z.string().min(1) })) }));
  const { $schema: _dialect, ...listed } = schema["~standard"].jsonSchema.input({ target: "draft-2020-12" });
  assert.deepEqual(listed, {
    type: "object",
    properties: {
      id: { type: "string" }, code: { type: "string", minLength: 2 },
      any: { type: "integer", exclusiveMinimum: 0 }, few: { type: "integer", exclusiveMinimum: 0, maximum: 9 },
      list: { type: "array", items: { type: "object", properties: { maximum: { type: "string" } }, required: ["maximum"] } },
    },
    required: ["id", "code", "any", "few", "list"],
    additionalProperties: false,
  });
});

const INPUT_CONSTRAINTS: Record<string, string> = {
  ye_ast_entrypoints: "47a86a4004773aab24a7d8012fe6dbefcf59723b37874e539cb108ea98981104",
  ye_ast_impact: "dfccf3f38d7d9ecbd402921f0bdfe6f15408ab668505d06f04b8d9dbaaf6a1fd",
  ye_ast_callers: "45939ae9384298f3eb8b438113deb54d9746811a86820bd0e72fa47c7df868a3",
  ye_ast_importers: "409aafc3bf8be660f7de860d32327961ba27d7970ef90336863b6b2e7c426719",
  ye_ast_outline: "f7fe82856ffd1421bebdbe8da5fe9a8f4292bf5225d17e5582ca346d70dad815",
  ye_ast_trace: "d8ad2a33e7c98db2d097acfcaf9a7c54c2c0e17edc2e048e714bba43af4c35ce",
  ye_ast_workspace: "4a16b1a6df164cf7660f87d91ac778d3b0abf0bfe1bc2aa6fb42545c7f4058d8",
  ye_ast_decisions: "4a16b1a6df164cf7660f87d91ac778d3b0abf0bfe1bc2aa6fb42545c7f4058d8",
  ye_ast_contract_consequences: "541d926fa7429201ba9d812d7e956cad25c4be2b7a416cd75ceefed2a9a8a731",
};
const COMPOSE_CONSTRAINTS = "7151fcce49ab609a9aebacc2cfa90da51caec146a3847c7b4623d87f21b73dcc";
function canonicalConstraints(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalConstraints);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "description")
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, canonicalConstraints(child)]));
}
