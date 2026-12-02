import type { ImpactedSymbol, ImpactValue, SettledChange } from "../../../core/domain/impact/impact-fact.ts";
import type { ReachedModule } from "../../../core/domain/impact/module-dependency.ts";
import type { Fact, SnapshotRef } from "../../../core/domain/shared/fact.ts";
import { canonicalJson } from "../../../core/domain/shared/canonical-json.ts";
import { httpTargetOf, statedRequestsOf, type CallSite } from "../../../core/domain/topology/call-site.ts";
import type { ImpactedLink } from "../../../core/domain/topology/link.ts";
import type { WorkspaceImpactValue } from "../../../core/ports/workspace-impact-queries.port.ts";
import type { ImpactOwner } from "../../select-evidence.ts";
import { literalSelection } from "../../presentation-guidance.ts";
import { renderFactNarrowing, renderFactStatus } from "../../presentation-context.ts";
import type { Presentation, Row, Section } from "../model.ts";
import { BASE_UNDECIDED, callSiteRow, changedContractRow, cutSection, declarationRow, entrypointRow, inheritedGapRow, linkRow, propagatedEvidence, qualifiedEvidence, repositorySourceLine } from "../rows.ts";

function impactedRow(symbol: ImpactedSymbol, repo?: string): Row {
  const row = declarationRow(symbol.file, symbol, repo);
  const via = symbol.via;
  const tier = Math.max(0, symbol.depth - 1);
  if (via === undefined) return { ...row, tier };
  const dependency = `${via.file === symbol.file ? "" : `${via.file}:`}${via.symbol}`;
  const places = via.lines?.length ? ` at ${via.resource === undefined ? "" : `${via.resource} `}${via.lines.join(", ")}` : "";
  return {
    ...row, tier,
    qualifiers: [...(row.qualifiers ?? []), { name: "via", value: `${dependency}${places} (${via.basis})` }],
    children: (via.substitutes ?? []).map((substitute) => ({
      key: `${row.key}\0${substitute.file}\0${substitute.symbol}\0${substitute.line}`,
      label: `may be replaced by ${substitute.file}:${substitute.symbol}`,
      place: { path: substitute.at.file, line: substitute.at.line },
    })),
  };
}

function moduleRow(module: ReachedModule, repo?: string): Row {
  return {
    key: [repo ?? "", module.snapshot, module.file].join("\0"),
    place: { ...(repo === undefined ? {} : { repo }), path: module.file },
    label: module.snapshot,
    qualifiers: [
      { name: "depth", value: String(module.depth) },
      ...(module.origins.length === 0 ? [] : [{ name: "origins", value: module.origins.join(", ") }]),
      ...(module.via === undefined ? [] : [{ name: "via", value: `${module.via.kind} ${module.via.file} at line ${module.via.line} in this module${module.via.typeOnly ? " (type-only)" : ""}` }]),
    ],
    tier: Math.max(0, module.depth - 1),
  };
}

function settledRow(change: SettledChange, repo?: string): Row {
  const base = change.basis === "hunk" && change.base !== undefined ? `base ${change.base.start}-${change.base.end}` : undefined;
  const head = change.basis === "hunk" && change.head !== undefined ? `head ${change.head.start}-${change.head.end}` : undefined;
  return {
    key: JSON.stringify(change), place: { ...(repo === undefined ? {} : { repo }), path: change.file },
    label: `${change.basis === "range" ? `${change.start}-${change.end}` : [base, head].filter((side) => side !== undefined).join(" -> ")} (${change.reason})`,
  };
}

export function sections(value: ImpactValue, prefix = "value", repo?: string, owner: ImpactOwner = { kind: "local" }, literalHandlers = false, snapshot?: SnapshotRef, mergeBase = value.mergeBase): Section[] {
  const section = (member: string, title: string, rows: readonly Row[], role: Section["role"] = "answer", layout: Section["layout"] = "by-file"): Section => ({ id: `${prefix}.${member}`, title: `${title} (${rows.length})`, role, layout, rows });
  const symbols = value.symbols.map((symbol) => impactedRow(symbol, repo));
  return [
    { ...section("symbols", "impacted symbols", symbols), primary: true },
    section("entrypoints", "reached entrypoints", value.entrypoints.map((entrypoint) => entrypointRow(entrypoint, repo, { seeds: value.seeds, ...(literalHandlers ? { handlerSelector: literalSelection({ kind: "handler-origins", owner, handler: { path: entrypoint.handler.path, symbol: entrypoint.handler.symbol, line: entrypoint.handler.line } }) } : {}) }))),
    section("modules.modules", "module dependencies (not symbol or entrypoint impact)", (value.modules?.modules ?? []).map((module) => moduleRow(module, repo)), "answer", "list"),
    section("modules.origins", "module origins", (value.modules?.origins ?? []).map((origin) => ({ key: [repo ?? "", origin.file, origin.change].join("\0"), place: { ...(repo === undefined ? {} : { repo }), path: origin.file }, label: origin.change })), "context", "list"),
    { ...section("seeds", "seeds", value.seeds.map((seed) => declarationRow(seed.file, seed, repo)), "context"), numbered: true },
    section("changedPaths", "changed paths", (value.changedPaths ?? []).map((path) => ({ key: [repo ?? "", path.path].join("\0"), place: { ...(repo === undefined ? {} : { repo }), path: path.path }, label: `${path.disposition}${path.deleted === true ? ", deleted" : ""}${path.removed === undefined ? "" : `; removed ${path.removed.join(", ")}`}` })), "context", "list"),
    section("changedEntrypoints", "changed entrypoints", (value.changedEntrypoints ?? []).map((change) => ({ ...entrypointRow({ ...change, seeds: [], depth: 0, confidence: 1 }, repo), qualifiers: [{ name: change.change }] }))),
    section("changedContracts", "changed contracts", (value.changedContracts ?? []).map(change => changedContractRow(change, repo, snapshot?.kind === "sha" && snapshot.sha === mergeBase))),
    section("settled", "settled changes", (value.settled ?? []).map(change => settledRow(change, repo)), "context", "list"),
  ];
}

export function present(fact: Fact<ImpactValue>, literalHandlers = false): Presentation {
  return {
    status: [...renderFactStatus(fact), ...(fact.status !== "unknown" && !fact.value.symbols.some((symbol) => symbol.via?.basis !== "contains" && symbol.via?.basis !== "dispatch") ? ["no dependent recorded"] : [])], snapshots: [fact.snapshot],
    narrowing: [...renderFactNarrowing(fact), ...(fact.status === "unknown" || fact.value.mergeBase === undefined ? [] : [`merge base: ${fact.value.mergeBase}`]), ...(fact.status === "unknown" || (fact.value.changedContracts?.length ?? 0) === 0 ? [] : ["@head: recorded snapshot"]), ...(fact.status === "unknown" || !fact.value.changedContracts?.some(change => change.change === "removed") ? [] : [`@base: ${fact.value.mergeBase ?? "not recorded"}`])],
    sections: [...(fact.status === "unknown" ? [] : sections(fact.value, "value", undefined, { kind: "local" }, literalHandlers, fact.snapshot)), cutSection(fact.status === "partial" ? fact.cuts : [])],
  };
}

function workspaceLinkRow(item: ImpactedLink, sameSnapshot: boolean): Row {
  const row = linkRow(item.link);
  return {
    ...row,
    qualifiers: [...(row.qualifiers ?? []), { name: item.direction }, { name: "linkId", value: JSON.stringify(item.link.id) }, ...(item.reach.length === 0 ? [] : [{ name: "reach", value: item.reach.join(", ") }])],
    children: [...(row.children ?? []), ...(item.operations ?? []).map(operation => {
      const changed = changedContractRow(operation, item.link.to.repo, sameSnapshot);
      return { ...changed, key: `${row.key}\0operation\0${canonicalJson(operation)}`, label: `calls operation ${changed.label}` };
    })],
  };
}

function workspaceCallRow(site: CallSite): Row {
  const requests = statedRequestsOf(site).map(({ method, path }) => `${method} ${path}`);
  const target = requests.length > 0 ? requests.join(", ") : site.target.status === "complete" && "destination" in site.target.value ? `${site.target.value.protocol} ${site.target.value.destination}` : "unknown";
  return {
    key: canonicalJson([site.repo, site.file, site.line, site.column, site.symbol, site.transport, site.target, site.stated]),
    place: { repo: site.repo, path: site.file, line: site.line, ...(site.column === undefined ? {} : { column: site.column }), ...(site.endLine === undefined ? {} : { endLine: site.endLine }) },
    label: `${site.symbol} -> ${target}`,
    qualifiers: requests.length > 0 && httpTargetOf(site) === undefined ? [{ name: BASE_UNDECIDED }] : [],
    evidence: [...site.target.evidence.map(place => qualifiedEvidence(place, site.repo)), ...propagatedEvidence(site.repo, site.propagatedThrough)],
  };
}

export function presentWorkspace(fact: Fact<WorkspaceImpactValue>, literalOwners: ReadonlySet<string> = new Set()): Presentation {
  if (fact.status === "unknown") return { status: renderFactStatus(fact), snapshots: [fact.snapshot], narrowing: renderFactNarrowing(fact), sections: [] };
  const { value } = fact;
  const baseFor = (repo: string) => {
    const section = value.sections[repo];
    return (section?.status === "unknown" ? undefined : section?.value.impact?.mergeBase) ?? (repo === value.trigger.repo ? value.trigger.mergeBase : undefined);
  };
  const snapshots = new Map(value.repositorySnapshots.map(item => [item.repo, item.snapshot]));
  const sameSnapshot = (repo: string) => {
    const snapshot = snapshots.get(repo) ?? value.sections[repo]?.snapshot;
    return snapshot?.kind === "sha" && snapshot.sha === baseFor(repo);
  };
  const mapped: Section[] = [
    { id: "value.links", title: "links across and inside repositories", role: "answer", layout: "by-file", ...(value.links.length === 0 ? {} : { primary: true }), rows: value.links.map(item => workspaceLinkRow(item, sameSnapshot(item.link.to.repo))) },
    { id: "value.workspace.gateways", title: "gateway prefixes", role: "context", layout: "list", rows: value.workspace.gateways.map(gateway => ({ key: canonicalJson(gateway), label: `${gateway.prefix} -> ${gateway.repo} (${gateway.basis})` })) },
    { id: "value.workspace.unmatchedGateways", title: "declared gateways that matched nothing", role: "context", layout: "list", rows: value.workspace.unmatchedGateways.map(gateway => ({ key: canonicalJson(gateway), label: `${gateway.prefix} -> ${gateway.repo}` })) },
    { id: "value.workspace.unserved", title: "no local repository serves", role: "context", layout: "list", rows: value.workspace.unserved.map(name => ({ key: name, label: name })) },
    { id: "value.trigger", title: "bound repository", role: "context", layout: "list", rows: [{ key: canonicalJson(value.trigger), label: value.trigger.repo }] },
  ];
  const removedRepos = new Set([...value.links.flatMap(item => (item.operations ?? []).filter(operation => operation.change === "removed").map(() => item.link.to.repo)), ...Object.entries(value.sections).flatMap(([repo, section]) => section.status !== "unknown" && section.value.impact?.changedContracts?.some(change => change.change === "removed") === true ? [repo] : [])]);
  const hasChanges = value.links.some(item => (item.operations?.length ?? 0) > 0) || Object.values(value.sections).some(section => section.status !== "unknown" && (section.value.impact?.changedContracts?.length ?? 0) > 0);
  const narrowing = [...renderFactNarrowing(fact), repositorySourceLine(value.workspace.source, "workspace.repos"), ...(hasChanges ? ["@head: recorded repository snapshot"] : []), ...[...removedRepos].map(repo => `base ${repo}: ${baseFor(repo) ?? "not recorded"} (@base)`), ...(value.links.some(item => item.direction === "downstream") ? ["Downstream links identify invoked destinations; a destination is not necessarily affected by the change."] : [])];
  for (const repo of value.workspace.repos) {
    const section = value.sections[repo];
    if (section === undefined) continue;
    mapped.push({ id: `value.sections.${repo}`, title: `repository ${repo}`, role: "completeness", layout: "list", rows: [{ key: repo, label: section.status === "unknown" ? `unknown (${section.reason})` : section.status }] });
    if (section.status === "unknown") continue;
    const owned = section.value;
    if (owned.impact !== undefined) {
      if (owned.impact.mergeBase !== undefined) narrowing.push(`merge base ${repo}: ${owned.impact.mergeBase}`);
      for (const part of sections(owned.impact, `value.sections.${repo}.value.impact`, repo, { kind: "section", repo }, literalOwners.has(repo), section.snapshot, baseFor(repo))) {
        const { primary: _primary, ...rest } = part;
        mapped.push({ ...rest, title: `${repo} ${part.title}`, ...(value.links.length === 0 && part.primary === true && repo === value.trigger.repo ? { primary: true } : {}) });
      }
    }
    for (const [member, title] of [["callSites", "call sites that land in what the walk reached"], ["unmatched", "unmatched"], ["external", "external"]] as const) mapped.push({ id: `value.sections.${repo}.value.${member}`, title: `${repo} ${title}`, role: "answer", layout: "by-file", rows: owned[member].map(workspaceCallRow) });
    const unknownReads = owned.reads.filter(read => read.fact.status === "unknown");
    const groupedReads = Map.groupBy(unknownReads, read => canonicalJson([read.kind, read.fact]));
    mapped.push({ id: `value.sections.${repo}.value.unresolved`, title: `${repo} unresolved call sites`, role: "answer", layout: "by-file", rows: owned.unresolved.map(site => callSiteRow(site, repo)) },
      { id: `value.sections.${repo}.value.inherited`, title: `${repo} inherited gaps`, role: "answer", layout: "by-file", rows: (owned.inherited ?? []).map(gap => inheritedGapRow(gap, repo)) },
      { id: `value.sections.${repo}.value.reads`, title: `${repo} reads`, role: "completeness", layout: "list", rows: [...groupedReads].flatMap(([key, reads]) => { const read = reads[0]!; return read.fact.status === "unknown" ? [{ key, label: `${read.kind}: unknown (${read.fact.reason})${reads.length === 1 ? "" : ` (${reads.length} reads)`}` }] : []; }) },
      { id: `value.sections.${repo}.value.unrelated`, title: `${repo} not in this question`, role: "context", layout: "list", rows: owned.unrelated === undefined ? [] : [{ key: canonicalJson(owned.unrelated), label: `${owned.unrelated.unmatched} unmatched, ${owned.unrelated.external} external, ${owned.unrelated.unresolved} unresolved` }] });
    if (section.status === "partial") mapped.push(cutSection(section.cuts, `value.sections.${repo}.cuts`, `cuts for repository ${repo}`));
  }
  mapped.push(cutSection(fact.status === "partial" ? fact.cuts : []));
  return {
    status: renderFactStatus(fact, "", { unknownSection: (repo) => { const section = value.sections[repo]; return section?.status === "unknown" ? section.reason : undefined; } }),
    snapshots: value.repositorySnapshots.length === 0 ? [fact.snapshot] : value.repositorySnapshots.map(item => item.snapshot), narrowing, sections: mapped,
  };
}
