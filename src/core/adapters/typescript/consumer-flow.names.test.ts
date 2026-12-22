import { test } from "node:test";
import assert from "node:assert/strict";
import { createWrittenNames } from "./consumer-flow.names.ts";

const lines = (path: string, ...content: string[]) => createWrittenNames().placesOf([{ path, content: content.join("\n") }], "load").map(({ line }) => line);

test("a name is written by any token of a script and any word of other text, and by no comment", () => {
  assert.deepEqual(lines("a.ts", "s.load()", "s['load']()", "const t = `<p (click)=\"load()\">${load}</p>`", "/** load */", "// load", "s.reload(loaded, $load)"), [1, 2, 3, 3]);
  assert.deepEqual(lines("a.tsx", "const p = <Pet get={load}>load it</Pet>"), [1, 1]);
  assert.deepEqual(lines("a.js", "const { load } = require('./api')"), [1]);
  assert.deepEqual(lines("Pet.vue", "<script setup>", "const p = await load()", "</script>", "<!-- load", "load --><p>{{ load }}</p>"), [2, 5]);
});
