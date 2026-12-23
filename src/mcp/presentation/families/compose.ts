import { formatAccessPath } from "../../../core/domain/contracts/access-path.ts";
import type { PublicReadOwner } from "../../../core/domain/composition/source-read.ts";
import type { BasePathKeys } from "../../../core/domain/entrypoints/http-route.ts";
import { canonicalJson } from "../../../core/domain/shared/canonical-json.ts";
import { compareText } from "../../../core/domain/shared/code-node.ts";
import type { AnchorId, ComparisonRef, CompositionIssue, CompositionGraph, EntityId, EvidenceId, EvidenceOrigin, FileId, OriginReference, Part, PartId, Support, CallLocation, RelationId, RelationRecord, Connection, SnapshotRecord, ReadId, ReadOwner, SnapshotId, SourceId } from "../../../core/ports/evidence-composition.port.ts";
import type { CompositionResult } from "../../composition-contract.ts";
import { dependencyDiagnosticText, driftText, effectText, statedRequestText, unresolvedLabel } from "../../presentation.ts";
import { SESSION_SCOPE } from "../../presentation-context.ts";
import { isQualified, plainText } from "../file-names.ts";
import type { Place, Presentation, Row, Section, Words } from "../model.ts";
import { confidenceQualifiers, cutSection, externalRows, holderCount, listed, qualifiedEvidence, statedUnknowns, words, type StatedEntrypoint } from "../rows.ts";

function append<K, V>(groups: Map<K, V[]>, key: K, value: V): void {
  const values = groups.get(key);
  if (values === undefined) groups.set(key, [value]);
  else values.push(value);
}

/** Whether a connection rests on more than one source; what one source says of itself is in its own observations. */
const joinsSources = (connection: Connection): boolean => new Set(connection.supports.map(({ source }) => source)).size > 1;

function issueParts(issue: CompositionIssue): readonly PartId[] {
  switch (issue.kind) {
    case "ambiguous-declaration": return issue.candidates;
    case "unresolved-endpoint": case "missing-origin-reference": case "missing-link-reference": return [issue.part];
    case "missing-provenance": return issue.part === undefined ? [] : [issue.part];
    default: return [];
  }
}

/** The observations a relation names as its ends. */
function endsOf({ value }: RelationRecord): readonly PartId[] {
  switch (value.kind) {
    case "entrypoint-origin": return [value.entrypoint, value.seed];
    case "module-origin": return [value.module, value.origin];
    case "candidate-for-name": return [value.name];
    case "shares-evidence": return value.parts;
    default: return [];
  }
}

const distinct = (items: readonly Words[]): readonly Words[] => [...new Map(items.map(item => [plainText(item), item])).values()];

/** A row whose places leave out the repository, for a composition of one repository: the snapshots name it. */
function withoutRepository(row: Row): Row {
  const local = ({ repo: _repo, ...place }: Place): Place => place;
  const text = (value: Words): Words => typeof value === "string" ? value : value.map(part => typeof part === "string" || isQualified(part) ? part : local(part));
  return {
    ...row, label: text(row.label),
    ...(row.qualifiers === undefined ? {} : { qualifiers: row.qualifiers.map(({ name, value }) => ({ name, ...(value === undefined ? {} : { value: text(value) }) })) }),
    ...(row.place === undefined ? {} : { place: local(row.place) }),
    ...(row.evidence === undefined ? {} : { evidence: row.evidence.map(local) }),
    ...(row.children === undefined ? {} : { children: row.children.map(withoutRepository) }),
  };
}

/** A row by the key of the entry it states, which its children carry too. */
function within(key: string, row: Row): Row {
  const nested = (child: Row): Row => ({ ...child, key: `${key}\0${child.key}`, ...(child.children === undefined ? {} : { children: child.children.map(nested) }) });
  return { ...row, key, ...(row.children === undefined ? {} : { children: row.children.map(nested) }) };
}

class CompositionPresentation {
  private readonly graph: CompositionGraph;
  private readonly files;
  private readonly anchors;
  private readonly entities;
  private readonly evidence;
  private readonly reads;
  private readonly parts;
  private readonly relationNumbers;
  private readonly partNumbers;
  private readonly partRelations = new Map<PartId, RelationRecord>();
  private readonly sharedPlaces = new Map<string, RelationId>();
  private shownRelations: ReadonlySet<RelationId> = new Set();
  /** Where the evidence of an unknown entrypoint was first stated, by what it says. */
  private readonly statedCauses = new Map<string, string>();
  private readonly snapshotsById;
  private readonly impactContexts = new Map<ReadId, Extract<Part, { kind: "impact-context" }>>();
  private readonly revisions = new Map<string, SnapshotRecord>();
  private readonly sources;
  private readonly snapshotNumbers;
  private readonly entityNumbers;
  private readonly anchorNumbers;
  private readonly partEntities;
  private readonly bindings;
  private readonly readNumbers;
  private readonly unknownCounts: ReadonlyMap<PartId, string | undefined>;
  private readonly originsByRepo = new Map<string, Set<string>>();
  private readonly primaryOrigins = new Map<string, string>();

  constructor(private readonly result: CompositionResult) {
    this.graph = result.graph;
    this.files = new Map(this.graph.files.map(item => [item.id, item]));
    this.anchors = new Map(this.graph.anchors.map(item => [item.id, item]));
    this.entities = new Map(this.graph.entities.map(item => [item.id, item]));
    this.evidence = new Map(this.graph.evidence.map(item => [item.id, item]));
    this.parts = new Map(this.graph.parts.map(item => [item.id, item]));
    this.snapshotsById = new Map(this.graph.snapshots.map(item => [item.id, item]));
    for (const snapshot of this.graph.snapshots) if (snapshot.identity === "exact" && snapshot.value.kind === "sha") this.revisions.set(`${snapshot.value.repo}\0${snapshot.value.sha}`, snapshot);
    for (const relation of this.graph.relations) {
      for (const attestation of relation.attestations) for (const part of attestation.parts) {
        const existing = this.partRelations.get(part);
        if (existing === undefined || (this.parts.get(part)?.kind === "workspace-link" && relation.value.kind === "workspace-match" && existing.value.kind !== "workspace-match")) this.partRelations.set(part, relation);
      }
      if (relation.value.kind === "shares-evidence") for (const part of relation.value.parts) {
        const key = `${relation.value.evidence}\0${part}`;
        if (!this.sharedPlaces.has(key)) this.sharedPlaces.set(key, relation.id);
      }
    }
    for (const part of this.graph.parts) if (part.kind === "impact-context") this.impactContexts.set(part.owner, part);
    this.partNumbers = new Map(this.graph.parts.map((item, index) => [item.id, index + 1]));
    this.relationNumbers = new Map(this.graph.relations.map((item, index) => [item.id, index + 1]));
    this.reads = new Map(this.graph.reads.map(item => [item.id, item]));
    this.sources = new Map(this.graph.sources.map(item => [item.id, item]));
    this.anchorNumbers = new Map(this.graph.anchors.map((item, index) => [item.id, index + 1]));
    this.entityNumbers = new Map(this.graph.entities.map((item, index) => [item.id, index + 1]));
    this.partEntities = new Map(this.graph.entities.flatMap(entity => (entity.kind === "entrypoint" ? entity.parts : entity.declarations).map(part => [part, entity.id] as const)));
    this.bindings = new Map(this.graph.bindings.map(item => [item.anchor, item.binding]));
    this.snapshotNumbers = new Map(this.graph.snapshots.map((item, index) => [item.id, index + 1]));
    this.readNumbers = new Map(this.graph.reads.map((item, index) => [item.id, index + 1]));
    const add = (repo: string, origin: string) => {
      const origins = this.originsByRepo.get(repo) ?? new Set<string>();
      origins.add(origin);
      this.originsByRepo.set(repo, origins);
    };
    for (const [repo, entries] of Map.groupBy(this.graph.sources.flatMap(source => source.snapshotVector), item => item.repo)) {
      const snapshots = [...new Set(entries.map(item => item.snapshot))];
      const snapshot = snapshots.length === 1 ? this.snapshotsById.get(snapshots[0]!) : undefined;
      if (snapshot?.identity === "exact") this.primaryOrigins.set(repo, `V${this.snapshotNumbers.get(snapshot.id)!}`);
    }
    for (const snapshot of this.graph.snapshots) add(snapshot.value.repo, `V${this.snapshotNumbers.get(snapshot.id)!}`);
    for (const record of [...this.graph.files, ...this.graph.evidence]) if (record.origin.kind === "query-context") add(record.repo, this.origin(record.origin));
    for (const part of this.graph.parts) if (part.kind === "unresolved-call-site" || part.kind === "inherited-gap" || part.kind === "contract-change" || part.kind === "module-origin") for (const support of part.supports) {
      const read = this.reads.get(support.read)!;
      const repo = (part.kind === "contract-change" || part.kind === "module-origin") && part.comparison?.status === "available" ? part.comparison.value.repo : this.snapshotsById.get(read.snapshot)!.value.repo;
      add(repo, this.read(read.id));
    }
    this.unknownCounts = this.countedUnknowns();
  }

  private key(value: unknown): string {
    const semantic = (item: unknown): unknown => {
      if (Array.isArray(item)) return item.map(semantic);
      if (item === null || typeof item !== "object") return item;
      return Object.fromEntries(Object.entries(item).map(([field, nested]) => {
        if (field === "origin" && typeof nested === "string" && typeof (item as { path?: unknown }).path === "string") {
          const match = /^([VQ])(\d+)$/.exec(nested);
          if (match !== null) {
            const index = Number(match[2]) - 1;
            return [field, match[1] === "V" ? this.graph.snapshots[index]?.id : this.graph.reads[index]?.id];
          }
        }
        return [field, semantic(nested)];
      }));
    };
    return canonicalJson(semantic(value));
  }

  private sharedPlace(evidence: EvidenceId | undefined, part: PartId): string | undefined {
    if (evidence === undefined) return undefined;
    const relation = this.sharedPlaces.get(`${evidence}\0${part}`);
    return relation === undefined || !this.shownRelations.has(relation) ? undefined : this.relation(relation);
  }

  private source(id: SourceId): string { return `S${this.sources.get(id)!.requestIndex + 1}`; }
  private read(id: ReadId): string { return `Q${this.readNumbers.get(id)!}`; }
  private owner(owner: ReadOwner | PublicReadOwner): string {
    switch (owner.kind) {
      case "fact": return "fact";
      case "entrypoints": return "entrypoints";
      case "section": return `section ${owner.repo}`;
      case "read": return `read ${owner.repo} #${owner.index}${"readKind" in owner ? ` ${owner.readKind}` : ""}`;
    }
  }
  private origin(origin: EvidenceOrigin): string { return origin.kind === "snapshot" ? `V${this.snapshotNumbers.get(origin.snapshot)!}` : this.read(origin.read); }
  private originField(repo: string, origin: string): { origin?: string } {
    return (this.originsByRepo.get(repo)?.size ?? 0) > 1 && this.primaryOrigins.get(repo) !== origin ? { origin } : {};
  }
  private file(id: FileId): Place {
    const file = this.files.get(id)!;
    return { repo: file.repo, path: file.path, ...this.originField(file.repo, this.origin(file.origin)) };
  }
  private location(location: CallLocation): Place {
    return { ...this.file(location.file), line: location.line, ...(location.column === undefined ? {} : { column: location.column }), ...(location.endLine === undefined ? {} : { endLine: location.endLine }) };
  }
  private anchor(id: AnchorId): Place & { symbol: string } {
    const anchor = this.anchors.get(id)!;
    return { ...this.file(anchor.file), line: anchor.line, ...(anchor.endLine === undefined ? {} : { endLine: anchor.endLine }), symbol: anchor.symbol };
  }
  private evidencePlace(id: EvidenceId): Place {
    const record = this.evidence.get(id)!;
    return { ...qualifiedEvidence(record.value, record.repo), ...this.originField(record.repo, this.origin(record.origin)) };
  }
  private entityName(id: EntityId): string {
    const entity = this.entities.get(id)!;
    if (entity.kind === "declaration") return this.anchor(entity.anchors[0]!).symbol;
    const identity = entity.identity;
    switch (identity.kind) {
      case "http-route": return `${identity.method} ${identity.path}${identity.version === undefined ? "" : ` v${identity.version}`}`;
      case "ui-route": return `${identity.path}${identity.outlet === undefined ? "" : ` (${identity.outlet})`}`;
      case "listener": return `${identity.protocol} ${identity.destination}`;
      case "job": return `${identity.trigger.attribute}=${identity.trigger.value}`;
      case "callback": return `${identity.contract.type}${identity.contract.member === undefined ? "" : `.${identity.contract.member}`}`;
    }
  }

  /** A declaration by its label and its name; with its place where no subject row gives it. */
  private named(id: AnchorId, context: boolean): Words {
    const { symbol, ...place } = this.anchor(id);
    return context ? words`${symbol} ${place}` : `${this.anchorReference(id)} ${symbol}`;
  }

  private entity(id: EntityId): string { return `N${this.entityNumbers.get(id)!}`; }
  private anchorReference(id: AnchorId): string {
    const binding = this.bindings.get(id);
    if (binding?.status === "resolved") return this.entity(binding.entity);
    return `A${this.anchorNumbers.get(id)!}`;
  }
  private revision(repo: string, sha: string): string {
    const snapshot = this.revisions.get(`${repo}\0${sha}`);
    return snapshot === undefined ? sha : `V${this.snapshotNumbers.get(snapshot.id)}`;
  }

  private comparison(comparison: ComparisonRef | undefined, supports: readonly Support[]): string {
    if (comparison === undefined) return "";
    if (comparison.status === "unavailable") return `; comparison unavailable (${comparison.reason})`;
    const value = comparison.value;
    const stated = supports.length > 0 && supports.every(support => {
      const read = this.reads.get(support.read)!;
      return this.impactContexts.get(support.read)?.mergeBase === value.mergeBase && read.snapshot === value.head && this.snapshotsById.get(read.snapshot)!.value.repo === value.repo;
    });
    return stated ? "" : `; diff ${value.repo} ${this.revision(value.repo, value.mergeBase)}..V${this.snapshotNumbers.get(value.head)}`;
  }

  private comparisonPlace(path: string, line: number | undefined, removed: boolean, comparison: ComparisonRef | undefined, read: ReadId): Place {
    const source = this.reads.get(read)!;
    const own = this.snapshotsById.get(source.snapshot)!;
    if (comparison?.status !== "available") return { repo: own.value.repo, path, ...(line === undefined ? {} : { line }), ...this.originField(own.value.repo, this.read(read)) };
    const data = comparison.value;
    const snapshot = removed ? this.revisions.get(`${data.repo}\0${data.mergeBase}`) : this.snapshotsById.get(data.head);
    return { repo: data.repo, path, ...(line === undefined ? {} : { line }), ...this.originField(data.repo, snapshot === undefined ? this.read(read) : `V${this.snapshotNumbers.get(snapshot.id)!}`) };
  }

  private outlineCount(ids: readonly PartId[]): number {
    return ids.reduce((count, id) => {
      const part = this.parts.get(id);
      return part?.kind === "outline-declaration" ? count + 1 + this.outlineCount(part.children ?? []) : count;
    }, 0);
  }

  /** The declaration an observation is about, when the composition knows which one it is. */
  private subjectOf(part: Part): EntityId | undefined {
    const anchor = part.kind === "seed" || part.kind === "symbol-reach" || part.kind === "trace-step" ? part.anchor : part.kind === "entrypoint-reach" || part.kind === "entrypoint-change" ? part.handler : undefined;
    const binding = anchor === undefined ? undefined : this.bindings.get(anchor);
    return binding?.status === "resolved" ? binding.entity : undefined;
  }

  private sourcesOf(relation: RelationRecord): ReadonlySet<SourceId> {
    return new Set(relation.attestations.flatMap(attestation => attestation.reads.map(id => this.reads.get(id)!.source)));
  }

  /** Whether one source alone states the relation and the observations it rests on say the same: both ends and how they join. */
  private isRestated(relation: RelationRecord): boolean {
    if (this.sourcesOf(relation).size > 1) return false;
    const parts = () => relation.attestations.flatMap(attestation => attestation.parts.map(id => this.parts.get(id)!));
    switch (relation.value.kind) {
      case "shares-evidence": case "entrypoint-origin": case "module-origin": case "module-dependence": case "candidate-for-name": case "serves-entrypoint": return true;
      case "symbol-dependence": return parts().length > 0 && parts().every(part => (part.kind === "symbol-reach" && part.via !== undefined) || (part.kind === "outline-declaration" && part.uses !== undefined));
      case "file-import": case "file-use": case "unresolved-file-name": case "workspace-match": return false;
    }
  }

  /** What an answer file alone holds: what the walk cost, the reading plan, whose spans are the ones of the steps, a target of a trace that selected steps, and an impact with nothing to compare. */
  private isLeftToAnswer(part: Part): boolean {
    return part.kind === "walk-cost" || part.kind === "trace-totals" || part.kind === "reading-range" || (part.kind === "trace-root" && part.steps.length > 0) || (part.kind === "impact-context" && part.mergeBase === undefined && part.changedEntrypoints.state === "absent" && part.changedContracts.state === "absent");
  }

  /** What a source states of an entrypoint, after `named`: its base path, the places that say so, and its guards. */
  private entrypointFacts(part: Extract<Part, { kind: "entrypoint" }>, named: string): Omit<Row, "key"> {
    const { entry } = part;
    const base = entry.kind === "http-route" ? entry.basePath : undefined;
    const keys = (value: BasePathKeys) => Object.entries(value).toSorted(([a], [b]) => compareText(a, b)).map(([name, text]) => `${name}=${text}`).join(", ") || "none";
    const paths = base === undefined ? "" : `; basePath ${base.status === "unknown" ? `unknown (${base.reason})` : [`default ${keys(base.value.default)}`, ...Object.entries(base.value.profiles).toSorted(([a], [b]) => compareText(a, b)).map(([profile, value]) => `${profile} ${keys(value)}`)].join("; ")}`;
    const groups = entry.kind === "ui-route" ? [["guard", entry.guards], ["resolver", entry.resolvers ?? []], ["leave guard", entry.exitGuards ?? []]] as const : [];
    const read = this.reads.get(part.supports[0]!.read)!;
    const { repo } = this.snapshotsById.get(read.snapshot)!.value;
    const origin = this.originField(repo, `V${this.snapshotNumbers.get(read.snapshot)!}`);
    return {
      label: `${named}${paths}`,
      qualifiers: [{ name: this.supportOf(part) }],
      evidence: [...part.evidence.map(id => this.evidencePlace(id)), ...(base?.evidence ?? []).map(id => ({ via: "base path", ...this.evidencePlace(id) }))],
      children: groups.flatMap(([kind, guards]) => guards.map(guard => ({ key: this.key([part.kind, entry.name, kind, guard, part.supports]), label: `${kind} ${guard.name}${guard.external === true ? " (external)" : ""}`, ...(guard.path === undefined ? {} : { place: { repo, path: guard.path, ...origin } }) }))),
      childrenAreAnswer: true,
    };
  }

  /** What a reach starts from: the changed or asked declarations and the changed files, each named once. */
  private originText(origins: readonly OriginReference[], context: boolean): Words {
    const named = origins.map((origin): Words => {
      if (origin.status === "missing") return `#${origin.index} missing`;
      const part = this.parts.get(origin.part)!;
      if (!context) return this.partReference(origin.part);
      return part.kind === "seed" ? this.anchor(part.anchor).symbol : part.kind === "module-origin" ? [this.comparisonPlace(part.file, undefined, part.change === "deleted", part.comparison, part.supports[0]!.read)] : this.partText(origin.part);
    });
    return named.length === 0 ? "none" : listed(distinct(named));
  }

  /** The subject whose rows hold an observation, so a reference to the observation names the subject. */
  private entityOf(id: PartId): EntityId | undefined {
    const part = this.parts.get(id)!;
    return this.partEntities.get(id) ?? (part.kind === "seed" ? this.subjectOf(part) : undefined);
  }

  /** What the unknown entrypoints of the sources are counted as, where other entrypoints of theirs state what they say. */
  private countedUnknowns(): ReadonlyMap<PartId, string | undefined> {
    const at = (id: AnchorId) => { const { file, symbol, line, endLine } = this.anchors.get(id)!; return { file: this.key(this.file(file)), symbol, line, ...(endLine === undefined ? {} : { endLine }) }; };
    const cause = ({ reason, evidence }: { reason: string; evidence: readonly EvidenceId[] }) => ({ id: this.key([reason, evidence]) });
    const items = this.graph.parts.flatMap((part): { id: PartId; item: StatedEntrypoint }[] => {
      if (part.kind === "entrypoint") {
        const handler = part.entry.kind === "ui-route" ? part.entry.component : part.entry.handler;
        return handler === "unknown" ? [] : [{ id: part.id, item: { ...at(handler), is: { kind: part.entry.kind } } }];
      }
      if (part.kind === "entrypoint-reach") return [{ id: part.id, item: { ...at(part.handler), is: part.kindName === "unknown" ? { causes: part.observations.map(cause) } : { kind: part.kindName } } }];
      if (part.kind !== "unknown-finding" || part.evidence.length === 0 || !part.supports.every(({ source }) => this.sources.get(source)!.family === "entrypoints")) return [];
      const { line, endLine, ...place } = this.evidencePlace(part.evidence[0]!);
      return [{ id: part.id, item: { file: this.key({ repo: place.repo, path: place.path, ...(place.origin === undefined ? {} : { origin: place.origin }) }), line: line!, ...(endLine === undefined ? {} : { endLine }), is: { causes: [cause(part)] } } }];
    });
    const counted = statedUnknowns(items.map(({ item }) => item));
    return new Map(items.map(({ id }, index) => [id, counted[index]]));
  }

  private countOf(id: PartId): Pick<Row, "counted"> {
    const as = this.unknownCounts.get(id);
    return as === undefined ? {} : { counted: { as } };
  }

  private supportOf(part: Part): string { return [...new Set(part.supports.map(item => this.read(item.read)))].join(", "); }

  /** The row of an observation; one printed under its subject does not name the subject again. */
  private partRow(part: Part, context = false, nested = false): Row {
    const anchorReference = (id: AnchorId) => context ? this.anchor(id).symbol : this.anchorReference(id);
    const about = (id: AnchorId) => nested ? "" : ` ${anchorReference(id)}`;
    const handledBy = (id: AnchorId) => nested ? "" : `; handler ${anchorReference(id)}`;
    const support = this.supportOf(part);
    const provenance = part.supports;
    switch (part.kind) {
      case "entrypoint": {
        const { entry } = part;
        const handler = entry.kind === "ui-route" ? entry.component : entry.handler;
        return { key: this.key([part.kind, entry, provenance]), ...this.entrypointFacts(part, `${entry.kind} ${entry.name}${handler === "unknown" ? "; component unknown" : `; handler ${anchorReference(handler)}`}`) };
      }
      case "entrypoint-reach": {
        const anchor = this.anchor(part.handler);
        const key = this.key([part.kind, anchor, part.kindName, part.name, part.depth, provenance]);
        const counted = this.countOf(part.id);
        const children: Row[] = part.kindName === "unknown" ? part.observations.map(observation => {
          const places = observation.evidence.map(id => this.evidencePlace(id));
          const said = this.key([observation.reason, observation.evidence]);
          const repeats = !context && counted.counted === undefined && (places.length > 1 || places[0]?.via !== undefined);
          const first = repeats ? this.statedCauses.get(said) : undefined;
          if (repeats && first === undefined) this.statedCauses.set(said, anchorReference(part.handler));
          const [place, ...evidence] = first === undefined ? places : places.slice(0, 1).map(({ via: _via, ...own }) => own);
          return { key: this.key([key, observation.reason, observation.evidence]), ...(place === undefined ? {} : { place }), label: `unknown (${observation.reason})${first === undefined ? "" : `; evidence as under ${first}`}`, evidence };
        }) : [];
        return { key, ...counted, label: words`reached ${part.kindName}${part.name === undefined ? "" : ` ${part.name}`}${handledBy(part.handler)}; seeds ${this.originText(part.seeds, context)}`, qualifiers: [{ name: "depth", value: String(part.depth) }, ...confidenceQualifiers(part.confidence), { name: support }], children, childrenAreAnswer: true };
      }
      case "entrypoint-change": {
        const anchor = this.anchor(part.handler);
        return { key: this.key([part.kind, anchor, part.change, part.kindName, part.name, provenance]), label: `${part.change} ${part.kindName} ${part.name}${handledBy(part.handler)}${this.comparison(part.comparison, part.supports)}`, qualifiers: [{ name: support }] };
      }
      case "contract-change": {
        const change = part.contract;
        return { key: this.key([part.kind, change, provenance]), place: this.comparisonPlace(change.document, change.line, change.change === "removed", part.comparison, part.supports[0]!.read), label: `contract ${change.change} ${change.method} ${change.path}${change.operationId === undefined ? "" : ` operation ${change.operationId}`}${change.parts === undefined ? "" : `; data changed: ${change.parts.join(", ")}`}${change.handlers === undefined ? "" : `; handlers ${change.handlers.map(id => anchorReference(id)).join(", ")}`}${this.comparison(part.comparison, part.supports)}`, qualifiers: [{ name: support }] };
      }
      case "module-origin": return { key: this.key([part.kind, part.file, part.change, provenance]), place: this.comparisonPlace(part.file, undefined, part.change === "deleted", part.comparison, part.supports[0]!.read), label: `diff ${part.change}${this.comparison(part.comparison, part.supports)}`, qualifiers: [{ name: support }] };
      case "module-reach": {
        const file = this.file(part.file);
        const key = this.key([part.kind, file, part.side, part.depth, provenance]);
        const via = part.via;
        return { key, place: file, label: words`module ${part.side}; origins ${this.originText(part.origins, context)}`, qualifiers: [{ name: "depth", value: String(part.depth) }, { name: support }], ...(via === undefined ? {} : { childrenAreAnswer: true, children: [{ key: this.key([key, "via", via]), place: { ...file, path: via.file, line: via.line }, label: `via ${via.kind} ${JSON.stringify(via.specifier)}${via.typeOnly ? " type-only" : ""}${via.form === undefined ? "" : ` ${via.form}`}` }] }) };
      }
      case "file-dependency": {
        const from = this.file(part.from); const to = this.file(part.to); const key = this.key([part.kind, from, to, part.category, provenance]);
        return { key, place: from, label: part.category, childrenAreAnswer: true, children: [{ key: `${key}\0target`, place: to, label: "target" }], qualifiers: [{ name: support }] };
      }
      case "file-query": {
        const place = this.file(part.file);
        return { key: this.key([part.kind, place, part.categories, provenance]), place, label: `asked: ${part.categories.map(({ name, collection }) => `${name} ${collection.state === "absent" ? "not provided" : collection.count}`).join(", ")}`, qualifiers: [{ name: support }] };
      }
      case "outline-declaration": {
        const anchor = this.anchor(part.anchor);
        const uses = part.uses?.map(use => `${"module" in use ? use.module : "global" in use ? use.global : anchorReference(use.declaration.anchor)} ${use.relations.join(", ")}${use.at.length === 0 ? "" : ` at ${use.at.map(site => `${site.line}${site.column === undefined ? "" : `:${site.column}`}`).join(", ")}`}`).join("; ");
        const finding = uses === undefined ? "" : uses === "" ? part.unproved === true ? "; uses nothing proven outside its body" : "; uses nothing outside its body" : `; uses ${uses}`;
        return { key: this.key([part.kind, anchor, part.kindName, part.placement, part.uses, part.unproved, provenance]), label: `outline [${part.kindName}]${part.placement === undefined ? "" : ` ${part.placement}`}${finding}${part.unproved === true ? "; unproven use" : ""}`, qualifiers: [{ name: support }] };
      }
      case "outline-file": {
        const place = this.file(part.file);
        return { key: this.key([part.kind, place, part.imports, provenance]), place, label: `outline ${this.outlineCount(part.declarations)} declarations; ${part.imports.length} imports`, qualifiers: [{ name: support }] };
      }
      case "unheld-file": {
        const place = this.file(part.file);
        return { key: this.key([part.kind, place, provenance]), place, label: "unheld (not read)", qualifiers: [{ name: support }] };
      }
      case "trace-step": {
        const anchor = this.anchor(part.anchor);
        const key = this.key([part.kind, anchor, part.step, part.parent, provenance]);
        const folded = (name: string, fact: unknown, items: readonly Words[]): Row[] => items.length === 0 ? [] : [{ key: this.key([key, name, fact]), label: words`${name} ${listed(items)}` }];
        const children: Row[] = [
          ...folded("leaves", part.leaves, (part.leaves ?? []).map(leaf => words`${this.named(leaf.anchor, context)}${leaf.deferred === true ? " deferred" : ""}`)),
          ...folded("dispatch", part.alternatives, (part.alternatives ?? []).map(id => this.named(id, context))),
          ...externalRows(part.external ?? [], group => this.key([key, "external", group])),
          ...(part.effects ?? []).map(effect => {
            const shared = context ? undefined : this.sharedPlace(effect.place, part.id);
            const place = effect.place === undefined ? { ...this.file(this.anchors.get(part.anchor)!.file), line: effect.line, ...(effect.column === undefined ? {} : { column: effect.column }) } : this.evidencePlace(effect.place);
            return { key: this.key([key, "effect", effect]), ...(shared === undefined ? { place } : {}), label: `${effectText(effect)}${shared === undefined ? "" : ` at ${shared}`}` };
          }),
          ...(part.unresolvedEffects ?? []).map(site => ({ key: this.key([key, "unresolved", site]), place: { ...this.file(this.anchors.get(part.anchor)!.file), line: site.line }, label: `unresolved request ${statedRequestText(site)}${site.deferred === true ? " deferred" : ""}` })),
        ];
        const qualifiers = [{ name: "depth", value: String(part.depth) }, ...(part.parent === undefined ? [] : [{ name: "parent", value: `#${part.parent}` }]), ...(part.at === undefined ? [] : [{ name: "at", value: `${part.at.line}${part.at.column === undefined ? "" : `:${part.at.column}`}` }]), ...(part.via === undefined ? [] : [{ name: "via", value: part.via }]), ...(part.deferred === true ? [{ name: "deferred" }] : []), ...(part.seen === undefined ? [] : [{ name: "seen", value: `#${part.seen}` }]), { name: support }];
        return { key, label: `trace #${part.step}${about(part.anchor)} [${part.kindName}]`, qualifiers, children, childrenAreAnswer: true };
      }
      case "trace-root": return { key: this.key([part.kind, part.target, part.steps, provenance]), label: `trace root ${JSON.stringify(part.target)} selects ${part.steps.map(step => `#${step}`).join(", ") || "nothing"}`, qualifiers: [{ name: support }] };
      case "reading-range": {
        const file = this.file(part.file);
        const place = { ...file, line: part.start, endLine: part.end };
        return { key: this.key([part.kind, place, part.steps, provenance]), place, label: `reading range for ${part.steps.map(step => `#${step}`).join(", ")}`, qualifiers: [{ name: support }] };
      }
      case "outward-name": {
        const evidence = part.evidence.map(id => this.evidencePlace(id));
        return { key: this.key([part.kind, part.name, part.kindName, part.origin, part.disposition, provenance]), label: `${part.disposition} outward ${part.kindName} ${JSON.stringify(part.name)}`, evidence, ...(part.kindName === "dependency" ? { counted: { as: "dependency" } } : {}), qualifiers: [{ name: "origin", value: this.origin(part.origin) }, { name: support }] };
      }
      case "name-candidate": return { key: this.key([part.kind, part.name, part.repo, part.basis, provenance]), label: `candidate ${JSON.stringify(part.name)} served by ${part.repo} basis ${part.basis} (candidate only: no membership, trust or call)`, evidence: part.evidence.map(id => this.evidencePlace(id)), qualifiers: [{ name: support }] };
      case "call-site": {
        const site = part.site;
        const place = this.location(site.location);
        const target = site.target.status === "unknown" ? `unknown (${site.target.reason})` : "method" in site.target.value ? `${site.target.value.method} ${site.target.value.path}${site.target.value.base === undefined ? "" : ` base ${site.target.value.base}`}` : `${site.target.value.protocol} ${site.target.value.destination} ${site.target.value.role}`;
        return { key: this.key([part.kind, place, site.symbol, site.transport, part.disposition, provenance]), place, label: `${part.disposition} call ${site.symbol} ${site.transport}; target ${target}${site.stated === undefined ? "" : `; stated ${site.stated.method}${site.stated.path === undefined ? "" : ` ${site.stated.path}`}`}`, evidence: site.target.evidence.map(id => this.evidencePlace(id)), qualifiers: [{ name: support }] };
      }
      case "unresolved-call-site": {
        const site = part.site;
        const read = this.reads.get(part.supports[0]!.read)!;
        const snapshot = this.snapshotsById.get(read.snapshot)!;
        const place = { repo: snapshot.value.repo, path: site.path, line: site.line, ...(site.endLine === undefined ? {} : { endLine: site.endLine }), ...this.originField(snapshot.value.repo, this.read(read.id)) };
        return { key: this.key([part.kind, place, site.symbol, site.transport, site.reason, site.diagnostic, provenance]), place, label: `unresolved call ${site.symbol} ${site.transport} ${unresolvedLabel(site)}${site.diagnostic === undefined ? "" : `; diagnostic ${canonicalJson(site.diagnostic)}`}${site.via === undefined ? "" : ` via ${site.via}`}${site.deferred === true ? " deferred" : ""}${site.stated === undefined ? "" : ` stated ${site.stated.method}${site.stated.path === undefined ? "" : ` ${site.stated.path}`}`}`, evidence: site.evidence.map(item => ({ ...item, repo: snapshot.value.repo, ...(place.origin === undefined ? {} : { origin: place.origin }) })), qualifiers: [{ name: support }] };
      }
      case "inherited-gap": {
        const gap = part.gap;
        const read = this.reads.get(part.supports[0]!.read)!;
        const snapshot = this.snapshotsById.get(read.snapshot)!;
        const origin = this.originField(snapshot.value.repo, this.read(read.id));
        const place = { ...gap.causePlace, repo: snapshot.value.repo, ...origin };
        const key = this.key([part.kind, gap, provenance]);
        const children = gap.callers.map(caller => ({ key: this.key([key, caller]), place: { path: caller.path, line: caller.line, ...(caller.endLine === undefined ? {} : { endLine: caller.endLine }), repo: snapshot.value.repo, ...origin }, label: `${caller.symbol}${caller.deferred === true ? " deferred" : ""}${caller.stated === undefined ? "" : ` stated ${caller.stated.method}${caller.stated.path === undefined ? "" : ` ${caller.stated.path}`}`}`, evidence: (caller.through ?? []).map(item => ({ ...item, repo: snapshot.value.repo, ...origin })) }));
        return { key, place, label: `inherited gap ${unresolvedLabel(gap)} ${gap.transport}; diagnostic ${canonicalJson(gap.diagnostic)}${gap.via === undefined ? "" : ` via ${gap.via}`}`, qualifiers: [{ name: support }], children, childrenAreAnswer: true };
      }
      case "unrelated-call-sites": return { key: this.key([part.kind, part.unmatched, part.external, part.unresolved, provenance]), label: `not in the question (${this.read(part.owner)}): ${part.unmatched} unmatched, ${part.external} external, ${part.unresolved} unresolved` };
      case "workspace-link": {
        const link = part.link;
        const place = this.location(link.from);
        const key = this.key([part.kind, place, link.from.symbol, link.to, link.basis, link.transport, part.direction, provenance]);
        const shared = context ? undefined : this.sharedPlace(link.from.place, part.id);
        const issued = (link.issuedAt ?? []).map(item => ({ key: this.key([key, "issued", item]), place: { path: item.file, line: item.line, repo: link.from.repo, ...(place.origin === undefined ? {} : { origin: place.origin }) }, label: "issued" }));
        const reach = part.reach?.map(item => item.status === "present" ? "present" : `missing ${item.linkId}`).join(", ");
        const operations = part.operations?.map(item => `${item.change} ${item.method} ${item.path}${item.parts === undefined ? "" : ` (${item.parts.join(", ")})`}`).join(", ");
        return { key, ...(shared === undefined ? { place } : {}), label: `link ${link.id}${shared === undefined ? "" : ` at ${shared}`}${part.direction === undefined ? "" : ` ${part.direction}`}: ${link.from.symbol} → ${link.to.repo} ${link.to.kind} ${link.to.name}; handler ${anchorReference(link.to.handler)} basis ${link.basis} ${link.transport}${link.profiles === undefined ? "" : ` profiles ${link.profiles.join(", ")}`}${link.authority === undefined ? " base-url undecided" : ""}${link.drift === undefined ? "" : ` ${driftText(link.drift)}`}${link.deferred === true ? " deferred" : ""}${reach === undefined ? "" : `; reach ${reach || "none"}`}${operations === undefined ? "" : `; calls changed operations ${operations} (not proof changed data is read)`}`, qualifiers: [...confidenceQualifiers(link.confidence), { name: support }], children: issued, childrenAreAnswer: true };
      }
      case "unlinked-call-site": {
        const site = part.site;
        const place = this.location(site.from);
        const key = this.key([part.kind, place, site.from.symbol, site.outcome, site.name, provenance]);
        return { key, place, label: `${site.outcome} call ${site.from.symbol} ${site.transport}${site.method === undefined ? "" : ` ${site.method}`} ${JSON.stringify(site.name)}${site.repos === undefined ? "" : ` (${site.repos.join(", ")})`}${site.deferred === true ? " deferred" : ""}`, qualifiers: [{ name: support }], childrenAreAnswer: true, children: (site.issuedAt ?? []).map(item => ({ key: this.key([key, "issued", item]), place: { path: item.file, line: item.line, repo: site.from.repo, ...(place.origin === undefined ? {} : { origin: place.origin }) }, label: "issued" })) };
      }
      case "workspace-context": {
        const context = part.context;
        const snapshots = (entries: readonly { repo: string; snapshot: SnapshotId }[]) => entries.map(item => `${item.repo} V${this.snapshotNumbers.get(item.snapshot)}`).join(", ");
        const description = context.family === "decisions" ? `decisions source ${context.source}; repositories ${snapshots(context.repositories)}` : [
          `repos ${context.workspace.repos.join(", ")}`, `source ${context.workspace.source}`,
          `gateways ${context.workspace.gateways.map(item => `${item.prefix}→${item.repo}${"basis" in item ? ` (${item.basis})` : ""}`).join(", ") || "none"}`,
          ...("unmatchedGateways" in context.workspace ? [`unmatched gateways ${context.workspace.unmatchedGateways.map(item => `${item.prefix}→${item.repo}`).join(", ") || "none"}`, `unserved ${context.workspace.unserved.join(", ") || "none"}`] : []),
          ...("trigger" in context ? [`trigger ${context.trigger.repo}${context.trigger.mergeBase === undefined ? "" : ` merge base ${context.trigger.mergeBase}`}`] : []),
          `snapshots ${snapshots(context.repositorySnapshots)}`,
        ].join("; ");
        return { key: this.key([part.kind, context, provenance]), label: description, qualifiers: [{ name: support }] };
      }
      case "decision": {
        const key = this.key([part.kind, part.decisionId, part.context, provenance]);
        return { key, label: `${part.kindName} ${JSON.stringify(part.subject)} (${part.decisionId})${part.required ? " required" : ""}${part.allowsFreeText ? "; free text allowed" : ""}${part.outwardKinds === undefined ? "" : `; outward kinds ${part.outwardKinds.join(", ")}`}; context ${this.read(part.context)}`, ...(part.outwardKinds?.every(kind => kind === "dependency") === true ? { counted: { as: `${part.kindName} named as dependency` } } : {}), evidence: part.evidence.map(id => this.evidencePlace(id)), qualifiers: [{ name: support }], childrenAreAnswer: true, children: part.options.map(option => ({ key: this.key([key, option]), label: `option ${JSON.stringify(option.value)}${option.basis === undefined ? "" : ` basis ${option.basis}`}${option.recommended ? " recommended" : ""}`, evidence: option.evidence.map(id => this.evidencePlace(id)) })) };
      }
      case "impact-context": {
        const counted = (name: string, collection: typeof part.changedContracts) => collection.state === "absent" ? `; ${name} not provided` : collection.count === 0 ? `; no ${name}` : "";
        return { key: this.key([part.kind, part.mergeBase, part.changedEntrypoints, part.changedContracts, provenance]), label: `impact ${this.read(part.owner)}: ${part.mergeBase === undefined ? "no merge base" : `diff ${this.revision(this.snapshotsById.get(this.reads.get(part.owner)!.snapshot)!.value.repo, part.mergeBase)}..V${this.snapshotNumbers.get(this.reads.get(part.owner)!.snapshot)}`}${counted("entrypoint changes", part.changedEntrypoints)}${counted("contract changes", part.changedContracts)}` };
      }
      case "walk-cost": return { key: this.key([part.kind, part.walk, part.expansionsUsed, provenance]), label: `${part.walk} walk used ${part.expansionsUsed} expansions (${this.read(part.owner)})` };
      case "trace-totals": return { key: this.key([part.kind, part.lines, part.expanded, provenance]), label: `trace read ${part.expanded} bodies; reading plan ${part.lines} lines (${this.read(part.owner)})` };
      case "consequence-use": case "consequence-producer": {
        const place = this.evidencePlace(part.place);
        const key = this.key([part.kind, place, part.hypothesis, part.path, part.verdict, provenance]);
        const hypothesis = `${part.hypothesis.method} ${part.hypothesis.path} ${part.hypothesis.target} ${part.hypothesis.property}`;
        const verdict = part.verdict.kind === "review" ? `review (${part.verdict.reason})` : part.verdict.kind;
        const witness = part.verdict.kind === "incompatible" ? typeof part.verdict.witness === "string" ? `; witness ${part.verdict.witness}` : `; witness ${part.verdict.witness.value}` : "";
        const call = this.location(part.link.call);
        const chain = part.chain.map(hop => ({ key: this.key([key, "hop", hop]), place: this.evidencePlace(hop.evidence), label: hop.step }));
        const children: Row[] = [{ key: this.key([key, "call", call, part.link.call.symbol]), place: call, label: `call ${part.link.call.symbol}` }, ...chain];
        if (part.kind === "consequence-use" && part.verdict.kind === "admits") for (const guard of part.verdict.guards) children.push({ key: this.key([key, "guard", guard]), place: this.evidencePlace(guard.evidence), label: `guard ${guard.kind} covers ${formatAccessPath(guard.covers)}` });
        if (part.kind === "consequence-producer" && part.verdict.kind === "incompatible") {
          children.push({ key: this.key([key, "witness", part.verdict.witness]), place: this.evidencePlace(part.verdict.witness.at), label: `witness ${part.verdict.witness.value}` });
          for (const condition of part.verdict.witness.conditions) children.push({ key: this.key([key, "condition", condition]), place: this.evidencePlace(condition.at), label: `condition ${condition.expression} ${condition.holds ? "holds" : "does not hold"}` });
        }
        return { key, place, label: `${part.kind === "consequence-use" ? "use" : "producer"} ${hypothesis}: ${verdict}${witness}; ${part.kind === "consequence-use" ? `reads ${part.path || "(whole body)"}, changed ${part.changed || "(whole body)"}` : `writes ${part.path || "(whole body)"}`}; handler ${anchorReference(part.link.handler)} basis ${part.link.basis}`, qualifiers: [{ name: support }], children, childrenAreAnswer: true };
      }
      case "derived-contract-change": {
        const base = this.evidencePlace(part.places.base); const head = this.evidencePlace(part.places.head);
        return { key: this.key([part.kind, part.hypothesis, part.operation, part.property, base, head, provenance]), place: head, label: `derived contract ${part.operation} ${part.property}: ${part.hypothesis.method} ${part.hypothesis.path} ${part.hypothesis.target} ${part.hypothesis.property}${part.handlers.length === 0 ? "" : `; handlers ${part.handlers.map(handler => anchorReference(handler)).join(", ")}`}`, evidence: [base, head], qualifiers: [{ name: support }] };
      }
      case "unknown-finding": {
        const [place, ...evidence] = part.evidence.map(id => this.evidencePlace(id));
        const families = new Set(part.supports.map(item => this.sources.get(item.source)!.family));
        const subject = families.size === 1 && families.has("contract_consequences") ? "consequence " : families.size === 1 && families.has("entrypoints") ? "entrypoint " : "";
        return { key: this.key([part.kind, part.reason, place, evidence, provenance]), label: `unknown ${subject}finding (${part.reason})`, ...this.countOf(part.id), ...(place === undefined ? {} : { place }), evidence, qualifiers: [{ name: support }] };
      }
      case "seed": {
        const anchor = this.anchor(part.anchor);
        return { key: this.key([part.kind, anchor, part.basis, provenance]), label: `${part.basis === "requested" ? "requested target" : `seed ${part.basis}`}${about(part.anchor)}${this.comparison(part.comparison, part.supports)}`, qualifiers: [{ name: support }] };
      }
      case "symbol-reach": {
        const anchor = this.anchor(part.anchor);
        const key = this.key([part.kind, anchor, part.depth, part.confidence, part.via, part.also, provenance]);
        const via = part.via;
        const otherUses = (part.also ?? []).map(({ target, lines = [], basis, confidence }) => ({ name: "also uses", value: words`${target.symbol} in ${this.file(target.file)} basis ${basis} lines ${lines.join(", ")}${confidence < 1 ? ` confidence ${confidence}` : ""}` }));
        const fanIn = part.fanIn === 0 ? [] : [{ name: "fan-in", value: String(part.fanIn) }];
        const relation = this.partRelations.get(part.id);
        if (relation !== undefined && this.shownRelations.has(relation.id)) return { key, label: `reached${about(part.anchor)} [${part.kindName}]`, qualifiers: [{ name: "depth", value: String(part.depth) }, ...fanIn, { name: "via", value: this.relation(relation.id) }, ...otherUses, { name: support }] };
        const target = relation?.value.kind === "symbol-dependence" ? this.entities.get(relation.value.to) : undefined;
        const named = via !== undefined && target?.kind === "declaration" && target.anchors.some(id => { const anchor = this.anchors.get(id)!; return anchor.file === via.target.file && anchor.symbol === via.target.symbol; }) ? this.entity(target.id) : undefined;
        const reachedBy = via === undefined ? [] : [{ name: "via", value: words`${named ?? words`${via.target.symbol} in ${this.file(via.target.file)}`} basis ${via.basis}${via.lines === undefined ? "" : ` lines ${via.lines.join(", ")}`}` }];
        return { key, ...holderCount(part.kindName, via?.basis), label: `reached${about(part.anchor)} [${part.kindName}]`, qualifiers: [{ name: "depth", value: String(part.depth) }, ...confidenceQualifiers(part.confidence), ...fanIn, ...reachedBy, ...otherUses, { name: support }] };
      }
    }
  }

  /** The clones of the repositories read, which only `answer.json` places: a reply prints no host path. */
  private cloneRows(): Row[] {
    const roots = (this.result.delivery ?? []).flatMap(({ repositoryRoots }) => repositoryRoots ?? []);
    return [...new Map(roots.map(root => [this.key(root), root]))].map(([key, { repo }]) => ({ key, label: repo, counted: { as: "clone" } }));
  }

  private sourceRows(): Row[] {
    const ordered = this.graph.sources.toSorted((a, b) => a.requestIndex - b.requestIndex);
    const deliveryBySource = new Map((this.result.delivery ?? []).map(item => [item.source, item]));
    return ordered.map(source => {
      const request = this.result.requests[source.requestIndex];
      const status = source.analysis.status === "unknown" ? `unknown (${source.analysis.reason})` : source.analysis.status;
      const snapshots = source.snapshotVector.map(item => `V${this.snapshotNumbers.get(item.snapshot)}`).join(", ");
      const branch = "branch" in source ? `/${source.branch}` : "";
      const { changed = [] } = this.reads.get(source.rootRead)!.inputs.declaredConfig;
      const { id: _sourceId, requestIndex: _requestIndex, ...sourceIdentity } = source;
      const key = this.key(sourceIdentity);
      const delivery = deliveryBySource.get(source.id);
      const children: Row[] = [];
      if (delivery?.live !== undefined) children.push({ key: this.key([key, "live", delivery.live]), label: `live: changed after state ${delivery.live.stateId}: ${delivery.live.changed.join(", ")}` });
      for (const notice of delivery?.workspaceLive ?? []) children.push({ key: this.key([key, "workspace-live", notice]), label: notice.kind === "stale" ? `${notice.repo}: changed after state ${notice.notice.stateId}: ${notice.notice.changed.join(", ")}` : `${notice.repo}: staleness unavailable (${notice.cause.kind})` });
      for (const remote of delivery?.freshness ?? []) if (remote.freshness.status === "unverified") children.push({ key: this.key([key, "freshness", remote]), label: `${remote.repo}: unverified (${remote.freshness.reason})` });
      for (const resolution of delivery?.resolution ?? []) children.push({ key: this.key([key, "resolution", resolution]), label: `${resolution.repo}: ${resolution.step}${resolution.sha === undefined ? "" : ` ${resolution.sha}`}` });
      return { key, label: `${this.source(source.id)} ${source.family}${branch}: ${status}; ${snapshots}${request?.status === "unavailable" ? `; request unavailable (${request.reason})` : ""}${changed.length === 0 ? "" : `; only changes matching ${changed.join(", ")}`}`, children, childrenAreAnswer: true };
    });
  }

  private unboundAnchorRows(grouped: ReadonlyMap<AnchorId, readonly Row[]>, kinds: ReadonlyMap<AnchorId, readonly string[]>): Row[] {
    return this.graph.anchors.flatMap(anchor => {
      const binding = this.bindings.get(anchor.id);
      if (binding?.status === "resolved") return [];
      const { id: _anchorId, ...identity } = anchor;
      return [{ key: this.key(identity), place: this.anchor(anchor.id), label: `A${this.anchorNumbers.get(anchor.id)!} ${anchor.symbol}${binding === undefined ? "" : ` (unbound: ${binding.reason})`}${kinds.has(anchor.id) ? ` [${[...new Set(kinds.get(anchor.id)!)].join(", ")}]` : ""}`, children: grouped.get(anchor.id) ?? [], childrenAreAnswer: true }];
    });
  }

  private entityRows(grouped: ReadonlyMap<EntityId, readonly Row[]>, owned: ReadonlyMap<EntityId, readonly Extract<Part, { kind: "entrypoint" }>[]>, kinds: ReadonlyMap<EntityId, readonly string[]>): Row[] {
    return this.graph.entities.map(entity => {
      const { id: _entityId, ...entityIdentity } = entity;
      const key = this.key(entityIdentity);
      if (entity.kind === "declaration") {
        const anchors = entity.anchors.map(id => this.anchor(id));
        const byPlace = [...Map.groupBy(anchors, anchor => { const { symbol: _symbol, ...place } = anchor; return this.key(place); }).values()];
        const [first, ...others] = byPlace;
        const { symbol: _symbol, ...place } = first![0]!;
        const names = (group: typeof anchors) => [...new Set(group.map(anchor => anchor.symbol))].join(", ");
        const aliases: Row[] = others.map(group => {
          const { symbol: _symbol, ...otherPlace } = group[0]!;
          return { key: this.key([key, "anchors", otherPlace, group.map(anchor => anchor.symbol)]), place: otherPlace, label: names(group) };
        });
        return { key, place, label: `N${this.entityNumbers.get(entity.id)!} ${names(first!)}${kinds.has(entity.id) ? ` [${[...new Set(kinds.get(entity.id)!)].join(", ")}]` : ""}`, children: [...aliases, ...(grouped.get(entity.id) ?? [])], childrenAreAnswer: true };
      }
      const identity = entity.identity;
      const handler = identity.kind === "ui-route" ? identity.component : identity.handler;
      const handlerEntity = handler === "unknown" ? undefined : this.entities.get(handler);
      const place = handlerEntity?.kind === "declaration" ? { place: this.anchor(handlerEntity.anchors[0]!) } : {};
      const named = `N${this.entityNumbers.get(entity.id)!} ${identity.kind} ${this.entityName(entity.id)}${handler === "unknown" ? "; component unknown" : `; handler ${this.entity(handler)}`}`;
      const observed = (name: string) => (owned.get(entity.id) ?? []).map(part => {
        const { id: _partId, ...payload } = part;
        return within(this.key(payload), { key: "", ...this.entrypointFacts(part, name) });
      });
      const [only, ...others] = observed(named);
      if (only !== undefined && others.length === 0) return { ...only, key, ...place };
      return { key, ...place, label: named, children: observed("observation"), childrenAreAnswer: true };
    });
  }

  /** An observation in words, where no row carries its number. */
  private partText(id: PartId): Words {
    const part = this.parts.get(id)!;
    switch (part.kind) {
      case "entrypoint": return `${part.entry.kind} ${part.entry.name}`;
      case "unknown-finding": return `unknown (${part.reason})`;
      case "seed": return `${part.basis === "requested" ? "requested" : `seed ${part.basis}`} ${this.anchor(part.anchor).symbol}`;
      case "symbol-reach": return `reached ${this.anchor(part.anchor).symbol}`;
      case "entrypoint-reach": return `reach of ${part.kindName} ${part.name ?? "(unnamed)"} handler ${this.anchor(part.handler).symbol}`;
      case "entrypoint-change": return `${part.change} ${part.kindName} ${part.name} handler ${this.anchor(part.handler).symbol}`;
      case "contract-change": return `contract ${part.contract.change} ${part.contract.method} ${part.contract.path}`;
      case "module-origin": return words`diff ${part.change} ${this.comparisonPlace(part.file, undefined, part.change === "deleted", part.comparison, part.supports[0]!.read)}`;
      case "module-reach": return words`module ${this.file(part.file)} (${part.side})`;
      case "file-dependency": return words`${this.file(part.from)} → ${this.file(part.to)} ${part.category}`;
      case "file-query": case "outline-file": case "unheld-file": return words`${part.kind} ${this.file(part.file)}`;
      case "outline-declaration": case "trace-step": return `${part.kind} ${this.anchor(part.anchor).symbol}`;
      case "trace-root": return `trace root ${part.target}`;
      case "reading-range": return words`reading range ${{ ...this.file(part.file), line: part.start, endLine: part.end }}`;
      case "outward-name": return `${part.kindName} ${part.name}`;
      case "name-candidate": return `candidate ${part.name} ${part.repo}`;
      case "call-site": return `${part.disposition} ${part.site.symbol}`;
      case "unresolved-call-site": return `unresolved ${part.site.symbol}`;
      case "inherited-gap": return words`inherited ${{ path: part.gap.causePlace.path, line: part.gap.causePlace.line, repo: this.snapshotsById.get(this.reads.get(part.supports[0]!.read)!.snapshot)!.value.repo }}`;
      case "unrelated-call-sites": return `unrelated ${this.read(part.owner)}`;
      case "workspace-link": return `link ${part.link.from.symbol} → ${part.link.to.name}`;
      case "unlinked-call-site": return `${part.site.outcome} ${part.site.from.symbol} ${part.site.name}`;
      case "workspace-context": return `workspace ${part.context.family}`;
      case "decision": return `decision ${part.kindName} ${part.subject}`;
      case "impact-context": return `impact ${this.read(part.owner)}`;
      case "walk-cost": return `${part.walk} walk ${this.read(part.owner)}`;
      case "trace-totals": return `trace ${this.read(part.owner)}`;
      case "consequence-use": case "consequence-producer": return `${part.kind} ${part.hypothesis.method} ${part.hypothesis.path} ${part.path}`;
      case "derived-contract-change": return `derived ${part.operation} ${part.property}`;
    }
  }

  /** An observation by the number of the row that holds it. */
  private partReference(id: PartId): string {
    const part = this.parts.get(id)!;
    if (part.kind === "outline-declaration") return this.anchorReference(part.anchor);
    const entity = this.entityOf(id);
    if (entity !== undefined) return this.entity(entity);
    return `P${this.partNumbers.get(id)!}`;
  }
  /** The observations a connection rests on that none of its relations attests. */
  private unrelatedParts(connection: Connection): readonly PartId[] {
    const attested = new Set(connection.relations.flatMap(id => this.graph.relations[this.relationNumbers.get(id)! - 1]!.attestations.flatMap(attestation => attestation.parts)));
    return connection.parts.filter(id => !attested.has(id));
  }

  /** What a relation without a row of its own says, for the connection that rests on it. */
  private relationText({ value }: RelationRecord, context: boolean): string {
    const entity = (id: EntityId) => context ? this.entityName(id) : this.entity(id);
    if (value.kind === "serves-entrypoint") return context ? `${entity(value.entrypoint)} served by ${entity(value.handler)}` : entity(value.entrypoint);
    return value.kind === "symbol-dependence" ? `${entity(value.from)} → ${entity(value.to)}` : value.kind;
  }
  private relation(id: RelationId): string { return `L${this.relationNumbers.get(id)!}`; }

  private relationRows(grouped: ReadonlyMap<RelationId, readonly Row[]>, direct: ReadonlySet<RelationId>, directEntities: ReadonlySet<EntityId>): Row[] {
    const noted = new Set<string>();
    const groupedKeys = new Map([...grouped].map(([relation, rows]) => [relation, new Set(rows.map(row => row.key))]));
    return this.graph.relations.map((relation, index) => {
      const value = relation.value;
      const entity = (id: EntityId) => this.entity(id);
      const part = (id: PartId): Words => {
        if (direct.has(relation.id)) return this.partReference(id);
        const record = this.parts.get(id)!;
        const binding = record.kind === "outline-declaration" ? this.bindings.get(record.anchor) : undefined;
        const represented = record.kind === "outline-declaration" ? binding?.status === "resolved" ? binding.entity : undefined : this.partEntities.get(id);
        if (represented !== undefined && directEntities.has(represented)) return this.entity(represented);
        const { id: _id, ...identity } = record;
        const owned = groupedKeys.get(relation.id)?.has(this.key(identity)) === true;
        const reference = this.partReference(id);
        return owned && reference.startsWith("P") ? reference : this.partText(id);
      };
      let label: Words;
      let place: Place | undefined;
      let target: Place | undefined;
      switch (value.kind) {
        case "serves-entrypoint": label = `${entity(value.entrypoint)} served by ${entity(value.handler)}`; break;
        case "symbol-dependence": label = `${entity(value.from)} → ${entity(value.to)} symbol-dependence basis ${value.basis} (no breakage claim)`; break;
        case "file-import": case "file-use": case "unresolved-file-name": label = value.kind; place = this.file(value.from); target = this.file(value.to); break;
        case "module-dependence": label = `module-dependence ${value.qualifier.kind} ${JSON.stringify(value.qualifier.specifier)}${value.qualifier.typeOnly ? " type-only" : ""}${value.qualifier.form === undefined ? "" : ` ${value.qualifier.form}`}`; place = this.file(value.from); target = this.file(value.to); break;
        case "entrypoint-origin": label = words`${part(value.entrypoint)} entrypoint-origin ${part(value.seed)}`; break;
        case "module-origin": label = words`${part(value.module)} module-origin ${part(value.origin)}`; break;
        case "workspace-match": {
          const links = relation.attestations.flatMap(attestation => attestation.parts.map(id => this.parts.get(id)!)).filter((part): part is Extract<Part, { kind: "workspace-link" }> => part.kind === "workspace-link");
          const owners = links.map(part => this.sharedPlace(part.link.from.place, part.id));
          const shared = owners.length > 0 && owners.every(owner => owner !== undefined && owner === owners[0]) ? owners[0] : undefined;
          label = `${value.from.symbol} → ${value.to.repo} ${value.to.kind} ${value.to.name} handler ${entity(value.to.handler)} workspace-match basis ${value.basis} ${value.transport}${value.profiles === undefined ? "" : ` profiles ${value.profiles.join(", ")}`}${value.authority === undefined ? " base-url undecided" : ""}${shared === undefined ? "" : ` at ${shared}`}`;
          if (shared === undefined) place = this.location(value.from);
          break;
        }
        case "candidate-for-name": label = words`${part(value.name)} candidate-for-name ${value.repo} basis ${value.basis}`; break;
        case "shares-evidence": label = words`${listed(distinct(value.parts.map(id => part(id))))} shares-evidence`; place = this.evidencePlace(value.evidence); break;
      }
      const { id: _relationId, ...relationIdentity } = relation;
      const key = this.key(relationIdentity);
      const attested = relation.attestations.map(attestation => {
        const parts = attestation.parts.map(id => this.parts.get(id)!);
        const categories = [...new Set(parts.flatMap(part => part.kind === "file-dependency" ? [part.category] : []))];
        const operations = parts.flatMap(part => part.kind === "workspace-link" ? part.operations ?? [] : []);
        const said = `${categories.length === 0 ? "" : `; category ${categories.join(", ")}`}${operations.length === 0 ? "" : `; calls changed operations ${operations.map(item => `${item.change} ${item.method} ${item.path}`).join(", ")} (not proof changed data is read)`}`;
        return { reads: attestation.reads.map(id => this.read(id)).join(", "), said, qualifiers: confidenceQualifiers(attestation.confidence ?? 1) };
      });
      const attestations = [...Map.groupBy(attested, ({ reads: _reads, ...alike }) => this.key(alike)).values()].map(alike => {
        const { said, qualifiers } = alike[0]!;
        return { key: this.key([key, "attested", alike]), label: `${alike.map(({ reads }) => reads).join(" and ")}${said}`, qualifiers };
      });
      const single = attestations.length === 1 ? attestations[0] : undefined;
      const children: Row[] = single === undefined ? attestations.map(attestation => ({ ...attestation, label: words`attested by ${attestation.label}` })) : [];
      const locations = relation.attestations.flatMap(attestation => (attestation.locations ?? []).map(location => ({ place: this.location(location), reads: attestation.reads })));
      for (const group of Map.groupBy(locations, item => this.key(item.place)).values()) {
        const place = group[0]!.place;
        const reads = [...new Set(group.flatMap(item => item.reads))].map(id => this.read(id));
        children.push({ key: this.key([key, "site", place]), place, label: `site ${reads.join(", ")}` });
      }
      const observations = grouped.get(relation.id) ?? [];
      const targetStated = value.kind === "module-dependence" && target !== undefined && observations.some(row => row.children?.some(child => plainText(child.label).startsWith("via ") && child.place !== undefined && child.place.repo === target!.repo && child.place.path === target!.path && child.place.origin === target!.origin));
      if (target !== undefined && !targetStated) children.unshift({ key: this.key([key, "target", target]), place: target, label: "target" });
      const notes: Partial<Record<typeof value.kind, string>> = { "file-import": `${attestations.length > 1 ? "categories per attestation; " : ""}not static/runtime evidence nor a symbol use`, "file-use": "not an import", "unresolved-file-name": "not a dependency", "module-dependence": "not proof of execution", "entrypoint-origin": "association, not a call chain", "workspace-match": "admitted link, not a consequence", "candidate-for-name": "candidate only", "shares-evidence": "same location, not causality" };
      const note = noted.has(value.kind) ? undefined : notes[value.kind];
      noted.add(value.kind);
      return { key, ...(place === undefined ? {} : { place }), label: words`L${index + 1} ${label}${note === undefined ? "" : ` (${note})`}`, ...(single === undefined ? {} : { qualifiers: [{ name: "attested", value: single.label }, ...single.qualifiers] }), children: [...children, ...observations], childrenAreAnswer: true };
    });
  }

  private connectionRows(grouped: ReadonlyMap<string, readonly Row[]>, relations: readonly Row[], direct: ReadonlySet<string>, directRelations: ReadonlySet<RelationId>): { rows: Row[]; mergedRelations: ReadonlySet<RelationId>; contextKeys: ReadonlySet<string> } {
    const candidates = this.graph.connections.map((connection, index) => ({ connection, index })).filter(({ connection }) => joinsSources(connection));
    const groups = Map.groupBy(candidates.filter(({ connection }) => connection.rule === "shared-support" && connection.relations.length === 1 && (grouped.get(connection.id)?.length ?? 0) === 0 && (direct.has(connection.id) || !directRelations.has(connection.relations[0]!))), ({ connection }) => `${connection.relations[0]!}\0${direct.has(connection.id)}`);
    const mergedRelations = new Set<RelationId>();
    const contextKeys = new Set<string>();
    const noted = new Set<string>();
    const notes: Partial<Record<Connection["rule"], string>> = { "change-dependent": "recorded dependence, not proof of breakage", "reached-handler": "seed associations stay those of the reach", "shared-file-import": "each category kept", "used-import": "recorded use, not proof of runtime dependence through this import", "shared-support": "same evidence, not causality; compatibility is not transitive" };
    const rowOf = (connection: Connection, index: number, inGroup: boolean): Row => {
      const support = [...new Set(connection.supports.map(item => this.source(item.source)))].join(", ");
      const relations = connection.relations.map(id => this.graph.relations[this.relationNumbers.get(id)! - 1]!);
      const represented = new Set(relations.flatMap(relation => {
        const value = relation.value;
        if (value.kind === "serves-entrypoint") return [value.entrypoint, value.handler];
        if (value.kind === "symbol-dependence") return [value.from, value.to];
        return value.kind === "workspace-match" ? [value.to.handler] : [];
      }));
      const context = !direct.has(connection.id);
      const references = distinct([...relations.map(relation => this.isRestated(relation) ? this.relationText(relation, context) : context && !directRelations.has(relation.id) ? relation.value.kind : this.relation(relation.id)), ...[...new Set(connection.entities ?? [])].filter(id => !represented.has(id)).map(id => context ? this.entityName(id) : this.entity(id)), ...this.unrelatedParts(connection).filter(id => !represented.has(this.entityOf(id)!)).map(id => context ? this.partText(id) : this.partReference(id))]);
      const { id: _connectionId, ...identity } = connection;
      const note = inGroup || noted.has(connection.rule) ? undefined : notes[connection.rule];
      if (!inGroup) noted.add(connection.rule);
      return { key: this.key(identity), label: words`C${index + 1} ${connection.rule}: ${listed(references)} [${support}]${note === undefined ? "" : ` (${note})`}`, children: grouped.get(connection.id) ?? [], childrenAreAnswer: true };
    };
    const rows = candidates.flatMap(({ connection, index }) => {
      const relation = connection.relations[0];
      const group = relation === undefined ? undefined : groups.get(`${relation}\0${direct.has(connection.id)}`);
      if (connection.rule !== "shared-support" || group === undefined || group.length < 2) {
        const row = rowOf(connection, index, false);
        if (!direct.has(connection.id)) contextKeys.add(row.key);
        return [row];
      }
      if (mergedRelations.has(relation!)) return [];
      mergedRelations.add(relation!);
      noted.add("shared-support");
      const original = relations[this.relationNumbers.get(relation!)! - 1]!;
      if (!direct.has(connection.id)) contextKeys.add(original.key);
      return [{ ...original, label: words`${original.label}; shared support ${group.map(item => `C${item.index + 1}`).join(", ")} (compatibility is not transitive)`, children: [...(original.children ?? []), ...group.map(item => rowOf(item.connection, item.index, true))], childrenAreAnswer: true as const }];
    });
    return { rows, mergedRelations, contextKeys };
  }

  /** The relations and connections that join a source with itself only: counted, since its own observations state them. */
  private restatedText(restated: ReadonlySet<RelationId>): string[] {
    const connections = this.graph.connections.filter(connection => !joinsSources(connection)).length;
    const counts = [...(restated.size === 0 ? [] : [`${restated.size} relations`]), ...(connections === 0 ? [] : [`${connections} connections`])];
    return counts.length === 0 ? [] : [`of one source, stated in its rows: ${counts.join(", ")}`];
  }

  private issueRow(issue: CompositionIssue): Row {
    const support = issue.sources.map(id => this.source(id)).join(", ");
    let label: Words;
    switch (issue.kind) {
      case "snapshot-difference": label = `snapshot-difference ${issue.repo}: ${issue.snapshots.map(id => `V${this.snapshotNumbers.get(id)!}`).join(", ")} (separate partitions)`; break;
      case "context-mismatch": label = `context-mismatch ${issue.field} ${issue.reason} (no connection combines them)`; break;
      case "ambiguous-declaration": label = `ambiguous-declaration ${this.anchorReference(issue.anchor)}: ${issue.candidates.map(id => this.partReference(id)).join(", ")} (left unresolved)`; break;
      case "conflicting-coordinate": label = `conflicting-coordinate ${issue.anchors.map(id => this.anchorReference(id)).join(", ")} (left unresolved)`; break;
      case "unresolved-endpoint": label = words`unresolved-endpoint ${this.partReference(issue.part)} → ${issue.target.symbol} in ${this.file(issue.target.file)} (no edge fabricated)`; break;
      case "missing-provenance": label = `missing-provenance ${issue.repo}${issue.side === undefined ? "" : ` ${issue.side}`}${issue.part === undefined ? "" : ` for ${this.partReference(issue.part)}`} (snapshot unproven; kept local)`; break;
      case "missing-origin-reference": label = `missing-origin-reference ${this.partReference(issue.part)} ${issue.table} index ${issue.index}`; break;
      case "missing-link-reference": label = `missing-link-reference ${this.partReference(issue.part)} reach position ${issue.position} ${issue.linkId}`; break;
      case "redacted-identity": label = `redacted-identity ${this.owner(issue.owner)}${issue.pointer === undefined ? "" : ` at ${issue.pointer}`} (joins blocked)`; break;
    }
    return { key: this.key(issue), label, qualifiers: [{ name: "sources", value: support }], counted: { as: issue.kind } };
  }

  present(): Presentation {
    const snapshots: Row[] = this.graph.snapshots.map((snapshot, index) => {
      const value = snapshot.value;
      const state = value.kind === "sha" ? value.sha : `live head ${value.head} state ${value.stateId}`;
      return { key: this.key([value, snapshot.identity]), label: `V${index + 1} ${value.repo} @ ${state}${snapshot.identity === "redacted" ? " (redacted identity)" : ""}` };
    });
    const neededReads = new Set<ReadId>([
      ...this.graph.parts.flatMap(part => part.supports.map(support => support.read)),
      ...this.graph.relations.flatMap(relation => relation.attestations.flatMap(attestation => attestation.reads)),
      ...this.graph.reads.filter(read => read.analysis.status !== "complete" || read.evidence.length > 0).map(read => read.id),
      ...[...this.graph.files, ...this.graph.evidence].flatMap(record => record.origin.kind === "query-context" ? [record.origin.read] : []),
    ]);
    const contexts: Row[] = [];
    const field = <T>(name: string, valueOf: (read: CompositionGraph["reads"][number]) => T, label: (value: T) => string, always: boolean) => {
      const groups = Map.groupBy(this.graph.reads, read => this.key(valueOf(read)));
      if (groups.size === 1 && !always) return;
      if (groups.size > 1) for (const read of this.graph.reads) neededReads.add(read.id);
      for (const group of groups.values()) {
        const first = group[0]!;
        const shown = label(valueOf(first));
        const text = shown === "" && groups.size > 1 ? "session scope" : shown;
        if (text === "") continue;
        const key = this.key(Object.fromEntries(Object.entries(first).filter(([field]) => field !== "id")));
        contexts.push({ key: `${key}\0context\0${name}`, label: `${text}${groups.size === 1 ? "" : ` (${group.map(read => this.read(read.id)).join(", ")})`}` });
      }
    };
    field("trust", read => read.inputs.trust, value => `trust ${value}`, true);
    field("scope", read => read.inputs.declaredScope, scope => [
      ...(this.key([scope.languages, scope.frameworks]) === this.key([SESSION_SCOPE.languages, SESSION_SCOPE.frameworks]) || scope.languages.length === 0 ? [] : [`languages ${scope.languages.join(", ")}`]),
      ...(this.key([scope.languages, scope.frameworks]) === this.key([SESSION_SCOPE.languages, SESSION_SCOPE.frameworks]) || scope.frameworks.length === 0 ? [] : [`frameworks ${scope.frameworks.join(", ")}`]),
      ...(scope.include.length === 0 ? [] : [`include ${scope.include.join(", ")}`]),
      ...(scope.exclude.length === 0 ? [] : [`exclude ${scope.exclude.join(", ")}`]),
      ...(scope.ignored === undefined ? [] : [`ignored ${scope.ignored}`]),
    ].join("; "), true);
    field("producer", read => read.producer, value => `producer ${value.name} ${value.version}`, false);
    field("schema", read => read.schema, value => `schema ${value}`, false);
    const reads: Row[] = this.graph.reads.filter(read => neededReads.has(read.id)).map(read => ({
      key: this.key(Object.fromEntries(Object.entries(read).filter(([field]) => field !== "id"))),
      label: `${this.read(read.id)} ${this.source(read.source)}/${this.owner(read.owner)}${read.analysis.status === "complete" ? "" : `: ${read.analysis.status}${read.analysis.status === "unknown" ? ` (${read.analysis.reason})` : ""}`}`,
      evidence: read.evidence.map(id => this.evidencePlace(id)),
    }));
    const asking = new Set(this.graph.reads.filter(read => {
      const config = read.inputs.declaredConfig;
      return config.targets !== undefined || config.files !== undefined || config.focus !== undefined || config.changed !== undefined;
    }).map(read => read.source));
    const directConnections = new Set(this.graph.connections.filter(connection => asking.size === 0 || connection.supports.some(support => asking.has(support.source))).map(connection => connection.id));
    const joined = new Set(this.graph.connections.filter(connection => directConnections.has(connection.id)).flatMap(connection => connection.relations));
    const directRelations = new Set(this.graph.relations.filter(relation => asking.size === 0 || joined.has(relation.id) || relation.attestations.some(attestation => attestation.reads.some(id => asking.has(this.reads.get(id)!.source)))).map(relation => relation.id));
    const restated = new Set(this.graph.relations.filter(relation => this.isRestated(relation)).map(relation => relation.id));
    const connected = new Set(this.graph.connections.filter(connection => directConnections.has(connection.id)).flatMap(connection => connection.parts));
    for (const relation of this.graph.relations) if (directRelations.has(relation.id)) for (const part of [...relation.attestations.flatMap(attestation => attestation.parts), ...endsOf(relation)]) connected.add(part);
    for (const issue of this.result.coverage.issues) for (const part of issueParts(issue)) connected.add(part);
    for (const relation of this.graph.relations) if (relation.value.kind === "shares-evidence" && relation.value.parts.every(part => connected.has(part))) directRelations.add(relation.id);
    this.shownRelations = new Set([...directRelations].filter(id => !restated.has(id)));
    const direct = (part: Part) => asking.size === 0 || part.supports.some(item => asking.has(item.source)) || connected.has(part.id) || part.kind === "impact-context" || part.kind === "unknown-finding" || (part.kind === "entrypoint" && part.entry.kind === "ui-route" && part.entry.component === "unknown");
    const referenced = new Set<PartId>(this.graph.connections.filter(joinsSources).flatMap(connection => this.unrelatedParts(connection)));
    for (const issue of this.result.coverage.issues) for (const part of issueParts(issue)) referenced.add(part);
    for (const relation of this.graph.relations) if (!restated.has(relation.id)) for (const part of endsOf(relation)) referenced.add(part);
    for (const part of this.graph.parts) if (part.kind === "module-reach") for (const origin of part.origins) if (origin.status === "present") referenced.add(origin.part);
    const observations = this.graph.parts.map((part, index) => {
      const { id: _id, ...payload } = part;
      const key = this.key(payload);
      const { counted, ...row } = this.partRow(part, !direct(part), direct(part) && this.subjectOf(part) !== undefined);
      const isCited = referenced.has(part.id) && this.partReference(part.id).startsWith("P");
      return { part, row: within(key, { ...row, label: isCited ? words`P${index + 1} ${row.label}` : row.label, ...(counted === undefined || isCited ? {} : { counted }) }) };
    });
    const directPartRelations = new Map<PartId, RelationRecord>();
    const directPartConnections = new Map<PartId, Connection>();
    for (const connection of this.graph.connections) if (directConnections.has(connection.id) && joinsSources(connection)) for (const part of connection.parts) if (!directPartConnections.has(part)) directPartConnections.set(part, connection);
    for (const relation of this.graph.relations) if (directRelations.has(relation.id)) for (const attestation of relation.attestations) for (const part of attestation.parts) {
      const existing = directPartRelations.get(part);
      if (existing === undefined || (this.parts.get(part)?.kind === "workspace-link" && relation.value.kind === "workspace-match" && existing.value.kind !== "workspace-match")) directPartRelations.set(part, relation);
    }
    const byEntity = new Map<EntityId, Row[]>();
    const ownedByEntity = new Map<EntityId, Extract<Part, { kind: "entrypoint" }>[]>();
    const directEntities = new Set<EntityId>();
    const byAnchor = new Map<AnchorId, Row[]>();
    const entityKinds = new Map<EntityId, string[]>();
    const anchorKinds = new Map<AnchorId, string[]>();
    const outlineFiles: Row[] = [];
    const byRelation = new Map<RelationId, Row[]>();
    const byConnection = new Map<string, Row[]>();
    const ungrouped: typeof observations = [];
    for (const item of observations) {
      const entrypoint = item.part.kind === "entrypoint" ? this.partEntities.get(item.part.id) : undefined;
      if (item.part.kind === "entrypoint" && entrypoint !== undefined) {
        append(ownedByEntity, entrypoint, item.part);
        if (direct(item.part)) directEntities.add(entrypoint);
        continue;
      }
      if (this.isLeftToAnswer(item.part) && !referenced.has(item.part.id)) continue;
      if (!direct(item.part)) {
        const relation = this.partRelations.get(item.part.id);
        if (relation !== undefined && !directRelations.has(relation.id) && !restated.has(relation.id)) append(byRelation, relation.id, item.row);
        else ungrouped.push(item);
        continue;
      }
      if (item.part.kind === "outline-file") { outlineFiles.push(item.row); continue; }
      const subject = this.subjectOf(item.part);
      if (subject !== undefined && item.part.kind === "seed" && item.part.basis === "requested") { directEntities.add(subject); continue; }
      if (subject !== undefined) { append(byEntity, subject, item.row); continue; }
      let entity = item.part.kind === "outline-declaration" ? undefined : this.partEntities.get(item.part.id);
      const anchor = item.part.kind === "outline-declaration" ? item.part.anchor : undefined;
      const binding = anchor === undefined ? undefined : this.bindings.get(anchor);
      if (entity === undefined && binding?.status === "resolved") entity = binding.entity;
      if (item.part.kind === "outline-declaration" && item.part.uses === undefined && item.part.unproved !== true) {
        const kind = `${item.part.kindName} ${[...new Set(item.part.supports.map(support => this.read(support.read)))].join(", ")}`;
        if (entity !== undefined) { append(entityKinds, entity, kind); continue; }
        if (anchor !== undefined) { append(anchorKinds, anchor, kind); continue; }
      }
      if (entity !== undefined) { append(byEntity, entity, item.row); continue; }
      if (anchor !== undefined) { append(byAnchor, anchor, item.row); continue; }
      const relation = directPartRelations.get(item.part.id);
      if (relation !== undefined && item.part.kind === "file-dependency") continue;
      if (relation !== undefined && !restated.has(relation.id)) {
        let row = item.row;
        if (item.part.kind === "workspace-link" && relation.value.kind === "workspace-match") {
          const link = item.part.link;
          const operations = item.part.operations?.map(operation => `${operation.change} ${operation.method} ${operation.path}${operation.parts === undefined ? "" : ` (${operation.parts.join(", ")})`}`).join(", ");
          const reach = item.part.reach?.map(reference => reference.status === "present" ? "present" : `missing ${reference.linkId}`).join(", ");
          const { place: _place, ...rest } = row;
          row = { ...rest, label: `P${this.partNumbers.get(item.part.id)!} link ${link.id}${item.part.direction === undefined ? "" : ` ${item.part.direction}`}${link.deferred === true ? " deferred" : ""}${link.drift === undefined ? "" : ` ${driftText(link.drift)}`}${reach === undefined ? "" : `; reach ${reach || "none"}`}${operations === undefined ? "" : `; calls changed operations ${operations} (not proof changed data is read)`}` };
        }
        const support = [...new Set(item.part.supports.map(item => this.read(item.read)))].join(", ");
        const attested = relation.attestations.length === 1 ? relation.attestations[0]!.reads.map(id => this.read(id)).join(", ") : undefined;
        if (support === attested && row.qualifiers !== undefined) {
          const confidence = relation.attestations[0]!.confidence;
          row = { ...row, qualifiers: row.qualifiers.filter(qualifier => (qualifier.name !== support || qualifier.value !== undefined) && (qualifier.name !== "confidence" || confidence === undefined || qualifier.value !== String(confidence))) };
        }
        append(byRelation, relation.id, row);
        continue;
      }
      const connection = directPartConnections.get(item.part.id);
      if (connection !== undefined) { append(byConnection, connection.id, item.row); continue; }
      ungrouped.push(item);
    }
    for (const entity of byEntity.keys()) directEntities.add(entity);
    const directAnchors = new Set<AnchorId>(byAnchor.keys());
    for (const entity of this.graph.entities) {
      if (asking.size === 0 || (entity.kind === "declaration" && entity.anchors.some(id => this.anchors.get(id)!.supports.some(support => asking.has(support.source))))) directEntities.add(entity.id);
    }
    for (const connection of this.graph.connections) if (directConnections.has(connection.id)) for (const entity of connection.entities ?? []) directEntities.add(entity);
    for (const relation of this.graph.relations) if (directRelations.has(relation.id)) {
      const value = relation.value;
      if (value.kind === "serves-entrypoint") { directEntities.add(value.entrypoint); directEntities.add(value.handler); }
      if (value.kind === "symbol-dependence") { directEntities.add(value.from); directEntities.add(value.to); }
      if (value.kind === "workspace-match") directEntities.add(value.to.handler);
    }
    for (const issue of this.result.coverage.issues) {
      if (issue.kind === "ambiguous-declaration") directAnchors.add(issue.anchor);
      if (issue.kind === "conflicting-coordinate") for (const anchor of issue.anchors) directAnchors.add(anchor);
    }
    for (const entity of this.graph.entities) if (directEntities.has(entity.id) && entity.kind === "entrypoint") {
      const identity = entity.identity;
      if (identity.kind !== "ui-route") directEntities.add(identity.handler);
      else if (identity.component !== "unknown") directEntities.add(identity.component);
    }
    const subjects = this.entityRows(byEntity, ownedByEntity, entityKinds);
    const anchors = this.unboundAnchorRows(byAnchor, anchorKinds);
    const anchorOwners = new Map(this.graph.anchors.map(anchor => { const { id, ...identity } = anchor; return [this.key(identity), id] as const; }));
    const relations = this.relationRows(byRelation, directRelations, directEntities);
    const connections = this.connectionRows(byConnection, relations, directConnections, directRelations);
    const sections: Section[] = [
      { id: "graph.snapshots", title: "snapshots", role: "answer", layout: "list", rows: snapshots },
      { id: "graph.sources", title: "sources", role: "answer", layout: "list", rows: this.sourceRows() },
      { id: "delivery[].repositoryRoots", title: "repository roots", role: "context", layout: "list", rows: this.cloneRows() },
      { id: "graph.reads", title: "reads", role: "answer", layout: "list", rows: reads },
      { id: "graph.reads", title: "context", role: "answer", layout: "list", unit: "statements about the reads", rows: contexts },
      { id: "graph.entities", title: "subjects", role: "answer", layout: "by-file", unit: "subjects", rows: [...subjects.filter((_, index) => directEntities.has(this.graph.entities[index]!.id)), ...outlineFiles] },
      { id: "graph.anchors", title: "unbound declarations", role: "answer", layout: "by-file", unit: "unbound declarations", rows: anchors.filter(row => directAnchors.has(anchorOwners.get(row.key)!)) },
      { id: "graph.entities", title: "other subjects", role: "context", layout: "by-file", unit: "other subjects", rows: subjects.filter((_, index) => !directEntities.has(this.graph.entities[index]!.id)) },
      { id: "graph.anchors", title: "other unbound declarations", role: "context", layout: "by-file", unit: "other unbound declarations", rows: anchors.filter(row => !directAnchors.has(anchorOwners.get(row.key)!)) },
      { id: "graph.connections", title: "connections", role: "answer", layout: "list", primary: true, unit: "connections", rows: connections.rows.filter(row => !connections.contextKeys.has(row.key)) },
      { id: "graph.relations", title: "relations", role: "answer", layout: "list", unit: "relations", rows: relations.filter((_, index) => directRelations.has(this.graph.relations[index]!.id) && !restated.has(this.graph.relations[index]!.id) && !connections.mergedRelations.has(this.graph.relations[index]!.id)) },
      { id: "graph.connections", title: "other connections", role: "context", layout: "list", unit: "other connections", rows: connections.rows.filter(row => connections.contextKeys.has(row.key)) },
      { id: "graph.relations", title: "other relations", role: "context", layout: "list", unit: "other relations", rows: relations.filter((_, index) => !directRelations.has(this.graph.relations[index]!.id) && !restated.has(this.graph.relations[index]!.id) && !connections.mergedRelations.has(this.graph.relations[index]!.id)) },
      { id: "graph.parts", title: "observations", role: "answer", layout: "by-file", unit: "observations", rows: ungrouped.filter(item => direct(item.part)).map(item => item.row) },
      { id: "graph.parts", title: "enumeration context", role: "context", layout: "by-file", unit: "other observations", rows: ungrouped.filter(item => !direct(item.part)).map(item => item.row) },
      { id: "coverage.issues", title: "issues", role: "completeness", layout: "list", rows: this.result.coverage.issues.map(issue => this.issueRow(issue)) },
      ...this.graph.reads.flatMap(read => {
        if (read.analysis.status !== "partial" || read.analysis.cuts === undefined) return [];
        const section = cutSection(read.analysis.cuts, "graph.reads", `cuts ${this.read(read.id)}`);
        const diagnostics = new Map(read.analysis.cuts.flatMap(cut => cut.dependency === undefined ? [] : [[cutSection([cut]).rows[0]!.key, dependencyDiagnosticText(cut.dependency)] as const]));
        const owner = this.key(Object.fromEntries(Object.entries(read).filter(([field]) => field !== "id")));
        const namespace = (row: Row): Row => ({ ...row, key: `${owner}\0${row.key}`, ...(row.children === undefined ? {} : { children: row.children.map(namespace) }) });
        const importer = this.sources.get(read.source)?.family === "importers";
        const places = importer ? section.rows.flatMap(row => (row.children ?? []).map(child => namespace({ ...child, qualifiers: [{ name: "cut", value: row.label }] }))) : [];
        const rows = section.rows.map(row => {
          const { children: _children, ...withoutPlaces } = row;
          const selected = importer ? withoutPlaces : row;
          return namespace(diagnostics.has(row.key) ? { ...selected, label: words`${selected.label}: ${diagnostics.get(row.key)!}` } : selected);
        });
        return [{ ...section, rows }, ...(places.length === 0 ? [] : [{ id: "graph.reads", title: `importer cut places ${this.read(read.id)}`, role: "context" as const, layout: "list" as const, rows: places }])];
      }),
    ];
    const { coverage, verification } = this.result;
    const unmarked = [...this.primaryOrigins].filter(([repo]) => (this.originsByRepo.get(repo)?.size ?? 0) > 1).map(([repo, origin]) => `${repo} ${origin}`);
    const presented = this.originsByRepo.size === 1 ? sections.map(section => ({ ...section, rows: section.rows.map(withoutRepository) })) : sections;
    return { status: [`reads: ${coverage.reads.complete} complete, ${coverage.reads.partial} partial, ${coverage.reads.unknown} unknown`, ...(unmarked.length === 0 ? [] : [`unmarked: ${unmarked.join(", ")}`]), ...this.restatedText(restated), ...(verification.status === "unavailable" ? [`verification unavailable (${verification.reason})`] : [])], snapshots: [], sections: presented };
  }
}

export const present = (result: CompositionResult): Presentation => new CompositionPresentation(result).present();
