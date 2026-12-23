import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { Cut } from "../../core/domain/shared/fact.ts";
import type { Place, Presentation, Row, Section } from "./model.ts";
import { nameReader } from "./migration.testing.ts";
import { cutSection } from "./rows.ts";
import { primaryCount, write, writeWithin, type Written } from "./writer.ts";

const sha = "6b000b5d23a36c45e01472471b84a44fa2464044";
const base = (sections: readonly Section[]): Presentation => ({ status: ["status: complete"], snapshots: [{ repo: "app", kind: "sha", sha }], sections });
const answer = (rows: readonly Row[], layout: Section["layout"] = "by-file"): Section => ({ id: "symbols", title: "symbols", role: "answer", layout, rows });
const row = (key: string, place?: Place, extra: Partial<Row> = {}): Row => ({ key, label: `label-${key}`, ...(place === undefined ? {} : { place }), ...extra });
const occurrences = (text: string, part: string) => text.split(part).length - 1;

function generator(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (below: number) => Math.floor(next() * below);
}

function generated(seed: number): Presentation {
  const pick = generator(seed);
  const place = (): Place => ({ path: `src/f${pick(4)}.ts`, line: 1 + pick(40), ...(pick(2) === 0 ? {} : { endLine: 50 + pick(10) }) });
  const sections = (["answer", "completeness", "context", "answer"] as const).map((role, index): Section => {
    let count = 0;
    const rows = (depth: number): Row[] => Array.from({ length: pick(depth === 0 ? 40 : 3) }, () => ({
      key: `k${count++}`,
      label: `l${pick(5)}`,
      ...(pick(4) === 0 ? {} : { place: place() }),
      tier: pick(3),
      ...(depth > 0 || pick(6) !== 0 ? {} : { counted: { as: `kind-${pick(2)}`, ...(pick(2) === 0 ? {} : { in: "summary" as const }) } }),
      ...(pick(2) === 0 ? {} : { evidence: Array.from({ length: 1 + pick(3) }, place) }),
      ...(depth > 0 || pick(3) !== 0 ? {} : { children: rows(1), ...(pick(2) === 0 ? {} : { childrenAreAnswer: true as const }) }),
    }));
    return { id: `s${index}`, title: `t${index}`, role, layout: (["by-file", "list", "tree"] as const)[pick(3)]!, rows: rows(0) };
  });
  return base(sections);
}

const DIRECTORIES = ["src", "lib/src", "lib/deep"];

/**
 * The same rows with a label of their own, their files in folders where one path ends another, some of them in another
 * repository, some without a line, some naming a second file, and some evidence with how it was found.
 */
function identified(seed: number): { presentation: Presentation; rows: ReadonlyMap<string, Row> } {
  const pick = generator(seed);
  const rows = new Map<string, Row>();
  const moved = (path: string) => path.replace("src", DIRECTORIES[pick(DIRECTORIES.length)]!);
  const vary = ({ endLine, line, path }: Place): Place => ({ path: moved(path), ...(pick(4) === 0 ? { repo: "other" } : {}), ...(pick(5) === 0 ? {} : { line: line!, ...(endLine === undefined ? {} : { endLine }) }) });
  const evidence = Array.from({ length: 3 }, (_, index): Place[] => [{ path: `src/f${index}.ts`, line: 3, via: "found" }, { path: `src/f${index}.ts`, line: 7, via: "found" }, { path: "src/f0.ts" }]);
  const identify = (section: string) => (item: Row): Row => {
    const label = `row-${section}-${item.key}`;
    const identifiedRow: Row = {
      ...item, label,
      ...(item.place === undefined ? {} : { place: vary(item.place) }),
      ...(pick(4) !== 0 ? {} : { qualifiers: [{ name: "from", value: [vary({ path: `src/f${pick(4)}.ts`, line: 1 + pick(9) })] }] }),
      ...(item.evidence === undefined ? {} : { evidence: pick(2) === 0 ? evidence[pick(3)]! : item.evidence.map(vary) }),
      ...(item.children === undefined ? {} : { children: item.children.map(identify(section)) }),
    };
    rows.set(label, identifiedRow);
    return identifiedRow;
  };
  const presentation = generated(seed);
  return { presentation: { ...presentation, sections: presentation.sections.map((section, index) => ({ ...section, ...(index === 0 ? { primary: true as const } : {}), rows: section.rows.map(identify(section.id)) })) }, rows };
}

const written = ({ repo = "app", path, line, endLine, via }: Place) => `${repo}:${path}${line === undefined ? "" : `:${line}${endLine === undefined ? "" : `-${endLine}`}`}${via === undefined ? "" : ` via ${via}`}`;

interface ReadRow { label: string; place?: string; from?: string; evidence: string[] }
/**
 * The places a reply gives, as its reader resolves them: a file by the names in full above it, a bare span in the file of
 * the header above it, `:line` in the last file the text named, and evidence `as above` as the last list above it. A row
 * that prints no place gives none.
 */
function read(text: string): ReadRow[] {
  const rows: ReadRow[] = [];
  const fileOf = nameReader("app");
  let header = "", last = "", evidence: string[] = [];
  const file = (name: string) => {
    if (name !== "") { const { repo, path } = fileOf(name); last = `${repo}:${path}`; }
    return last;
  };
  const placeOf = (printed: string) => { const [, name, span] = /^(.*?)(?::?(\d+(?:-\d+)?))?$/.exec(printed)!; return `${file(name!)}${span === undefined ? "" : `:${span}`}`; };
  for (const line of text.split("\n")) {
    const row = /^ *(\S*?) ?(row-\S+)(?:.*\(from ([^,)]+))?/.exec(line);
    const list = /^ *evidence: (.*)$/.exec(line)?.[1];
    if (list !== undefined) {
      if (list !== "as above") evidence = list.split(", ").flatMap((item) => {
        const [, name, spans, via = ""] = /^([^ ]*?)(?::([\d,-]+))?( via .*)?$/.exec(item)!;
        const at = file(name!);
        return spans === undefined ? [`${at}${via}`] : spans.split(",").map((span) => `${at}:${span}${via}`);
      });
      rows.at(-1)!.evidence = evidence;
    } else if (row !== null) {
      const [, prefix, label, from] = row as unknown as [string, string, string, string?];
      if (/^\d/.test(prefix)) last = header;
      const place = prefix === "" ? {} : { place: placeOf(prefix) };
      rows.push({ label, evidence: [], ...place, ...(from === undefined ? {} : { from: placeOf(from) }) });
    } else {
      const [, name, shared] = /^ {2}(\S+\.ts)(?: \(each from (\S+)\))?$/.exec(line) ?? /^\S+()(?: \(each from (\S+)\))?:$/.exec(line) ?? [];
      if (!line.startsWith(" ")) header = last = "";
      if (name !== undefined && name !== "") header = file(name);
      if (shared !== undefined) placeOf(shared);
    }
  }
  return rows;
}

test("every place, every file named and every evidence a reply prints is the row's own when it is read against the text above it", () => {
  let shortened = 0;
  const continuation = () => ({ limit: 3, cursor: "c" });
  for (let seed = 1; seed <= 200; seed++) for (const mode of ["summary", "details"] as const) {
    const { presentation, rows } = identified(seed);
    const whole = write(presentation, mode).text;
    const pages = [0, 3].map((offset) => write(presentation, mode, { page: { offset, limit: 3 }, continuation }).text);
    for (const text of [whole, writeWithin(presentation, mode, Math.floor(Buffer.byteLength(whole) / 2))?.text ?? "", ...pages]) {
      shortened += text.match(/…\/(?:deep\/)?f\d\.ts\b/g)?.length ?? 0;
      for (const { label, place, from, evidence } of read(text)) {
        const row = rows.get(label)!;
        const own = row.place === undefined ? undefined : written(row.place);
        if (place !== undefined) assert.equal(place, own, `seed ${seed} ${mode} ${label}\n${text}`);
        if (from !== undefined) assert.equal(from, written(row.qualifiers![0]!.value![0] as Place), `seed ${seed} ${mode} ${label}\n${text}`);
        if (mode === "details" && !label.startsWith("row-s2-")) assert.deepEqual(new Set(evidence), new Set((row.evidence ?? []).map(written).filter((item) => item !== own)), `seed ${seed} ${label}\n${text}`);
      }
    }
  }
  assert.ok(shortened > 100);
});

test("a file named again is `…/` and the shortest end no other file of the reply has, with its repository where that tells two apart, and in full where that is no longer", () => {
  const files: Place[] = [{ path: "api/src/orders/Owner.java", line: 1 }, { path: "api/src/pets/Owner.java", line: 2 }, { path: "api/src/pets/Pet.java", line: 3 }, { repo: "web", path: "api/src/pets/Pet.java", line: 4 }, { path: "api/pom.xml", line: 5 }, { path: "pom.xml", line: 6 }, { repo: "web", path: "a/b.ts", line: 7 }];
  const rows = [...files, ...files].map((place, index) => row(`${index}`, place));
  assert.deepEqual(write(base([answer(rows, "list")]), "summary").text.split("\n").slice(3).map((line) => line.trim().split(" ")[0]), [
    "api/src/orders/Owner.java:1", "api/src/pets/Owner.java:2", "app:api/src/pets/Pet.java:3", "web:api/src/pets/Pet.java:4", "api/pom.xml:5", "pom.xml:6", "web:a/b.ts:7",
    "…/orders/Owner.java:1", "…/pets/Owner.java:2", "app:…/Pet.java:3", "web:…/Pet.java:4", "api/pom.xml:5", "pom.xml:6", "…/b.ts:7",
  ]);
});

test("a qualified name is given in full once and by `….` and the shortest end no other one of the reply has afterwards, and is no file", () => {
  const label = (name: string) => ["callback ", { qualified: name }, " -> run"];
  const names = ["org.spring.context.Bean", "org.spring.context.Bean", "com.acme.data.Bean", "org.spring.context.Bean", "java.util.Set", "java.util.Set.of", "java.util.Set.of"];
  const rows = names.map((name, index) => row(`${index}`, { path: "src/a.ts", line: index + 1 }, { label: label(name) }));
  assert.deepEqual(write(base([answer(rows, "list")]), "summary").text.split("\n").slice(3), [
    "  src/a.ts:1 callback org.spring.context.Bean -> run", "  :2 callback ….context.Bean -> run", "  :3 callback com.acme.data.Bean -> run", "  :4 callback ….context.Bean -> run",
    "  :5 callback java.util.Set -> run", "  :6 callback java.util.Set.of -> run", "  :7 callback ….of -> run",
  ]);
});

test("a reply over one repository names it only where another one has the same path, and a span of one line is its line", () => {
  const places: Place[] = [{ repo: "app", path: "src/a.ts", line: 3, endLine: 3 }, { repo: "app", path: "src/b.ts", line: 4, endLine: 5 }, { repo: "web", path: "src/b.ts", line: 6 }];
  const printed = (presentation: Presentation) => write(presentation, "summary").text.split("\n").filter((line) => line.includes("label-")).map((line) => line.trim().split(" ")[0]);
  const one = base([answer(places.map((place, index) => row(`${index}`, place)), "list")]);
  assert.deepEqual(printed(one), ["src/a.ts:3", "app:src/b.ts:4-5", "web:src/b.ts:6"]);
  assert.deepEqual(printed({ ...one, snapshots: [...one.snapshots, { repo: "web", kind: "sha", sha }] }), ["app:src/a.ts:3", "app:src/b.ts:4-5", "web:src/b.ts:6"]);
});

test("the same presentation written twice gives the same bytes and is not mutated", () => {
  const presentation = generated(7);
  const before = structuredClone(presentation);
  for (const mode of ["summary", "details"] as const) assert.equal(write(presentation, mode).text, write(structuredClone(presentation), mode).text);
  assert.deepEqual(presentation, before);
});

test("sections are written answer, completeness, context in mapper order within a role", () => {
  const cut = cutSection([{ kind: "depth", at: ["x"], reason: "depth", reach: { kind: "anything" } } as Cut]);
  const sections: Section[] = [
    { id: "ctx", title: "context-title", role: "context", layout: "list", rows: [row("c")] },
    cut,
    { ...answer([row("a")]), id: "a1", title: "first" },
    { ...answer([row("b")]), id: "a2", title: "second" },
  ];
  const { text } = write(base(sections), "details");
  const at = ["first:", "second:", "cuts:", "context-title:"].map((title) => text.indexOf(title));
  assert.deepEqual(at, at.toSorted((a, b) => a - b));
  assert.ok(at.every((index) => index >= 0));
  assert.ok(text.indexOf("status: complete") < at[0]! && text.indexOf(`snapshot: app @ ${sha}`) < at[0]!);
});

test("a path is stated once per group however its rows interleave, and repeated when list files interleave", () => {
  const rows = [row("1", { path: "src/a.ts", line: 3 }), row("2", { path: "src/b.ts", line: 4 }), row("3", { path: "src/a.ts", line: 9, endLine: 12 }), row("4", { repo: "other", path: "src/a.ts", line: 1 })];
  const grouped = write(base([answer(rows)]), "summary");
  assert.equal(occurrences(grouped.text, "a.ts"), 2);
  assert.equal(occurrences(grouped.text, "other:src/a.ts"), 1);
  assert.deepEqual(grouped.printed.map((printed) => printed.key), ["1", "3", "2", "4"]);
  const list = write(base([answer(rows, "list")]), "summary").text;
  assert.equal(occurrences(list, "a.ts"), 3);
  assert.match(list, /\n {2}app:src\/a\.ts:9-12 label-3/);
});

test("evidence that repeats the row's place is not printed and its own file prints as lines", () => {
  const own: Place = { path: "src/a.ts", line: 10 };
  const rows = [row("1", own, { evidence: [own, { path: "src/a.ts", line: 40 }, { path: "src/b.ts", line: 3 }, { path: "src/b.ts", line: 8 }] })];
  const text = write(base([answer(rows)]), "details").text;
  assert.match(text, /\n {6}evidence: :40, src\/b\.ts:3,8$/);
  assert.equal(occurrences(text, "10"), 1);
  assert.match(write(base([answer(rows)]), "summary").text, /label-1 \(3 places\)/);
});

test("a row with the evidence last printed says so instead of repeating it, and a row owning one of the places keeps its own list", () => {
  const evidence: Place[] = [{ path: "src/proof.ts", line: 5 }, { path: "src/proof.ts", line: 6 }];
  const shared = [row("1", { path: "src/a.ts", line: 1 }, { evidence }), row("2", { path: "src/a.ts", line: 2 }, { evidence }), row("3", { path: "src/a.ts", line: 3 }, { evidence })];
  assert.match(write(base([answer(shared)]), "details").text, /1 label-1\n {6}evidence: src\/proof\.ts:5,6\n {4}2 label-2\n {6}evidence: as above\n {4}3 label-3\n {6}evidence: as above$/);
  const nested = shared.map((item) => ({ ...row(`parent-${item.key}`), children: [item, row(`plain-${item.key}`)] }));
  assert.equal(occurrences(write(base([answer(nested, "tree")]), "details").text, "evidence: as above"), 2);
  const near = [1, 2].map((line) => row(`${line}`, { path: "a.ts", line }, { evidence: [{ path: "a.ts", line: 9 }] }));
  assert.equal(occurrences(write(base([answer(near)]), "details").text, "evidence: :9"), 2);
  const other = row("other", undefined, { evidence: [{ path: "src/other.ts", line: 1 }] });
  assert.equal(occurrences(write(base([answer([shared[0]!, other, shared[1]!], "list")]), "details").text, "proof.ts:5,6"), 2);
  const owned = [row("1", { path: "src/proof.ts", line: 5 }, { evidence }), row("2", { path: "src/a.ts", line: 2 }, { evidence })];
  const text = write(base([answer(owned)]), "details").text;
  assert.equal(occurrences(text, "evidence:"), 2);
  assert.match(text, /evidence: :6\n/);
});

test("summary counts rows past the listed bound only when the count is shorter than the rows", () => {
  const tier1 = (count: number, label: string) => Array.from({ length: count }, (_, index) => ({ ...row(`r${index}`), label, tier: 1 }));
  const many = write(base([answer([row("direct"), ...tier1(30, "dependent-with-a-long-name")], "list")]), "summary", { listedItems: 5 });
  assert.deepEqual(many.elided, [{ section: "symbols", rows: 30 }]);
  assert.match(many.text, /\+30 more \(tier 1: 30\): answer\.json symbols/);
  assert.deepEqual(many.printed.map((printed) => printed.key), ["direct"]);
  const one = write(base([answer([row("direct"), ...tier1(5, "x")], "list")]), "summary", { listedItems: 5 });
  assert.deepEqual(one.elided, []);
  assert.equal(one.printed.length, 6);
});

test("a counted line is never longer than the rows it replaces, over generated presentations", () => {
  let counted = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const presentation = generated(seed);
    const summary = write(presentation, "summary", { listedItems: 6 });
    const everything = write(presentation, "summary", { listedItems: Number.MAX_SAFE_INTEGER });
    if (summary.text === everything.text) continue;
    counted++;
    assert.ok(Buffer.byteLength(summary.text) < Buffer.byteLength(everything.text), `seed ${seed}`);
  }
  assert.ok(counted > 20);
});

test("a counted row is counted by what it is in the modes it names, on the section's line, or in the title's when the section prints none", () => {
  const beside = (key: string, as: string, extra: { in?: "summary" } = {}) => row(key, undefined, { counted: { as, ...extra } });
  const rows = [row("a"), beside("b", "dependency"), beside("c", "gap", { in: "summary" }), beside("d", "dependency")];
  const text = (section: Section, mode: "summary" | "details") => { const { text: whole, elided } = write(base([section]), mode); return { text: whole.split("\n").slice(2), elided }; };
  const list = answer(rows, "list");
  assert.deepEqual(text(list, "summary"), { text: ["symbols:", "  label-a", "  +2 dependency, +1 gap: answer.json symbols"], elided: [{ section: "symbols", rows: 3 }] });
  assert.deepEqual(text(list, "details"), { text: ["symbols:", "  label-a", "  label-c", "  +2 dependency: answer.json symbols"], elided: [{ section: "symbols", rows: 2 }] });
  assert.deepEqual(text(answer(rows.slice(1, 2), "list"), "details"), { text: ["symbols: +1 dependency: answer.json symbols"], elided: [{ section: "symbols", rows: 1 }] });
});

test("a count stands under the row or the file it belongs to when the reply prints it, on the section's line otherwise, and the first one names the list", () => {
  const held = (key: string, path: string, extra: Partial<Row> = {}) => row(key, { path, line: 9 }, { counted: { as: "holder" }, ...extra });
  const parts = row("p", { path: "a.ts", line: 1 }, { childrenAreAnswer: true, children: [row("q", undefined, { counted: { as: "call" } }), row("r"), row("s", undefined, { counted: { as: "call" } })] });
  const section = answer([held("x", "b.ts"), parts, held("y", "a.ts"), row("b", { path: "b.ts", line: 2 }, { tier: 1, label: "a dependent the summary leaves out, its label long enough to count" }), held("z", "c.ts")]);
  const text = (options: { listedItems?: number }) => write(base([section]), "summary", options).text.split("\n").slice(2);
  const first = ["symbols:", "  a.ts", "    1 label-p", "      +2 call: answer.json symbols", "      label-r", "    +1 holder"];
  assert.deepEqual(text({}), [...first, "  b.ts", "    2 a dependent the summary leaves out, its label long enough to count", "    +1 holder", "  +1 holder"]);
  assert.deepEqual(text({ listedItems: 1 }), [...first, "  +1 more (tier 1: 1), +2 holder"]);
});

test("the pages of a list count each file's rows with its first entry, and each page the ones after it", () => {
  const held = (path: string) => row(`held-${path}`, { path, line: 9 }, { counted: { as: "holder" } });
  const entry = (key: string, path: string) => row(key, { path, line: 1 });
  const section: Section = { ...answer([entry("1", "a.ts"), entry("2", "a.ts"), held("a.ts"), entry("3", "b.ts"), held("b.ts"), held("c.ts")]), primary: true };
  assert.equal(primaryCount(base([section])), 3);
  const page = (offset: number) => write(base([section]), "details", { page: { offset, limit: 1 } }).text.split("\n").filter((line) => line.includes("+"));
  assert.deepEqual([0, 1, 2].map(page), [["    +1 holder: answer.json symbols", "  +2 more, +2 holder"], ["  +1 more, +1 holder: answer.json symbols"], ["    +1 holder: answer.json symbols"]]);
});

test("a section whose rows are no items of its list says what it counts", () => {
  const rows = Array.from({ length: 9 }, (_, index) => row(`r${index}`, undefined, { label: "a related file with a long name", tier: 1 }));
  assert.match(write(base([{ ...answer(rows, "list"), unit: "related files" }]), "summary", { listedItems: 2 }).text, /\+9 more related files \(tier 1: 9\): answer\.json symbols$/);
});

test("the places that prove a context row are counted in both modes", () => {
  const section: Section = { ...answer([row("a", undefined, { evidence: [{ path: "src/a.ts", line: 1 }, { path: "src/a.ts", line: 2 }] })], "list"), role: "context" };
  for (const mode of ["summary", "details"] as const) assert.match(write(base([section]), mode).text, /\n {2}label-a \(2 places\)$/);
});

test("tier 0 answer rows are never counted away", () => {
  const rows = Array.from({ length: 40 }, (_, index) => row(`r${index}`, undefined, { label: "direct dependent with a long label" }));
  const { elided, printed } = write(base([answer(rows, "list")]), "summary", { listedItems: 3 });
  assert.deepEqual(elided, []);
  assert.equal(printed.length, 40);
});

test("completeness is one line per cause in summary and each cut with its places in details", () => {
  const cut = (reason: Cut["reason"], at: string): Cut => ({ kind: "unresolved-link", at: [at], reason, reach: { kind: "anything" } }) as Cut;
  const cuts = cutSection([cut("callee-unknown" as Cut["reason"], "a.ts:1"), cut("callee-unknown" as Cut["reason"], "b.ts:2"), cut("no-target" as Cut["reason"], "c.ts:3")]);
  const summary = write(base([cuts]), "summary");
  assert.match(summary.text, /\n {2}2 unresolved-link callee-unknown\n {2}unresolved-link no-target$/);
  assert.equal(occurrences(summary.text, "a.ts:1"), 0);
  const details = write(base([cuts]), "details").text;
  for (const place of ["a.ts:1", "b.ts:2", "c.ts:3"]) assert.equal(occurrences(details, place), 1);
});

test("a cause whose cuts stopped at more places than there are cuts states how many in summary", () => {
  const cut = (reason: string, ...at: string[]): Cut => ({ kind: "unresolved-link", at, reason, reach: { kind: "anything" } }) as Cut;
  const cuts = cutSection([cut("hidden-caller", "pet.ts::Pet.id", "a.ts:1 id", "a.ts:9 id", "b.html:2 id"), cut("callee-unknown", "c.ts::Page.load", "c.ts:3")]);
  assert.match(write(base([cuts]), "summary").text, /\n {2}unresolved-link callee-unknown\n {2}unresolved-link hidden-caller at 3 places$/);
});

test("children print in summary only where the family marks them as the answer", () => {
  const children = [row("child")];
  const text = (flag: Partial<Row>) => write(base([answer([row("parent", undefined, { children, ...flag })], "tree")]), "summary").text;
  assert.equal(occurrences(text({}), "label-child"), 0);
  assert.equal(occurrences(text({ childrenAreAnswer: true }), "label-child"), 1);
  assert.equal(occurrences(write(base([answer([row("parent", undefined, { children })], "tree")]), "details").text, "label-child"), 1);
});

test("every row key summary prints is printed by details, over generated presentations", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const presentation = generated(seed);
    const details = new Set(write(presentation, "details").printed.map(({ section, key }) => `${section}\0${key}`));
    for (const { section, key } of write(presentation, "summary", { listedItems: 6 }).printed) assert.ok(details.has(`${section}\0${key}`), `seed ${seed} ${section} ${key}`);
  }
});

test("a numbered row prints its number wherever its file group sits, and a row without one prints none", () => {
  const rows = [row("a", { path: "src/a.ts", line: 1 }), row("b", { path: "src/b.ts", line: 2 }), row("c", { path: "src/a.ts", line: 3 }, { children: [row("child")] })];
  const text = write(base([answer(rows.map((item, number) => ({ ...item, number })))]), "details").text;
  assert.match(text, /^ {2}src\/a\.ts\n {4}0\. 1 label-a\n {4}2\. 3 label-c\n {6}label-child\n {2}src\/b\.ts\n {4}1\. 2 label-b$/m);
  assert.doesNotMatch(write(base([answer(rows)]), "details").text, /\d\. /);
});

test("an evidence place that adds how it was found is printed with it, even when it is the row's own place", () => {
  const own: Place = { path: "src/a.ts", line: 4 };
  const text = write(base([answer([row("a", own, { evidence: [{ ...own, via: "router", confidence: 0.5 }, { path: "src/a.ts", line: 9 }] })])]), "details").text;
  assert.match(text, /evidence: :4 via router confidence 0\.5, :9$/m);
  assert.doesNotMatch(write(base([answer([row("a", own, { evidence: [own] })])]), "details").text, /evidence/);
});

test("a qualifier every row of a section or of a file states is said once, on the title or on the file, and only when that is shorter", () => {
  const typed = { name: "typed" };
  const at = (path: string, line: number, qualifiers: Row["qualifiers"]) => row(`${path}${line}`, { path, line }, { qualifiers: qualifiers! });
  const depth = (value: number) => ({ name: "depth", value: String(value) });
  const text = (rows: readonly Row[], layout: Section["layout"] = "by-file") => write(base([answer(rows, layout)]), "details").text;
  const mixed = text([at("a.ts", 1, [depth(1), typed]), at("a.ts", 2, [depth(1), typed]), at("a.ts", 3, [depth(1), typed]), at("b.ts", 4, [depth(2), typed]), at("b.ts", 5, [depth(3), typed])]);
  assert.match(mixed, /\nsymbols \(each typed\):\n {2}a\.ts \(each depth 1\)\n {4}1 label-a\.ts1\n {4}2 label-a\.ts2\n {4}3 label-a\.ts3\n {2}b\.ts\n {4}4 label-b\.ts4 \(depth 2\)\n {4}5 label-b\.ts5 \(depth 3\)$/);
  assert.match(text([at("a.ts", 1, [typed])]), /\nsymbols:\n {2}a\.ts\n {4}1 label-a\.ts1 \(typed\)$/);
  assert.match(text([at("a.ts", 1, [{ name: "x" }, depth(1)]), at("a.ts", 2, [{ name: "x" }, depth(2)])]), /1 label-a\.ts1 \(x, depth 1\)/);
});

test("a qualifier is shared only when the counted rows and the nested entries state it too", () => {
  const qualified = (key: string, name: string, extra: Partial<Row> = {}) => row(key, undefined, { qualifiers: [{ name }], ...extra });
  const direct = Array.from({ length: 6 }, (_, index) => qualified(`d${index}`, "confirmed"));
  const counted = Array.from({ length: 9 }, (_, index) => qualified(`c${index}`, "a-name-match", { tier: 1 }));
  const summary = write(base([answer([...direct, ...counted], "list")]), "summary", { listedItems: 3 });
  assert.deepEqual(summary.elided, [{ section: "symbols", rows: 9 }]);
  assert.equal(occurrences(summary.text, "(confirmed)"), 6);
  const nested = (name: string): Row[] => direct.map((parent) => ({ ...parent, childrenAreAnswer: true, children: [qualified(`${parent.key}-call`, name, { entry: true })] }));
  assert.equal(occurrences(write(base([answer(nested("other"), "tree")]), "summary").text, "each"), 0);
  assert.equal(occurrences(write(base([answer(nested("confirmed"), "tree")]), "summary").text, "confirmed"), 1);
  const inFile = (held: string) => write(base([answer([...[...direct, qualified("held", held, { counted: { as: "holder" } })].map((item) => ({ ...item, place: { path: "a.ts", line: 1 } })), row("other", { path: "b.ts", line: 1 })])]), "summary").text;
  assert.equal(occurrences(inFile("confirmed"), "each confirmed"), 1);
  assert.equal(occurrences(inFile("a-name-match"), "each"), 0);
});

test("a summary that cannot list a context section whole lists its first rows, whole files first", () => {
  const rows = Array.from({ length: 12 }, (_, index) => row(`r${index}`, { path: `src/file-${index % 2}.ts`, line: index + 1 }));
  const { printed } = write(base([{ ...answer(rows), role: "context" }]), "summary", { listedItems: 6 });
  assert.deepEqual(printed.map(({ key }) => key), ["r0", "r2", "r4", "r6", "r8", "r10"]);
});

test("list and tree continuations follow only the immediately preceding row file and repository", () => {
  for (const layout of ["list", "tree"] as const) for (const mode of ["summary", "details"] as const) {
    const rows = [row("1", { repo: "a", path: "x.ts", line: 1 }, { children: [row("child", { repo: "b", path: "x.ts", line: 2 })], childrenAreAnswer: true }), row("2", { repo: "a", path: "x.ts", line: 3 }), row("3", { repo: "a", path: "x.ts", line: 4 }), row("none"), row("4", { repo: "a", path: "x.ts", line: 5 })];
    const text = write(base([answer(rows, layout)]), mode).text;
    assert.match(text, /a:x\.ts:3 label-2/);
    assert.match(text, /:4 label-3/);
    assert.match(text, /a:x\.ts:5 label-4/);
  }
});

test("a row of a file without a line names the file even right after another row of it", () => {
  const rows = [row("1", { path: "a.ts", line: 1 }), row("2", { path: "a.ts" }), row("3", { path: "a.ts" }, { evidence: [{ path: "a.ts" , via: "import" }] })];
  assert.match(write(base([answer(rows, "list")]), "details").text, /\n {2}a\.ts:1 label-1\n {2}a\.ts label-2\n {2}a\.ts label-3\n {4}evidence: a\.ts via import$/);
});

test("place identity keeps equal coordinates from different revisions and query contexts separate", () => {
  const place = (origin: string) => ({ repo: "api", path: "openapi.yaml", line: 12, origin }) as Place;
  const basePlace = place("base");
  const headPlace = place("head");
  const contextPlace = place("context-S1");
  const livePlace = place("live-V2");
  const rows = [row("change", headPlace, { evidence: [basePlace, headPlace, contextPlace, livePlace] }), row("other", basePlace)];
  const details = write(base([answer(rows)]), "details").text;
  assert.match(details, /@head api:openapi\.yaml/);
  assert.match(details, /@base api:openapi\.yaml:12, @context-S1 api:openapi\.yaml:12, @live-V2 api:openapi\.yaml:12$/m);
  assert.match(details, /^ {2}@base api:openapi\.yaml$/m);
  assert.equal(occurrences(details, "evidence:"), 1);
  const summary = write(base([answer(rows)]), "summary").text;
  assert.match(summary, /3 places/);
});

test("evidence at different columns and a line-only place remain distinct", () => {
  const place = (column?: number) => ({ path: "src/client.ts", line: 15, ...(column === undefined ? {} : { column }) }) as Place;
  const rowWithEvidence = row("call", place(9), { evidence: [place(9), place(11), place()] });
  const summary = write(base([answer([rowWithEvidence])]), "summary").text;
  const details = write(base([answer([rowWithEvidence])]), "details").text;
  assert.match(summary, /2 places/);
  assert.match(details, /15:9 label-call/);
  assert.match(details, /evidence: :15:11,15(?:\n|$)/);
});

test("annotations on a row's own place remain evidence and are not duplicated", () => {
  const place: Place = { path: "src/client.ts", line: 15, column: 9, via: "typed", confidence: 0.7 };
  const render = (evidence: readonly Place[]) => write(base([answer([row("call", place, { evidence })])]), "details").text;
  const implicit = render([]);
  assert.match(implicit, /15:9 label-call/);
  assert.match(implicit, /evidence: :15:9 via typed confidence 0\.7/);
  assert.equal(occurrences(implicit, "via typed"), 1);
  assert.equal(render([place]), implicit);
  assert.match(write(base([answer([row("call", place)])]), "summary").text, /1 place/);
  assert.match(write(base([answer([row("unplaced", undefined, { evidence: [place] })])]), "summary").text, /1 place/);
});

/** Two tiers of answer rows, a second answer section, cuts with their places and a context section. */
function layered(): Presentation {
  const rows = (prefix: string, count: number, extra: Partial<Row> = {}) => Array.from({ length: count }, (_, index) => row(`${prefix}${index}`, undefined, { label: `${prefix}${index} a row that weighs`, ...extra }));
  const cuts = Array.from({ length: 5 }, (_, index) => ({ kind: "unresolved-link", at: [`cut-place-${index}.ts:1`], reason: index < 3 ? "callee-unknown" : "no-target", reach: { kind: "anything" } }) as unknown as Cut);
  return base([
    { ...answer([...rows("deep", 4, { tier: 1 }), ...rows("direct", 4)], "list"), primary: true },
    { ...answer(rows("other", 4), "list"), id: "others", title: "others" },
    cutSection(cuts),
    { ...answer(rows("ctx", 4), "list"), id: "ctx", title: "context", role: "context" },
  ]);
}
const cursor = (next: number, shown: number) => ({ limit: shown, cursor: `c${next}` });
const bytesOf = (text: string) => Buffer.byteLength(text);
/** The text at each bound, from the smallest one that holds an answer to the one that holds it whole. */
function atEveryBound(presentation: Presentation, mode: "summary" | "details", options: Parameters<typeof writeWithin>[3] = {}) {
  const whole = bytesOf(write(presentation, mode, options).text);
  const texts: (Written | undefined)[] = Array.from({ length: whole + 1 }, (_, bound) => writeWithin(presentation, mode, bound, options));
  const first = texts.findIndex((written) => written !== undefined);
  return { whole, first, held: texts.slice(first).map((written) => written!) };
}

test("a bound is filled in role order: direct answer rows, upper tiers, cut places, then context", () => {
  const presentation = layered();
  const { held, first, whole } = atEveryBound(presentation, "details", { continuation: cursor });
  const keys = presentation.sections.flatMap((section) => section.rows.map(({ key }) => key));
  const count = (written: { printed: readonly { key: string }[] }, prefix: string) => keys.filter((key) => key.startsWith(prefix) && written.printed.some((item) => item.key === key)).length;
  const reached = (prefix: string, total: number) => held.findIndex((written) => count(written, prefix) >= total);
  const order = [reached("direct", 4), reached("other", 4), reached("deep", 4), reached("cut", 5), reached("ctx", 4)];
  assert.deepEqual(order, order.toSorted((a, b) => a - b));
  assert.equal(new Set(order).size, 5);
  held.forEach((written, index) => {
    assert.ok(bytesOf(written.text) <= first + index);
    const elided = new Map(written.elided.map(({ section, rows }) => [section, rows]));
    assert.equal(count(written, "direct") + count(written, "deep") + (elided.get("symbols") ?? 0), 8);
    assert.equal(count(written, "cut") + (elided.get("cuts") ?? 0), 5);
    for (const [section, rows] of elided) assert.match(written.text, new RegExp(`\\+${rows} more[^\\n]*: answer\\.json ${section}(?:;|$)`, "m"));
  });
  assert.equal(held.at(-1)!.text, write(presentation, "details").text);
  assert.equal(held.length, whole - first + 1);
});

test("a bound that does not hold the status, the counted causes and one count per section holds no answer", () => {
  const presentation = layered();
  for (const mode of ["summary", "details"] as const) {
    const { first, held } = atEveryBound(presentation, mode);
    assert.equal(writeWithin(presentation, mode, first - 1), undefined);
    const { text } = held[0]!;
    assert.equal(bytesOf(text), first);
    assert.match(text, /^status: complete\nsnapshot: /);
    for (const part of ["+8 more (tier 0: 4, tier 1: 4): answer.json symbols", "+4 more: answer.json others", "+4 more: answer.json ctx", "3 unresolved-link callee-unknown", "2 unresolved-link no-target"]) assert.ok(text.includes(part), part);
  }
});

test("a cut primary list names the cursor and the limit that continue it, and gives the cursor up for a first row it leaves no room for", () => {
  const long = (next: number, shown: number) => ({ limit: shown, cursor: `cursor-${next}-${"x".repeat(40)}` });
  const { held } = atEveryBound(layered(), "summary", { continuation: long });
  const shown = held.map(({ printed }) => printed.filter(({ section }) => section === "symbols").length);
  held.forEach(({ text }, index) => {
    if (text.includes("page.cursor")) assert.ok(text.includes(`: answer.json symbols; page.limit ${shown[index]}, page.cursor cursor-${shown[index]}-`));
  });
  const without = held.findIndex(({ text }, index) => shown[index]! > 0 && text.includes("more (") && !text.includes("page.cursor"));
  const withCursor = held.findIndex(({ text }) => text.includes("page.cursor"));
  assert.ok(without >= 0 && without < withCursor);
  assert.equal(held.some(({ text }) => /answer\.json (?:others|ctx|cuts);/.test(text)), false);
});

test("a bound cuts a tree between its entries, never between an entry and its parts", () => {
  const call = (key: string, children: readonly Row[] = []): Row => row(key, undefined, { entry: true, childrenAreAnswer: true, children: [row(`${key}-part`), ...children] });
  const tree = base([{ ...answer([call("root", [call("one", [call("two")]), call("three")])], "tree"), primary: true }]);
  const { held } = atEveryBound(tree, "summary");
  const printed = new Set(held.map((written) => written.printed.map(({ key }) => key).join(" ")));
  assert.deepEqual([...printed], ["", "root root-part", "root root-part one one-part", "root root-part one one-part two two-part", "root root-part one one-part two two-part three three-part"]);
  assert.match(held.find(({ printed: rows }) => rows.length === 2)!.text, /\n {2}label-root\n {4}label-root-part\n {2}\+3 more: answer\.json symbols$/);
});

/** The sum of the counts a text states in a section. */
const statedCount = (text: string, title: string): number => [...(text.split(new RegExp(`^${title}\\b`, "m"))[1] ?? "").split(/\n\S/)[0]!.matchAll(/\+(\d+) /g)].reduce((sum, [, count]) => sum + Number(count), 0);

test("over generated presentations every bound holds the text, counts what it leaves out and gives the same bytes twice", () => {
  for (let seed = 1; seed <= 6; seed++) for (const mode of ["summary", "details"] as const) {
    const presentation = generated(seed);
    const whole = bytesOf(write(presentation, mode).text);
    for (let bound = 200; bound < whole; bound += 311) {
      const written = writeWithin(presentation, mode, bound, { continuation: cursor });
      if (written === undefined) continue;
      assert.ok(bytesOf(written.text) <= bound);
      assert.equal(writeWithin(structuredClone(presentation), mode, bound, { continuation: cursor })!.text, written.text);
      for (const section of presentation.sections) {
        const printed: ReadonlySet<string> = new Set(written.printed.filter((item) => item.section === section.id).map(({ key }) => key));
        assert.equal(section.rows.filter(({ key }) => printed.has(key)).length + (written.elided.find((item) => item.section === section.id)?.rows ?? 0), section.rows.length, `seed ${seed} ${mode} ${bound} ${section.id}`);
        assert.equal(statedCount(written.text, section.title), written.elided.find((item) => item.section === section.id)?.rows ?? 0, `seed ${seed} ${mode} ${bound} ${section.id}\n${written.text}`);
      }
    }
  }
});

/** Every page of the primary section, following each cursor the text prints. */
function pages(presentation: Presentation, mode: "summary" | "details", limit: number, bound?: number): Written[] {
  const continuation = (next: number) => ({ limit, cursor: `c${next}` });
  const written: Written[] = [];
  const from = (offset: number): void => {
    const options = { page: { offset, limit }, continuation };
    const page = bound === undefined ? write(presentation, mode, options) : writeWithin(presentation, mode, bound, options)!;
    written.push(page);
    const next = /; page\.limit \d+, page\.cursor c(\d+)$/m.exec(page.text)?.[1];
    if (next !== undefined) from(Number(next));
  };
  from(0);
  return written;
}

test("the pages of the primary section print each entry once, tier by tier and file by file, and state their position", () => {
  const nested = (key: string, children: readonly Row[] = []): Row => row(key, { path: "src/a.ts", line: 1 }, { entry: true, childrenAreAnswer: true, children: [row(`${key}-part`), ...children] });
  const rows = [
    { ...nested("a", [nested("a1", [nested("a2")]), nested("a3")]), entry: undefined as never },
    row("far", { path: "src/a.ts", line: 9 }, { tier: 1 }),
    row("b", { path: "src/b.ts", line: 2 }),
    row("c", { path: "src/a.ts", line: 3 }),
  ];
  const presentation = base([{ ...answer(rows), primary: true }, { ...answer([row("ctx")], "list"), id: "ctx", title: "context", role: "context" }]);
  assert.equal(primaryCount(presentation), 7);
  for (const mode of ["summary", "details"] as const) for (const limit of [1, 2, 3, 6, 7, 9]) {
    const written = pages(presentation, mode, limit);
    assert.equal(written.length, Math.ceil(7 / limit));
    const order = ["a", "a1", "a2", "a3", "c", "b", "far"];
    const entries = written.map(({ printed }) => printed.filter(({ section, key }) => section === "symbols" && !key.endsWith("-part")).map(({ key }) => key));
    assert.deepEqual(entries.map((page) => page.toSorted()), written.map((_, index) => order.slice(index * limit, (index + 1) * limit).toSorted()));
    written.forEach(({ text, printed }, index) => {
      const to = Math.min(7, (index + 1) * limit);
      assert.match(text, new RegExp(`^symbols, rows ${index * limit + 1}-${to} of 7`, "m"));
      assert.equal(text.includes(`+${7 - to} more`), to < 7);
      assert.equal(printed.filter(({ section }) => section === "ctx").length, index === 0 ? 1 : 0);
    });
  }
});

test("a primary list of several sections is paged and bounded as one: every entry once, in order, whatever page or bound cuts it", () => {
  const rows = (prefix: string, count: number, tier: number) => Array.from({ length: count }, (_, index) => row(`${prefix}${index}`, { path: `src/${prefix}.ts`, line: index + 1 }, { tier, ...(prefix === "use" ? { label: `${prefix}${index} ${"x".repeat(80)}` } : {}) }));
  const presentation = base([{ ...answer(rows("use", 8, 0)), primary: true }, { ...answer(rows("other", 3, 0)), id: "others", title: "others" }, { ...answer(rows("deep", 5, 2)), primary: true, title: "further" }]);
  const order = [...rows("use", 8, 0), ...rows("deep", 5, 2)].map(({ key }) => key);
  const listed = ({ printed }: Written) => printed.filter(({ section }) => section === "symbols").map(({ key }) => key);
  assert.equal(primaryCount(presentation), order.length);
  for (const mode of ["summary", "details"] as const) {
    for (const limit of [1, 3, 8, 9, 13]) {
      const written = pages(presentation, mode, limit);
      assert.deepEqual(written.map(listed), Array.from({ length: Math.ceil(order.length / limit) }, (_, index) => order.slice(index * limit, (index + 1) * limit)), `limit ${limit}`);
      assert.equal(written.at(-1)!.text.includes("page.cursor"), false);
    }
    const held = [{ listedItems: 3 }, { page: { offset: 0, limit: 10 } }].flatMap((options) => atEveryBound(presentation, mode, { ...options, continuation: cursor }).held);
    const stops = new Set(held.map((written) => {
      const shown = listed(written);
      assert.deepEqual(shown, order.slice(0, shown.length), "no row of the second section before the first one ends");
      const named = /page\.cursor c(\d+)$/m.exec(written.text)?.[1];
      if (named !== undefined) assert.equal(Number(named), shown.length);
      return named;
    }));
    const at = [...stops].filter((stop) => stop !== undefined).map((stop) => Math.sign(Number(stop) - 8));
    assert.deepEqual([...new Set(at)].toSorted((a, b) => a - b), [-1, 0, 1], "a cursor continues inside each section and at the start of the second");
  }
});

test("a page does not run into a section the mode counts, and its cursor starts there", () => {
  const rows = (prefix: string, count: number, tier: number) => Array.from({ length: count }, (_, index) => row(`${prefix}${index}`, undefined, { tier }));
  const presentation = base([{ ...answer(rows("use", 4, 0), "list"), primary: true }, { ...answer(rows("deep", 6, 1), "list"), primary: true, title: "further" }]);
  const page = (offset: number, listedItems: number) => write(presentation, "details", { page: { offset, limit: 8 }, listedItems, continuation: (next) => ({ limit: 8, cursor: `c${next}` }) }).text.split("\n").slice(2);
  assert.deepEqual(page(0, 5), ["symbols, rows 1-4 of 4:", ...[0, 1, 2, 3].map((index) => `  label-use${index}`), "further, rows 0 of 6:", "  +6 more (tier 1: 6): answer.json symbols; page.limit 8, page.cursor c4"]);
  assert.deepEqual(page(4, 5), ["+4 more: answer.json symbols", "further, rows 1-6 of 6:", ...[0, 1, 2, 3, 4, 5].map((index) => `  label-deep${index}`)]);
  assert.equal(page(0, 6).at(-1), "  +2 more (tier 1: 2): answer.json symbols; page.limit 8, page.cursor c8");
});

test("under a bound the paged list is filled before the answer sections written above it", () => {
  const rows = (prefix: string) => Array.from({ length: 30 }, (_, index) => row(`${prefix}${index}`, undefined, { label: `${prefix}${index} a row that weighs` }));
  const presentation = base([{ ...answer(rows("other"), "list"), id: "others", title: "others" }, { ...answer(rows("main"), "list"), primary: true }]);
  const { text, printed } = writeWithin(presentation, "details", 400, { page: { offset: 0, limit: 25 }, continuation: cursor })!;
  const shown = printed.filter(({ section }) => section === "symbols").length;
  assert.ok(shown > 3, text);
  assert.match(text, new RegExp(`rows 1-${shown} of 30:`));
  assert.match(text, new RegExp(`page\\.cursor c${shown}$`, "m"));
});

test("a section of more lines than a call takes arguments is written whole", () => {
  const rows = Array.from({ length: 200_000 }, (_, index) => row(`${index}`));
  for (const layout of ["list", "by-file"] as const) assert.equal(write(base([answer([row("parent", { path: "a.ts", line: 1 }, { children: rows })], layout)]), "details").printed.length, 200_001);
});

test("a bound inside a page leaves the rest of the page to the next one", () => {
  const presentation = layered();
  const symbols = ({ printed }: Written) => printed.filter(({ section }) => section === "symbols").map(({ key }) => key);
  const { held, first } = atEveryBound(presentation, "details", { page: { offset: 0, limit: 5 }, continuation: cursor });
  const bound = first + held.findIndex((written) => symbols(written).length === 3);
  const written = pages(presentation, "details", 5, bound);
  for (const { text } of written) assert.ok(bytesOf(text) <= bound);
  const entries = written.map(symbols);
  assert.equal(entries[0]!.length, 3);
  const order = ["direct0", "direct1", "direct2", "direct3", "deep0", "deep1", "deep2", "deep3"];
  let offset = 0;
  for (const page of entries) assert.deepEqual(page.toSorted(), order.slice(offset, offset += page.length).toSorted());
  assert.equal(offset, order.length);
});

test("a page of an empty list says so, and a presentation without a list to page is written as it is", () => {
  const paged = (section: Section) => write(base([section]), "summary", { page: { offset: 0, limit: 5 } }).text;
  assert.match(paged({ ...answer([]), primary: true }), /\nsymbols, rows 0 of 0:$/);
  assert.equal(primaryCount(base([answer([row("a")])])), undefined);
  assert.equal(paged(answer([row("a")])), write(base([answer([row("a")])]), "summary").text);
});

const named = (key: string, names: string, place: Place, extra: Partial<Row> = {}) => row(key, place, { label: `call ${names}`, signature: { text: `${names}(${key})`, names, label: `call ${names}(${key})` }, ...extra });
const signedIn = (sections: readonly Section[], mode: "summary" | "details", options = {}) => [...write(base(sections), mode, options).text.matchAll(/call \w+\((\w)\)/g)].map((match) => match[1]).toSorted();

test("details prints a signature where a row has one, and summary only for declarations asked for or names one file holds twice", () => {
  const rows = [
    named("a", "save", { path: "src/a.ts", line: 1 }),
    named("b", "save", { path: "src/a.ts", line: 9 }),
    named("c", "load", { path: "src/a.ts", line: 20 }, { childrenAreAnswer: true, children: [named("d", "find", { path: "src/b.ts", line: 2 }, { entry: true })] }),
    named("e", "save", { path: "src/b.ts", line: 5 }),
    named("f", "find", { path: "src/b.ts", line: 7 }),
    row("g", { path: "src/a.ts", line: 30 }),
  ];
  for (const layout of ["by-file", "list", "tree"] as const) {
    assert.deepEqual(signedIn([answer(rows, layout)], "summary"), ["a", "b", "d", "f"], layout);
    assert.deepEqual(signedIn([answer(rows, layout)], "details"), ["a", "b", "c", "d", "e", "f"], layout);
    assert.deepEqual(signedIn([{ ...answer(rows, layout), signatures: "always" }], "summary"), ["a", "b", "c", "d", "e", "f"], layout);
  }
});

test("a reply states the signature of a declaration once, at the first row it prints of it, and an overload at every row", () => {
  const load = () => named("a", "load", { path: "src/a.ts", line: 20 });
  const overloads = () => [named("b", "save", { path: "src/a.ts", line: 1 }), named("c", "save", { path: "src/a.ts", line: 9 })];
  const seeds = (rows: readonly Row[]): Section => ({ ...answer(rows), id: "seeds", title: "seeds", role: "context" });
  assert.deepEqual(signedIn([answer([load(), load(), ...overloads()]), seeds([load(), ...overloads()])], "details"), ["a", "b", "b", "c", "c"]);
  const page = { offset: 0, limit: 1 };
  assert.deepEqual(signedIn([{ ...answer([row("z", { path: "src/z.ts", line: 1 }), load()]), primary: true }, seeds([load()])], "details", { page }), ["a"], "the page leaves the first row out");
  const short = { ...answer([load(), ...overloads()]), signatures: "short-list" as const };
  assert.deepEqual(signedIn([short], "details", { listedItems: 3 }), ["a", "b", "c"]);
  assert.deepEqual(signedIn([short], "details", { listedItems: 2 }), ["b", "c"], "a longer list only tells overloads apart");
  assert.deepEqual(signedIn([{ ...answer(overloads()), primary: true }], "summary", { page }), ["b"], "the other overload is on the next page");
});
