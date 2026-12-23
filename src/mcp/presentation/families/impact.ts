import type { Dependence, ImpactedSymbol, ImpactValue, SettledChange } from "../../../core/domain/impact/impact-fact.ts";
import type { ChangedContract } from "../../../core/domain/impact/changed-contracts.ts";
import type { ModuleOrigin, ReachedModule } from "../../../core/domain/impact/module-dependency.ts";
import type { Fact, SnapshotRef } from "../../../core/domain/shared/fact.ts";
import { canonicalJson } from "../../../core/domain/shared/canonical-json.ts";
import { httpTargetOf, inheritedCallerCount, statedRequestsOf, type CallSite } from "../../../core/domain/topology/call-site.ts";
import type { ImpactedLink } from "../../../core/domain/topology/link.ts";
import type { WorkspaceImpactValue } from "../../../core/ports/workspace-impact-queries.port.ts";
import { renderFactNarrowing, renderFactStatus } from "../../presentation-context.ts";
import { messageText } from "../../presentation.ts";
import { plainText } from "../file-names.ts";
import type { Place, Presentation, Qualifier, Row, Section } from "../model.ts";
import { nextSteps } from "../next-steps.ts";
import { plural } from "../reply-text.ts";
import { BASE_UNDECIDED, callSiteRow, changedContractRow, confidenceQualifiers, cutSection, declarationRow, derivationQualifiers, entrypointRows, gatewaySection, holderCount, inheritedGapRow, linkRow, listed, memberNames, propagatedEvidence, qualifiedEvidence, repositorySourceLine, undecidedEntrypoints, words } from "../rows.ts";

const placeIn = (repo: string | undefined, place: Place): Place => ({ ...(repo === undefined ? {} : { repo }), ...place });

/** What a symbol of `file` depends on and where; `how` adds to the kind of the dependence. */
function dependenceText({ file: target, symbol, resource, lines = [], writes, basis }: Dependence, file: string, repo: string | undefined, how = "") {
  const dependency = target === file ? symbol : words`${placeIn(repo, { path: target })}:${symbol}`;
  const places = lines.length === 0 ? "" : words` at ${resource === undefined ? "" : words`${placeIn(repo, { path: resource })} `}${lines.join(", ")}`;
  return words`${dependency}${places} (${basis}${writes === undefined ? "" : `, writes ${writes.join(", ")}`}${how})`;
}

/** The classes a provider may inject instead of the ones the dependences of a row were proven on. */
function replacements({ key }: Row, dependences: readonly Dependence[], repo: string | undefined): Pick<Row, "children" | "childrenAreAnswer"> {
  return {
    childrenAreAnswer: true,
    children: dependences.flatMap(({ substitutes = [] }) => substitutes).map((substitute) => ({
      counted: { as: "possible replacement", in: "summary" },
      key: `${key}\0${substitute.file}\0${substitute.symbol}\0${substitute.line}`,
      label: words`may be replaced by ${placeIn(repo, { path: substitute.file, line: substitute.line })} ${substitute.symbol}`,
      place: placeIn(repo, { path: substitute.at.file, line: substitute.at.line }),
    })),
  };
}

/** A type reached only because it contains one of the others: no dependent of its own. */
const isHolder = ({ kind, via }: ImpactedSymbol): boolean => holderCount(kind, via?.basis).counted !== undefined;

/** A declaration the walk starts from (tier 0), one it reached only through others, or a type that contains one. */
function impactedRow(symbol: ImpactedSymbol, shown: string, repo?: string): Row {
  const row = { ...declarationRow(symbol.file, symbol, repo, shown), tier: symbol.depth };
  const { via } = symbol;
  if (via === undefined) return row;
  return {
    ...row, ...holderCount(symbol.kind, via.basis), ...replacements(row, [via], repo),
    qualifiers: [...(row.qualifiers ?? []), { name: "via", value: dependenceText(via, symbol.file, repo) }],
  };
}

type Use = Dependence & { confidence: number };

/** The uses a symbol makes of what was asked, the one it was reached through first. */
const usesOf = ({ via, also = [], confidence }: ImpactedSymbol): readonly Use[] => [...(via?.asked === true ? [{ ...via, confidence }] : []), ...also];

const certainty = ({ confidence, derivation }: Use): Qualifier[] => [...confidenceQualifiers(confidence), ...derivationQualifiers(derivation)];

/** A declaration that uses what was asked: the places first, then what every row of an answer mostly shares. */
function useRow(symbol: ImpactedSymbol, shown: string, repo?: string): Row {
  const uses = usesOf(symbol);
  const { file, symbol: used, resource, lines = [], writes, basis } = uses[0]!;
  const row = declarationRow(symbol.file, symbol, repo, shown);
  return {
    ...row, ...replacements(row, uses, repo),
    qualifiers: [
      ...(lines.length === 0 ? [] : [{ name: "at", value: words`${resource === undefined ? "" : words`${placeIn(repo, { path: resource })} `}${lines.join(", ")}` }]),
      ...(writes === undefined ? [] : [{ name: "writes", value: writes.join(", ") }]),
      { name: basis }, ...certainty(uses[0]!),
      { name: "of", value: words`${placeIn(repo, { path: file })}:${used}` },
      ...uses.slice(1).map((use) => ({ name: "also uses", value: dependenceText(use, symbol.file, repo, certainty(use).map(({ name, value }) => `, ${name}${value === undefined ? "" : ` ${plainText(value)}`}`).join("")) })),
    ],
  };
}

/** One row per module: what both sides of the change state alike once, and what they do not under the side that states it. */
function moduleRows(modules: readonly ReachedModule[], origins: readonly ModuleOrigin[], repo?: string): Row[] {
  const rows = modules.map((module) => moduleRow(module, origins, repo));
  return [...Map.groupBy(rows, (_, index) => modules[index]!.file).values()].map((sides) => {
    const [first] = sides;
    const stated = sides.flatMap((side) => (side.qualifiers ?? []).map((qualifier) => ({ side: side.label, qualifier, text: `${qualifier.name} ${plainText(qualifier.value ?? "")}` })));
    const qualifiers = [...Map.groupBy(stated, ({ text }) => text).values()].map((alike): Qualifier => alike.length === sides.length ? alike[0]!.qualifier : { ...alike[0]!.qualifier, name: `${alike[0]!.side} ${alike[0]!.qualifier.name}` });
    return { ...first!, label: sides.map(({ label }) => label).join(" and "), qualifiers, tier: Math.min(...sides.map(({ tier }) => tier!)) };
  });
}

function moduleRow(module: ReachedModule, origins: readonly ModuleOrigin[], repo?: string): Row {
  const inRepo = (path: string): Place => ({ ...(repo === undefined ? {} : { repo }), path });
  return {
    key: [repo ?? "", module.snapshot, module.file].join("\0"),
    place: inRepo(module.file),
    label: module.snapshot,
    qualifiers: [
      { name: "depth", value: String(module.depth) },
      ...(module.origins.length === 0 ? [] : [{ name: "origins", value: listed(module.origins.map((index) => origins[index] === undefined ? `#${index}` : inRepo(origins[index].file))) }]),
      ...(module.via === undefined ? [] : [{ name: "via", value: words`${module.via.kind} ${inRepo(module.via.file)} at line ${module.via.line}${module.via.typeOnly ? " (type-only)" : ""}` }]),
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
    ...(change.basis === "hunk" || change.candidates.length === 0 ? {} : { qualifiers: [{ name: "candidates", value: change.candidates.join(", ") }] }),
  };
}

/** A changed operation with the handlers that serve it: where the change of the contract meets the code. */
function servedContractRow(change: ChangedContract, repo: string | undefined, sameSnapshot: boolean): Row {
  const row = changedContractRow(change, repo, sameSnapshot);
  if (change.handlers === undefined) return row;
  return {
    ...row, childrenAreAnswer: true,
    children: change.handlers.map(({ path, line, endLine, symbol }) => ({
      key: [row.key, "handler", path, line, symbol].join("\0"),
      place: { ...(repo === undefined ? {} : { repo }), path, line, ...(endLine === undefined ? {} : { endLine }) },
      label: `-> ${symbol}`,
    })),
  };
}

/**
 * What a walk starts from, who uses that place by place, who depends on it only through those or through the type that
 * declares it, and the types that only contain any of them: the question of a caller, and what follows from its answer.
 */
function symbolSections({ symbols }: ImpactValue, id: string, repo: string | undefined): Section[] {
  const names = memberNames(symbols);
  const rowsOf = (rowOf: typeof useRow, isRow: (symbol: ImpactedSymbol) => boolean) => symbols.flatMap((symbol, index) => isRow(symbol) ? [rowOf(symbol, names[index]!, repo)] : []);
  const isUser = (symbol: ImpactedSymbol) => usesOf(symbol).length > 0;
  const uses = rowsOf(useRow, isUser);
  const places = new Set(symbols.flatMap((symbol) => usesOf(symbol).flatMap(({ resource, lines = [] }) => lines.map((line) => `${resource ?? symbol.file}\0${line}`))));
  const through = rowsOf(impactedRow, (symbol) => symbol.depth > 0 && !isUser(symbol) && !isHolder(symbol));
  const start = rowsOf(impactedRow, (symbol) => symbol.depth === 0 && !isHolder(symbol));
  const holders = rowsOf(impactedRow, (symbol) => isHolder(symbol) && !isUser(symbol));
  const common = { id, role: "answer", layout: "by-file", signatures: "short-list" } as const;
  return [
    { ...common, title: `starting declarations (${start.length})`, rows: start },
    { ...common, title: `direct uses (${plural(places.size, "place")} in ${plural(uses.length, "declaration")})`, rows: uses, primary: true },
    { ...common, title: `further dependents, through those or their type (${through.length})`, rows: through, primary: true },
    { ...common, role: "context", title: `types that only enclose the rows above (${holders.length})`, rows: holders },
  ];
}

/**
 * The parts of a walk. A seed that is a row of the symbols and a modified origin that is a changed path are counted, since
 * those rows state them; an origin names its seed or its file.
 */
export function sections(value: ImpactValue, prefix = "value", repo?: string, snapshot?: SnapshotRef, mergeBase = value.mergeBase): Section[] {
  const section = (member: string, title: string, rows: readonly Row[], role: Section["role"] = "answer", layout: Section["layout"] = "by-file"): Section => ({ id: `${prefix}.${member}`, title: `${title} (${rows.length})`, role, layout, rows });
  const inRepo = (path: string): Place => ({ ...(repo === undefined ? {} : { repo }), path });
  const symbols = symbolSections(value, `${prefix}.symbols`, repo);
  const changed = value.changedEntrypoints ?? [];
  const seedRows = new Set(symbols[0]!.rows.filter(({ counted }) => counted === undefined).map(({ key }) => key));
  const changedPaths = value.changedPaths ?? [];
  const listedPaths = new Set(changedPaths.map(({ path }) => path));
  const modules = moduleRows(value.modules?.modules ?? [], value.modules?.origins ?? [], repo);
  return [
    ...symbols,
    { ...section("entrypoints", "reached entrypoints", entrypointRows(value.entrypoints, repo, { seeds: value.seeds })), signatures: "short-list" },
    { ...section("modules.modules", "module dependencies (not symbol or entrypoint impact; a line is in the module of its row)", modules, "answer", "list"), unit: "modules" },
    section("modules.origins", "module origins", (value.modules?.origins ?? []).map((origin) => ({ key: [repo ?? "", origin.file, origin.change].join("\0"), place: inRepo(origin.file), label: origin.change, ...(origin.change === "modified" && listedPaths.has(origin.file) ? { counted: { as: "changed path" } } : {}) })), "context", "list"),
    section("seeds", "seeds", value.seeds.map((seed) => declarationRow(seed.file, seed, repo)).map((row) => seedRows.has(row.key) ? { ...row, counted: { as: "starting declaration" } } : row), "context"),
    section("changedPaths", "changed paths", changedPaths.map((path) => ({ key: [repo ?? "", path.path].join("\0"), place: inRepo(path.path), label: `${path.disposition}${path.deleted === true ? ", deleted" : ""}${path.removed === undefined ? "" : `; removed ${path.removed.join(", ")}`}` })), "context", "list"),
    section("changedEntrypoints", "changed entrypoints", entrypointRows(changed.map((change) => ({ ...change, seeds: [], depth: 0, confidence: 1 })), repo).map((row, index) => ({ ...row, qualifiers: [{ name: changed[index]!.change }] }))),
    section("changedContracts", "changed contracts", (value.changedContracts ?? []).map(change => servedContractRow(change, repo, snapshot?.kind === "sha" && snapshot.sha === mergeBase))),
    section("settled", "settled changes", (value.settled ?? []).map(change => settledRow(change, repo)), "context", "list"),
  ];
}

/** What the answer says when nobody uses what was asked, which an absent list would leave the reader to infer. */
function absentUses({ symbols }: ImpactValue): readonly string[] {
  if (symbols.some((symbol) => usesOf(symbol).length > 0)) return [];
  return [symbols.some(({ depth, via }) => depth > 0 && via?.basis !== "contains") ? "no direct use recorded" : "no dependent recorded"];
}

export function present(fact: Fact<ImpactValue>): Presentation {
  return {
    status: [...renderFactStatus(fact, "", { undecided: fact.status === "unknown" ? 0 : undecidedEntrypoints(fact.value.entrypoints) }), ...(fact.status === "unknown" ? [] : absentUses(fact.value))], snapshots: [fact.snapshot],
    narrowing: [...renderFactNarrowing(fact), ...(fact.status === "unknown" || fact.value.mergeBase === undefined ? [] : [`merge base: ${fact.value.mergeBase}`])],
    sections: [...(fact.status === "unknown" ? [] : sections(fact.value, "value", undefined, fact.snapshot)), ...(fact.status === "partial" ? [cutSection(fact.cuts, "cuts", "cuts", fact.cuts)] : [])],
    next: nextSteps([fact]),
  };
}

function workspaceLinkRow(item: ImpactedLink, sameSnapshot: boolean): Row {
  const row = linkRow(item.link);
  return {
    ...row,
    qualifiers: [...(row.qualifiers ?? []), { name: item.direction }, { name: "linkId", value: JSON.stringify(item.link.id) }, ...(item.reach.length === 0 ? [] : [{ name: "reach", value: item.reach.join(", ") }])],
    children: [...(row.children ?? []), ...(item.operations ?? []).map(operation => {
      const changed = changedContractRow(operation, item.link.to.repo, sameSnapshot);
      return { ...changed, key: `${row.key}\0operation\0${canonicalJson(operation)}`, label: words`calls operation ${changed.label}` };
    })],
  };
}

function workspaceCallRow(site: CallSite): Row {
  const requests = statedRequestsOf(site).map(({ method, path }) => `${method} ${path}`);
  const target = requests.length > 0 ? requests.join(", ") : site.target.status === "complete" && "destination" in site.target.value ? messageText(site.target.value) : "unknown";
  return {
    key: canonicalJson([site.repo, site.file, site.line, site.column, site.symbol, site.transport, site.target, site.stated]),
    place: { repo: site.repo, path: site.file, line: site.line, ...(site.column === undefined ? {} : { column: site.column }), ...(site.endLine === undefined ? {} : { endLine: site.endLine }) },
    label: `${site.symbol} -> ${target}`,
    qualifiers: requests.length > 0 && httpTargetOf(site) === undefined ? [{ name: BASE_UNDECIDED }] : [],
    evidence: [...site.target.evidence.map(place => qualifiedEvidence(place, site.repo)), ...propagatedEvidence(site.repo, site.propagatedThrough)],
  };
}

export function presentWorkspace(fact: Fact<WorkspaceImpactValue>): Presentation {
  if (fact.status === "unknown") return { status: renderFactStatus(fact), snapshots: [fact.snapshot], narrowing: renderFactNarrowing(fact), sections: [], next: nextSteps([fact]) };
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
  const undecided = Object.values(value.sections).reduce((total, section) => total + (section.status === "unknown" ? 0 : undecidedEntrypoints(section.value.impact?.entrypoints ?? []) + section.value.unresolved.length + inheritedCallerCount(section.value.inherited ?? [])), 0);
  const mapped: Section[] = [
    { id: "value.links", title: "links across and inside repositories", role: "answer", layout: "by-file", rows: value.links.map(item => workspaceLinkRow(item, sameSnapshot(item.link.to.repo))) },
    gatewaySection(value.workspace.gateways),
    { id: "value.workspace.unmatchedGateways", title: "declared gateways that matched nothing", role: "context", layout: "list", rows: value.workspace.unmatchedGateways.map(gateway => ({ key: canonicalJson(gateway), label: `${gateway.prefix} -> ${gateway.repo}` })) },
    { id: "value.workspace.unserved", title: "no local repository serves", role: "context", layout: "list", rows: value.workspace.unserved.map(name => ({ key: name, label: name, counted: { as: "outward name" } })) },
  ];
  const narrowing = [
    ...renderFactNarrowing(fact), repositorySourceLine(value.workspace.source),
    ...Object.keys(value.sections).flatMap((repo) => { const base = baseFor(repo); return base === undefined ? [] : [`merge base ${repo}: ${base}`]; }),
  ];
  for (const repo of value.workspace.repos) {
    const section = value.sections[repo];
    if (section === undefined) continue;
    mapped.push({ id: `value.sections.${repo}`, title: `repository ${repo}`, role: "completeness", layout: "list", rows: [{ key: repo, label: section.status === "unknown" ? `unknown (${section.reason})` : section.status }] });
    if (section.status === "unknown") continue;
    const owned = section.value;
    if (owned.impact !== undefined) {
      for (const part of sections(owned.impact, `value.sections.${repo}.value.impact`, repo, section.snapshot, baseFor(repo))) {
        const { primary: _primary, ...rest } = part;
        mapped.push({ ...rest, title: `${repo} ${part.title}`, ...(part.primary === true && repo === value.trigger.repo ? { primary: true } : {}) });
      }
    }
    for (const [member, title] of [["callSites", "call sites that land in what the walk reached"], ["unmatched", "unmatched"], ["external", "external"]] as const) mapped.push({ id: `value.sections.${repo}.value.${member}`, title: `${repo} ${title}`, role: "answer", layout: "by-file", rows: owned[member].map(workspaceCallRow) });
    const unknownReads = owned.reads.filter(read => read.fact.status === "unknown");
    const groupedReads = Map.groupBy(unknownReads, read => canonicalJson([read.kind, read.fact]));
    mapped.push({ id: `value.sections.${repo}.value.unresolved`, title: `${repo} unresolved call sites`, role: "answer", layout: "by-file", rows: owned.unresolved.map(site => callSiteRow(site, repo)) },
      { id: `value.sections.${repo}.value.inherited`, title: `${repo} inherited gaps`, role: "answer", layout: "by-file", rows: (owned.inherited ?? []).map(gap => inheritedGapRow(gap, repo)) },
      { id: `value.sections.${repo}.value.reads`, title: `${repo} reads`, role: "completeness", layout: "list", rows: [...groupedReads].flatMap(([key, reads]) => { const read = reads[0]!; return read.fact.status === "unknown" ? [{ key, label: `${read.kind}: unknown (${read.fact.reason})${reads.length === 1 ? "" : ` (${reads.length} reads)`}` }] : []; }) },
      { id: `value.sections.${repo}.value.unrelated`, title: `${repo} not in this question`, role: "context", layout: "list", rows: owned.unrelated === undefined ? [] : [{ key: canonicalJson(owned.unrelated), label: `${owned.unrelated.unmatched} unmatched, ${owned.unrelated.external} external, ${owned.unrelated.unresolved} unresolved` }] });
    if (section.status === "partial") mapped.push(cutSection(section.cuts, `value.sections.${repo}.cuts`, `cuts for repository ${repo}`, section.cuts, repo));
  }
  if (fact.status === "partial") mapped.push(cutSection(fact.cuts, "cuts", "cuts", fact.cuts));
  return {
    status: renderFactStatus(fact, "", { undecided, unknownSection: (repo) => { const section = value.sections[repo]; return section?.status === "unknown" ? section.reason : undefined; } }),
    snapshots: value.repositorySnapshots.length === 0 ? [fact.snapshot] : value.repositorySnapshots.map(item => item.snapshot), narrowing, sections: mapped,
    next: nextSteps([fact, ...Object.values(value.sections)], { unserved: value.workspace.unserved.length > 0 || value.workspace.unmatchedGateways.length > 0, workspace: { source: value.workspace.source, argument: "workspace.repos" } }),
  };
}
