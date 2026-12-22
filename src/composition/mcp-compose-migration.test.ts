import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { canonicalJson } from "../core/domain/shared/canonical-json.ts";
import { composeFull, renderComposition } from "../mcp/render-composition.ts";
import { present } from "../mcp/presentation/families/compose.ts";
import { assertDeterministic, assertRowsResolve, assertSummaryWithinDetails, countedTokens, tokensOf, withFullPlaces } from "../mcp/presentation/migration.testing.ts";
import { write } from "../mcp/presentation/writer.ts";
import type { Row } from "../mcp/presentation/model.ts";
import { composeFixture, composeSharedFixture, composeLineOnlyFixture, composeSupportFixture, composeAttributionFixture, composeImporterCutFixture, composeEmptyUsesFixture, composeContextFixture, composeManyContextFixture, composeLegacyOverlapFixture, composeSpanFixture, composeWideFixture, LEGACY, LEGACY_OVERLAP, WIDE_LEGACY } from "./mcp-compose-migration.fixtures.testing.ts";
import { plainText } from "../mcp/presentation/file-names.ts";

const clean = (text: string) => text.replace(/@(?:V|Q)\d+ /g, "").replace(/\b(?:shop|api|web):(?=\S)/g, "").replace(/(\/[\w/{}-]+)[;:]/g, "$1");
const stated = (text: string): Set<string> => {
  const normalized = clean(text);
  const found = tokensOf(normalized);
  let file: string | undefined;
  for (const line of normalized.split("\n")) {
    if (!line.startsWith(" ")) file = undefined;
    const header = /^  (\S+\.[A-Za-z0-9]+)$/.exec(line);
    if (header !== null) file = header[1];
    const evidence = /^\s+evidence: (.*)$/.exec(line);
    if (evidence === null) continue;
    for (const item of evidence[1]!.split(", ")) {
      const continuation = /^:(\d+(?:-\d+)?)/.exec(item);
      if (continuation !== null && file !== undefined) found.add(`place ${file}:${continuation[1]}`);
      const absolute = /^(\S+:\d+(?:-\d+)?)/.exec(item);
      if (absolute !== null) found.add(`place ${absolute[1]}`);
    }
  }
  return found;
};
const identity = (token: string): string => {
  if (["entry unknown (owners nest)", "entry unknown (unnamed)", "confidence 1"].includes(token)) return "";
  return token.replace(/^(entry (?:http-route|listener|job) .*?)(?:,? handler |;| \((?:Q\d|depth )|$).*/, "$1").replace(/^(place .*:(\d+))-\2$/, "$1").replace(/[,;:]$/, "");
};

for (const [name, fact, legacy] of [["overlap", composeFixture, LEGACY], ["targeted-overlap", composeLegacyOverlapFixture, LEGACY_OVERLAP], ["cross-family", composeWideFixture, WIDE_LEGACY]] as const) {
  test(`${name}: compose preserves legacy identities and summary is a subset of details`, () => {
    const presentation = present(fact);
    const counted = countedTokens(presentation);
    const details = new Set([...stated(withFullPlaces(write(presentation, "details").text))].map(identity));
    for (const mode of ["summary", "details"] as const) {
      const actual = new Set([...stated(withFullPlaces(write(presentation, mode).text))].map(identity));
      const missing = legacy[mode].map(identity).filter(token => token !== "" && !actual.has(token) && !counted.has(token) && !(mode === "summary" && token.startsWith("via ") && details.has(token)));
      assert.deepEqual(missing, [], `${mode}: legacy identities missing`);
    }
    assertSummaryWithinDetails(presentation);
    assertDeterministic(() => present(fact));
  });
}

const storedFull = JSON.parse(readFileSync(new URL("../../docs/evaluations/mcp-composition/runs/2026-11-05-integrated/outputs/handler-outline/composed/full.json", import.meta.url), "utf8")).structured as ReturnType<typeof composeFull>;

for (const [name, fact] of [["stored", storedFull], ["overlap", composeFixture], ["cross-family", composeWideFixture], ["targeted-overlap", composeLegacyOverlapFixture], ["shared-support", composeSupportFixture], ["span-aliases", composeSpanFixture], ["attribution", composeAttributionFixture], ["importer-cuts", composeImporterCutFixture], ["empty-uses", composeEmptyUsesFixture]] as const) test(`${name}: compose rows resolve to their semantic graph entries`, () => {
  const presentation = present(fact);
  const { graph, coverage } = JSON.parse(JSON.stringify(composeFull(fact))) as ReturnType<typeof composeFull>;
  const without = (item: object, ...fields: string[]) => Object.fromEntries(Object.entries(item).filter(([field]) => !fields.includes(field)));
  const tables = new Map<string, Set<string>>([
    ["graph.sources", new Set(graph.sources.map(item => canonicalJson(without(item, "id", "requestIndex"))))],
    ["graph.snapshots", new Set(graph.snapshots.map(item => canonicalJson([item.value, item.identity])))],
    ["graph.reads", new Set(graph.reads.map(item => canonicalJson(without(item, "id"))))],
    ["graph.entities", new Set(graph.entities.map(item => canonicalJson(without(item, "id"))))],
    ["graph.anchors", new Set(graph.anchors.map(item => canonicalJson(without(item, "id"))))],
    ["graph.parts", new Set(graph.parts.map(item => canonicalJson(without(item, "id"))))],
    ["graph.relations", new Set(graph.relations.map(item => canonicalJson(without(item, "id"))))],
    ["graph.connections", new Set(graph.connections.map(item => canonicalJson(without(item, "id"))))],
    ["coverage.issues", new Set(coverage.issues.map(item => canonicalJson(item)))],
  ]);
  const sourceByKey = new Map(graph.sources.map(item => [canonicalJson(without(item, "id", "requestIndex")), item]));
  const partByKey = new Map(graph.parts.map(item => [canonicalJson(without(item, "id")), item]));
  const relationByKey = new Map(graph.relations.map(item => [canonicalJson(without(item, "id")), item]));
  const readByKey = new Map(graph.reads.map(item => [canonicalJson(without(item, "id")), item]));
  const hasChild = (section: string, key: string): boolean => {
    if (section === "graph.sources") {
      let value: unknown;
      try { value = JSON.parse(key); } catch { return false; }
      if (!Array.isArray(value) || typeof value[0] !== "string") return false;
      const source = sourceByKey.get(value[0]);
      const delivery = source === undefined ? undefined : fact.delivery?.find(item => item.source === source.id);
      if (delivery === undefined) return false;
      if (value[1] === "roots") return (delivery.repositoryRoots?.length ?? 0) > 0;
      if (value[1] === "root") return (delivery.repositoryRoots ?? []).some(item => canonicalJson(item) === canonicalJson(value[2]));
      if (value[1] === "live") return canonicalJson(delivery.live) === canonicalJson(value[2]);
      if (value[1] === "workspace-live") return (delivery.workspaceLive ?? []).some(item => canonicalJson(item) === canonicalJson(value[2]));
      if (value[1] === "freshness") return (delivery.freshness ?? []).some(item => canonicalJson(item) === canonicalJson(value[2]));
      if (value[1] === "resolution") return (delivery.resolution ?? []).some(item => canonicalJson(item) === canonicalJson(value[2]));
      return false;
    }
    if (section === "graph.parts") {
      const split = key.indexOf("\0");
      if (split < 0) return false;
      const parent = partByKey.get(key.slice(0, split));
      if (parent === undefined) return false;
      const child = key.slice(split + 1);
      if (child.endsWith("\0via")) return parent.kind === "symbol-reach" && parent.via !== undefined;
      if (child.endsWith("\0target")) return parent.kind === "file-dependency" && graph.files.some(file => file.id === parent.to);
      let value: unknown;
      try { value = JSON.parse(child); } catch { return false; }
      if (!Array.isArray(value)) return false;
      const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
      if (parent.kind === "file-dependency" && value[1] === "target") return graph.files.some(file => file.id === parent.to);
      if (parent.kind === "decision") return parent.options.some(option => same(option, value[1]));
      if (parent.kind === "module-reach" && value[1] === "via") return same(parent.via, value[2]);
      if (parent.kind === "inherited-gap") return parent.gap.callers.some(caller => same(caller, value[1]));
      if (parent.kind === "trace-step") {
        if (value[1] === "external") return (parent.external ?? []).some(item => same(item, value[2]));
        if (value[1] === "effect") return (parent.effects ?? []).some(item => same(item, value[2]));
        if (value[1] === "unresolved") return (parent.unresolvedEffects ?? []).some(item => same(item, value[2]));
        if (value[1] === "leaves") return same(parent.leaves, value[2]);
        if (value[1] === "dispatch") return same(parent.alternatives, value[2]);
      }
      if (parent.kind === "workspace-link" && value[1] === "issued") return (parent.link.issuedAt ?? []).some(item => same(item, value[2]));
      if (parent.kind === "unlinked-call-site" && value[1] === "issued") return (parent.site.issuedAt ?? []).some(item => same(item, value[2]));
      if (parent.kind === "consequence-use" || parent.kind === "consequence-producer") {
        if (value[1] === "hop") return parent.chain.some(item => same(item, value[2]));
        if (value[1] === "guard") return parent.kind === "consequence-use" && parent.verdict.kind === "admits" && parent.verdict.guards.some(item => same(item, value[2]));
        if (value[1] === "witness") return parent.kind === "consequence-producer" && parent.verdict.kind === "incompatible" && same(parent.verdict.witness, value[2]);
        if (value[1] === "condition") return parent.kind === "consequence-producer" && parent.verdict.kind === "incompatible" && parent.verdict.witness.conditions.some(item => same(item, value[2]));
        if (value[1] === "call") {
          const call = parent.link.call;
          const file = graph.files.find(item => item.id === call.file);
          if (file === undefined) return false;
          const origin = file.origin.kind === "snapshot" ? file.origin.snapshot : file.origin.read;
          return value[3] === call.symbol && same(value[2], { repo: file.repo, path: file.path, ...((value[2] as { origin?: string }).origin === undefined ? {} : { origin }), line: call.line, ...(call.endLine === undefined ? {} : { endLine: call.endLine }) });
        }
      }
      if (parent.kind === "entrypoint" && value[1] === "evidence") return graph.evidence.some(item => item.id === value[2]) && (parent.evidence.includes(value[2]) || (parent.entry.kind === "http-route" && parent.entry.basePath.evidence.includes(value[2])));
      if (parent.kind === "entrypoint" && value[1] === "claim") return value[2] === "route" ? canonicalJson(parent.evidence) === canonicalJson(value[3]) : value[2] === "basePath" && parent.entry.kind === "http-route" && canonicalJson(parent.entry.basePath.evidence) === canonicalJson(value[3]);
      if (parent.kind === "entrypoint" && parent.entry.kind === "ui-route") {
        const guards = [...parent.entry.guards, ...(parent.entry.resolvers ?? []), ...(parent.entry.exitGuards ?? [])];
        return guards.some(guard => canonicalJson(guard) === canonicalJson(value[3]));
      }
      if (parent.kind === "entrypoint-reach" && parent.kindName === "unknown") return parent.observations.some(observation => observation.reason === value[1]);
      return false;
    }
    if (section === "graph.entities") {
      let value: unknown;
      try { value = JSON.parse(key); } catch { return false; }
      if (!Array.isArray(value) || typeof value[0] !== "string") return false;
      const entity = entityByKey.get(value[0]);
      if (value[1] === "evidence") return entity?.kind === "entrypoint" && graph.evidence.some(item => item.id === value[2]) && entity.parts.some(id => {
        const part = graph.parts.find(item => item.id === id);
        return part?.kind === "entrypoint" && (part.evidence.includes(value[2]) || (part.entry.kind === "http-route" && part.entry.basePath.evidence.includes(value[2])));
      });
      if (value[1] !== "anchors" || !Array.isArray(value[3]) || entity?.kind !== "declaration") return false;
      return value[3].every(symbol => entity.anchors.some(id => {
        const anchor = graph.anchors.find(item => item.id === id);
        const file = graph.files.find(item => item.id === anchor?.file);
        if (anchor === undefined || file === undefined || anchor.symbol !== symbol) return false;
        const origin = file.origin.kind === "snapshot" ? file.origin.snapshot : file.origin.read;
        return canonicalJson(value[2]) === canonicalJson({ repo: file.repo, path: file.path, ...((value[2] as { origin?: string }).origin === undefined ? {} : { origin }), line: anchor.line, ...(anchor.endLine === undefined ? {} : { endLine: anchor.endLine }) });
      }));
    }
    if (section === "graph.relations") {
      let value: unknown;
      try { value = JSON.parse(key); } catch { return false; }
      if (!Array.isArray(value) || typeof value[0] !== "string") return false;
      const parent = relationByKey.get(value[0]);
      if (parent === undefined) return false;
      if (value[1] === "target") return ["file-import", "file-use", "unresolved-file-name", "module-dependence"].includes(parent.value.kind);
      if (value[1] === "site") return parent.attestations.flatMap(item => item.locations ?? []).some(location => {
        const file = graph.files.find(item => item.id === location.file);
        if (file === undefined) return false;
        const origin = file.origin.kind === "snapshot" ? file.origin.snapshot : file.origin.read;
        return canonicalJson(value[2]) === canonicalJson({ repo: file.repo, path: file.path, ...((value[2] as { origin?: string }).origin === undefined ? {} : { origin }), line: location.line, ...(location.column === undefined ? {} : { column: location.column }), ...(location.endLine === undefined ? {} : { endLine: location.endLine }) });
      });
      return parent.attestations.some(attestation => canonicalJson(attestation) === canonicalJson(value[1]));
    }
    if (section === "graph.reads") {
      const split = key.indexOf("\0");
      if (split < 0) return false;
      const read = readByKey.get(key.slice(0, split));
      if (read === undefined) return false;
      const suffix = key.slice(split + 1).split("\0");
      if (suffix[0] === "context") return ["trust", "scope", "producer", "schema"].includes(suffix[1] ?? "");
      if (read.analysis.status !== "partial" || read.analysis.cuts === undefined) return false;
      const cutKey = suffix;
      return cutKey[0] === "cut" && read.analysis.cuts.some(cut => cut.kind === cutKey[1] && cut.reason === cutKey[2] && cut.at.join("\u0001") === cutKey[5]);
    }
    return false;
  };
  const entityByKey = new Map(graph.entities.map(item => [canonicalJson(without(item, "id")), item]));
  const anchorByKey = new Map(graph.anchors.map(item => [canonicalJson(without(item, "id")), item]));
  const grouped = new Set<string>();
  const validateSubject = (row: Row, entity: (typeof graph.entities)[number] | undefined, anchor: (typeof graph.anchors)[number] | undefined) => {
    for (const child of row.children ?? []) {
      const part = partByKey.get(child.key);
      if (part === undefined && entity !== undefined && hasChild("graph.entities", child.key)) continue;
      const own = partByKey.get(child.key.split("\0")[0]!);
      if (part === undefined && own !== undefined && entity?.kind === "entrypoint" && entity.parts.includes(own.id) && hasChild("graph.parts", child.key)) {
        grouped.add(child.key.split("\0")[0]!);
        continue;
      }
      assert.ok(part, "grouped observation exists in graph.parts");
      const place = "anchor" in part ? part.anchor : "handler" in part ? part.handler : undefined;
      const bound = place === undefined ? undefined : graph.bindings.find(item => item.anchor === place)?.binding;
      const belongs = entity !== undefined ? (entity.kind === "entrypoint" ? entity.parts.includes(part.id) : entity.declarations.includes(part.id) || (bound?.status === "resolved" && bound.entity === entity.id)) : anchor !== undefined && place === anchor.id;
      assert.equal(belongs, true, "observation belongs to its subject or unbound anchor");
      grouped.add(child.key);
    }
  };
  for (const section of presentation.sections.filter(item => item.id === "graph.entities" || item.id === "graph.anchors")) {
    for (const row of section.rows) validateSubject(row, entityByKey.get(row.key), anchorByKey.get(row.key));
  }
  const connectionByKey = new Map(graph.connections.map(item => [canonicalJson(without(item, "id")), item]));
  for (const section of presentation.sections.filter(item => item.id === "graph.relations" || item.id === "graph.connections")) {
    for (const row of section.rows) {
      const relation = relationByKey.get(row.key);
      const connection = connectionByKey.get(row.key);
      for (const child of row.children ?? []) {
        const part = partByKey.get(child.key);
        if (part !== undefined) {
          assert.ok(relation?.attestations.some(attestation => attestation.parts.includes(part.id)) || connection?.parts.includes(part.id), "observation is supported by its relation or connection");
          grouped.add(child.key);
          continue;
        }
        const entity = entityByKey.get(child.key);
        if (entity === undefined || relation === undefined) continue;
        const value = relation.value;
        const endpoints = value.kind === "serves-entrypoint" ? [value.entrypoint, value.handler] : value.kind === "symbol-dependence" ? [value.from, value.to] : value.kind === "workspace-match" ? [value.to.handler] : [];
        assert.ok(endpoints.includes(entity.id), "nested subject is an endpoint of its relation");
        grouped.add(child.key);
        validateSubject(child, entity, undefined);
      }
    }
  }
  const groupedRelations = new Set<string>();
  for (const section of presentation.sections.filter(item => item.id === "graph.connections")) for (const row of section.rows) {
    const relation = relationByKey.get(row.key);
    if (relation === undefined) continue;
    const connections = (row.children ?? []).flatMap(child => { const connection = connectionByKey.get(child.key); return connection === undefined ? [] : [connection]; });
    assert.ok(connections.length > 1 && connections.every(connection => connection.rule === "shared-support" && connection.relations.includes(relation.id)));
    groupedRelations.add(row.key);
  }
  const resolves = (section: string, key: string) => (section === "graph.entities" && partByKey.get(key)?.kind === "outline-file") || tables.get(section)?.has(key) === true || hasChild(section, key) || (section === "graph.connections" && (groupedRelations.has(key) || [...groupedRelations].some(parent => key.startsWith(`[${JSON.stringify(parent)},`) && hasChild("graph.relations", key)))) || (["graph.entities", "graph.anchors", "graph.relations", "graph.connections"].includes(section) && (grouped.has(key) || (grouped.has(key.split("\0")[0]!) && hasChild("graph.parts", key)) || hasChild("graph.entities", key)));
  assertRowsResolve(presentation, resolves);
});

test("every observation, relation and connection has its row in details or is counted as the statement of one source", () => {
  for (const [name, fact] of Object.entries({ composeFixture, composeWideFixture, composeLegacyOverlapFixture, composeSharedFixture, composeSupportFixture, composeSpanFixture, composeContextFixture, composeAttributionFixture, composeImporterCutFixture, composeEmptyUsesFixture })) {
    const { text, printed } = write(present(fact), "details");
    const keys = new Set(printed.map(({ key }) => key));
    const { graph } = fact;
    const spans = new Set(graph.parts.flatMap(part => { const anchor = part.kind === "trace-step" ? graph.anchors.find(({ id }) => id === part.anchor)! : undefined; return anchor === undefined ? [] : [`${anchor.file}:${anchor.line}-${anchor.endLine ?? anchor.line}`]; }));
    for (const { id, ...part } of graph.parts) {
      if (part.kind === "walk-cost" || part.kind === "file-dependency" || part.kind === "entrypoint" || (part.kind === "outline-declaration" && part.uses === undefined)) continue;
      if (part.kind === "impact-context" && part.mergeBase === undefined) continue;
      if (part.kind === "reading-range" && spans.has(`${part.file}:${part.start}-${part.end}`)) {
        assert.ok(!keys.has(canonicalJson(part)) && /reading plan \d+ lines, (?:the|\d+ of \d+ ranges the) spans of its steps/.test(text), `${name}: the span of a step says its range`);
        continue;
      }
      assert.ok(keys.has(canonicalJson(part)), `${name}: ${part.kind} ${id} has no row`);
    }
    const counted = (kind: string) => Number(new RegExp(`^of one source, stated in its rows: .*?(\\d+) ${kind}`, "m").exec(text)?.[1] ?? 0);
    const rows = (letter: string) => new Set([...text.matchAll(new RegExp(`^ +(?:\\S+ )*?${letter}(\\d+) (?!missing)`, "gm"))].map(match => match[1]));
    const defined = (letter: string, total: number) => Array.from({ length: total }, (_, index) => `${index + 1}`).filter(number => rows(letter).has(number)).length;
    assert.equal(defined("L", graph.relations.length) + counted("relations"), graph.relations.length, `${name}: relations\n${text}`);
    assert.equal(defined("C", graph.connections.length) + counted("connections"), graph.connections.length, `${name}: connections\n${text}`);
  }
});

test("shared call-place evidence is stated once and both observations reference it", () => {
  const graph = composeSharedFixture.graph;
  const shared = graph.relations.find(relation => relation.value.kind === "shares-evidence" && relation.value.parts.some(id => graph.parts.find(part => part.id === id)?.kind === "trace-step") && relation.value.parts.some(id => graph.parts.find(part => part.id === id)?.kind === "workspace-link"));
  assert.ok(shared && shared.value.kind === "shares-evidence");
  const evidenceId = shared.value.evidence;
  const evidence = graph.evidence.find(item => item.id === evidenceId)!;
  const model = present(composeSharedFixture);
  const rows = model.sections.flatMap(section => {
    const visit = (items: typeof section.rows): typeof section.rows => items.flatMap(row => [row, ...visit(row.children ?? [])]);
    return visit(section.rows);
  });
  const placed = rows.filter(row => row.place?.repo === evidence.repo && row.place.path === evidence.value.path && row.place.line === evidence.value.line && row.place.column === evidence.value.column);
  assert.equal(placed.length, 1);
  const label = `L${graph.relations.indexOf(shared) + 1}`;
  const references = rows.filter(row => row.label.includes(label));
  assert.ok(references.length >= 2);
});

test("a line-only coincidence is not rendered as shared call-place evidence", () => {
  const graph = composeLineOnlyFixture.graph;
  const shared = graph.relations.filter(relation => relation.value.kind === "shares-evidence").some(relation => relation.value.kind === "shares-evidence" && relation.value.parts.some(id => graph.parts.find(part => part.id === id)?.kind === "trace-step") && relation.value.parts.some(id => graph.parts.find(part => part.id === id)?.kind === "workspace-link"));
  assert.equal(shared, false);
  const rows = present(composeLineOnlyFixture).sections.flatMap(section => {
    const visit = (items: typeof section.rows): typeof section.rows => items.flatMap(row => [row, ...visit(row.children ?? [])]);
    return visit(section.rows);
  });
  const effect = rows.find(row => row.label.includes("GET /a"));
  assert.ok(effect?.place);
  assert.equal(effect.place.line, 34);
  assert.doesNotMatch(plainText(effect.label), / at L\d+/);
});

test("shared support connections compact one relation without claiming transitive compatibility", () => {
  const graph = composeSupportFixture.graph;
  const relation = graph.relations.find(item => item.value.kind === "shares-evidence")!;
  const connections = graph.connections.filter(item => item.rule === "shared-support" && item.relations.includes(relation.id));
  assert.equal(connections.length, 2);
  const model = present(composeSupportFixture);
  const section = model.sections.find(item => item.id === "graph.connections")!;
  const rows = section.rows.filter(row => row.children?.filter(child => connections.some(connection => child.key === canonicalJson(Object.fromEntries(Object.entries(connection).filter(([field]) => field !== "id"))))).length === 2);
  assert.equal(rows.length, 1);
  assert.match(plainText(rows[0]!.label), /not transitive/);
  const summary = write(model, "summary");
  const details = write(model, "details");
  assert.ok(summary.printed.some(item => item.key === rows[0]!.key));
  for (const connection of connections) assert.ok(details.printed.some(item => item.key === canonicalJson(Object.fromEntries(Object.entries(connection).filter(([field]) => field !== "id")))));
});

test("shared context is stated once even when producers differ", () => {
  const fact = structuredClone(composeFixture);
  fact.graph.reads[0]!.producer = { ...fact.graph.reads[0]!.producer, version: "other" };
  const text = write(present(fact), "details").text;
  assert.equal(text.split("trust trusted").length - 1, 1);
  assert.match(text, /producer ye-ast other/);
});

test("shared attestation sites keep their exact read associations", () => {
  const graph = composeLegacyOverlapFixture.graph;
  const relation = graph.relations.find(item => item.value.kind === "symbol-dependence" && item.attestations.length > 1)!;
  assert.ok(relation);
  const key = canonicalJson(Object.fromEntries(Object.entries(relation).filter(([field]) => field !== "id")));
  const row = present(composeLegacyOverlapFixture).sections.flatMap(section => section.rows).find(item => item.key === key)!;
  assert.ok(row);
  const expected = new Map<number, Set<string>>();
  for (const attestation of relation.attestations) for (const location of attestation.locations ?? []) {
    const reads = expected.get(location.line) ?? new Set<string>();
    for (const id of attestation.reads) reads.add(`Q${graph.reads.findIndex(read => read.id === id) + 1}`);
    expected.set(location.line, reads);
  }
  assert.ok(expected.size > 0);
  for (const [line, reads] of expected) {
    const sites = (row.children ?? []).filter(child => child.place?.line === line && plainText(child.label).startsWith("site "));
    assert.equal(sites.length, 1);
    assert.deepEqual(new Set(plainText(sites[0]!.label).slice("site ".length).split(", ")), reads);
  }
});

test("declaration aliases retain each distinct recorded span", () => {
  const graph = composeSpanFixture.graph;
  const entity = graph.entities.find(item => item.kind === "declaration" && item.anchors.length > 1 && new Set(item.anchors.map(id => graph.anchors.find(anchor => anchor.id === id)?.endLine)).size > 1);
  assert.ok(entity && entity.kind === "declaration");
  const key = canonicalJson(Object.fromEntries(Object.entries(entity).filter(([field]) => field !== "id")));
  const row = present(composeSpanFixture).sections.flatMap(section => section.rows).find(item => item.key === key)!;
  assert.ok(row);
  for (const id of entity.anchors) {
    const anchor = graph.anchors.find(item => item.id === id)!;
    const rows = [row, ...(row.children ?? [])];
    assert.ok(rows.some(item => item.place?.line === anchor.line && item.place.endLine === anchor.endLine && item.label.includes(anchor.symbol)), anchor.symbol);
  }
  assertSummaryWithinDetails(present(composeSpanFixture));
});

test("enumerated subjects unconnected to a targeted read remain context", () => {
  const model = present(composeContextFixture);
  const summary = write(model, "summary").text;
  const details = write(model, "details").text;
  const labels = (items: readonly Row[]): string[] => items.flatMap(row => [plainText(row.label), ...labels(row.children ?? [])]);
  const answer = model.sections.filter(section => section.role === "answer").flatMap(section => labels(section.rows)).join("\n");
  const context = model.sections.filter(section => section.role === "context").flatMap(section => labels(section.rows)).join("\n");
  assert.doesNotMatch(answer, /kafka orders|Jobs\.tick/);
  assert.match(context, /kafka orders/);
  assert.match(context, /Jobs\.tick/);
  assert.match(details, /kafka orders/);
  assert.match(details, /Jobs\.tick/);
  assert.match(summary, /unknown entrypoint finding \(unresolved\)/);
  assertSummaryWithinDetails(model);
});

test("printed aliases are defined in both modes across representative graphs", () => {
  for (const fact of [composeFixture, composeWideFixture, composeLegacyOverlapFixture, composeSharedFixture, composeSupportFixture, composeSpanFixture, composeManyContextFixture, composeAttributionFixture, composeImporterCutFixture, composeEmptyUsesFixture]) {
    const model = present(fact);
    for (const mode of ["summary", "details"] as const) {
      const written = write(model, mode);
      if (fact === composeManyContextFixture && mode === "summary") assert.ok(written.elided.some(item => item.rows > 0));
      const printed = new Set(written.printed.map(item => `${item.section}\0${item.key}`));
      const rows = model.sections.flatMap(section => {
        const visit = (items: readonly Row[]): readonly Row[] => items.flatMap(row => [row, ...visit(row.children ?? [])]);
        return visit(section.rows).filter(row => printed.has(`${section.id}\0${row.key}`));
      });
      const definitions = new Set(rows.flatMap(row => /^([EANPLCVQS]\d+)\b/.exec(plainText(row.label))?.[1] ?? []));
      const references = new Set(rows.flatMap(row => [plainText(row.label), ...(row.qualifiers ?? []).flatMap(qualifier => [qualifier.name, plainText(qualifier.value ?? "")]), row.place?.origin ?? "", ...(row.evidence ?? []).map(place => place.origin ?? "")].flatMap(text => [...text.matchAll(/\b([EANPLCVQS]\d+)\b/g)].map(match => match[1]!))));
      assert.deepEqual([...references].filter(label => !definitions.has(label)), [], mode);
    }
  }
});

test("importer cut locations remain visible in both modes", () => {
  for (const mode of ["summary", "details"] as const) {
    const text = renderComposition(composeImporterCutFixture, mode);
    assert.equal(text.split("src/dyn.ts:91").length - 1, 1);
    assert.match(text, /callee-unknown/);
  }
});

test("route and base-path evidence retain their claim and read", () => {
  const graph = composeAttributionFixture.graph;
  const model = present(composeAttributionFixture);
  const rows = model.sections.flatMap(section => {
    const visit = (items: readonly Row[]): readonly Row[] => items.flatMap(row => [row, ...visit(row.children ?? [])]);
    return visit(section.rows);
  });
  const parts = graph.parts.filter(part => part.kind === "entrypoint" && part.entry.kind === "http-route");
  assert.equal(parts.length, 2);
  for (const part of parts) {
    if (part.kind !== "entrypoint" || part.entry.kind !== "http-route") continue;
    const key = canonicalJson(Object.fromEntries(Object.entries(part).filter(([field]) => field !== "id")));
    const observation = rows.find(row => row.key === key);
    assert.ok(observation);
    const reads = [...new Set(part.supports.map(support => `Q${graph.reads.findIndex(read => read.id === support.read) + 1}`))].join(", ");
    assert.ok(observation.qualifiers?.some(item => item.name === reads), `claim keeps its read ${reads}`);
    const placesOf = (ids: readonly string[]) => ids.map(id => { const { value } = graph.evidence.find(item => item.id === id)!; return `${value.path}:${value.line}`; });
    const stated = (via: string | undefined) => (observation.evidence ?? []).filter(place => place.via === via).map(place => `${place.path}:${place.line}`);
    assert.deepEqual(stated(undefined), placesOf(part.evidence));
    assert.deepEqual(stated("base path"), placesOf(part.entry.basePath.evidence));
  }
  assert.match(renderComposition(composeAttributionFixture, "details"), /L\d+ N2 shares-evidence/);
});

test("evaluated empty outline uses remain distinct from absent uses", () => {
  const text = renderComposition(composeEmptyUsesFixture, "details");
  assert.match(text, /checked[\s\S]*uses nothing outside its body/);
  assert.equal((text.match(/uses nothing outside its body/g) ?? []).length, 1);
  const partial = structuredClone(composeEmptyUsesFixture);
  partial.graph.parts = partial.graph.parts.map(part => part.kind === "outline-declaration" && partial.graph.anchors.find(anchor => anchor.id === part.anchor)?.symbol === "checked" ? { ...part, unproved: true } : part);
  const partialText = renderComposition(partial, "details");
  assert.match(partialText, /uses nothing proven outside its body; unproven use/);
  assert.doesNotMatch(partialText, /uses nothing outside its body/);
});
