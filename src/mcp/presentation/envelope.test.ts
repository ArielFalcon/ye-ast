import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { answerPointer, delivered, envelopeText, RESULT_META, unnamedRootLines } from "./envelope.ts";
import { lineOf } from "./reply-text.ts";
import type { SemanticQuery } from "../query-schema.ts";

const declared = [{ repoId: "shop", path: "/work/shop" }];
const query = (workspace?: unknown): SemanticQuery => ({ name: "ye_ast_callers", arguments: { targets: [], ...(workspace === undefined ? {} : { workspace }) } }) as unknown as SemanticQuery;

test("the pointer opens as it is written, from a folder of that key and no other, and never holds the host path", () => {
  const root = mkdtempSync(join(tmpdir(), "ye-ast-"));
  try {
    const key = "d5a31c1a40eb71b0".padEnd(64, "0");
    for (const [name, text] of [[key, "mine"], [key.replace("d5a31c1a40eb", "d5a31c1a40ec"), "other"]] as const) {
      mkdirSync(join(root, "answers/trace", name), { recursive: true });
      writeFileSync(join(root, "answers/trace", name, "answer.json"), text);
    }
    const pointer = answerPointer(join(root, "answers/trace", key));
    assert.equal(pointer, "answer: answers/trace/d5a31c1a40eb*/answer.json");
    assert.equal(execFileSync("/bin/sh", ["-c", `cat ${pointer.slice("answer: ".length)}`], { cwd: root, encoding: "utf8" }), "mine");
  } finally { rmSync(root, { recursive: true, force: true }); }

  assert.equal(answerPointer("/home/dev/.cache/ye-ast/answers/trace/abc"), "answer: answers/trace/abc/answer.json");
  assert.equal(answerPointer("C:\\cache\\answers\\trace\\abc"), "answer: answers/trace/abc/answer.json");
});

test("a clone the instructions and the request both left unnamed is named without its host path", () => {
  const roots = [{ repo: "shop", path: "/work/shop" }, { repo: "shop", path: "/other/shop" }, { repo: "web", path: "/clones/web" }, { repo: "api", path: "/clones/api-clone" }, { repo: "persisted", path: "/clones/p" }];
  const lines = unnamedRootLines(roots, declared, query({ repos: [{ path: "/clones/web" }, { path: "/x/y", id: "api" }] }));
  assert.deepEqual(lines, ["repository roots of shop, persisted: answer.json repositoryRoots"]);
  assert.deepEqual(unnamedRootLines(undefined, declared, query()), []);
});

test("the text is lead, body, roots and closing line; the result fields ride in _meta beside the siblings", () => {
  assert.equal(envelopeText({ lead: ["stale: x"], body: lineOf("status: complete"), roots: ["repository roots of a: answer.json repositoryRoots"], closing: "answer: answers/t/k/answer.json" }), "stale: x\nstatus: complete\nrepository roots of a: answer.json repositoryRoots\nanswer: answers/t/k/answer.json");
  const result = delivered(lineOf("text"), { mode: "summary" }, { sibling: 1 });
  assert.deepEqual(result, { content: [{ type: "text", text: "text" }], _meta: { sibling: 1, [RESULT_META]: { mode: "summary" } } });
});
