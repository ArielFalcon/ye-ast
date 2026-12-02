import { formatAccessPath } from "../../../core/domain/contracts/access-path.ts";
import type { PublicReadOwner } from "../../../core/domain/composition/source-read.ts";
import type { BasePathKeys } from "../../../core/domain/entrypoints/http-route.ts";
import { canonicalJson } from "../../../core/domain/shared/canonical-json.ts";
import { compareText } from "../../../core/domain/shared/code-node.ts";
import type { AnchorId, ComparisonRef, CompositionIssue, CompositionGraph, EntityId, EvidenceId, EvidenceOrigin, FileId, Part, PartId, Support, CallLocation, RelationId, RelationRecord, Connection, SnapshotRecord, ReadId, ReadOwner, SnapshotId, SourceId } from "../../../core/ports/evidence-composition.port.ts";
import type { CompositionResult } from "../../composition-contract.ts";
import { dependencyDiagnosticText, driftText, effectText, statedRequestText, unresolvedLabel } from "../../presentation.ts";
import { SESSION_SCOPE } from "../../presentation-context.ts";
import type { Place, Presentation, Row, Section } from "../model.ts";
import { cutSection, qualifiedEvidence } from "../rows.ts";

function append<K, V>(groups: Map<K, V[]>, key: K, value: V): void {
  const values = groups.get(key);
  if (values === undefined) groups.set(key, [value]);
  else values.push(value);
}

class CompositionPresentation {
  private readonly graph: CompositionGraph;
  private readonly files;
  private readonly anchors;
  private readonly entities;
  private readonly evidence;
  private readonly evidenceNumbers;
  private readonly reads;
  private readonly parts;
  private readonly relationNumbers;
  private readonly partNumbers;
  private readonly partRelations = new Map<PartId, RelationRecord>();
  private readonly sharedPlaces = new Map<string, RelationId>();
  private shownRelations: ReadonlySet<RelationId> = new Set();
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
  private readonly originsByRepo = new Map<string, Set<string>>();
  private readonly primaryOrigins = new Map<string, string>();
  private readonly listedFiles = new Map<SourceId, Set<string>>();

  constructor(private readonly result: CompositionResult) {
    this.graph = result.graph;
    this.files = new Map(this.graph.files.map(item => [item.id, item]));
    this.anchors = new Map(this.graph.anchors.map(item => [item.id, item]));
    this.entities = new Map(this.graph.entities.map(item => [item.id, item]));
    this.evidence = new Map(this.graph.evidence.map(item => [item.id, item]));
    this.evidenceNumbers = new Map(this.graph.evidence.map((item, index) => [item.id, index + 1]));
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
    for (const part of this.graph.parts) if (part.kind === "outline-file" || part.kind === "unheld-file" || part.kind === "file-query") for (const support of part.supports) {
      const files = this.listedFiles.get(support.source) ?? new Set<string>();
      files.add(this.files.get(part.file)!.path);
      this.listedFiles.set(support.source, files);
    }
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

  private entryEvidenceReference(part: Extract<Part, { kind: "entrypoint" }>, id: EvidenceId, context: boolean): string {
    const shared = this.sharedPlace(id, part.id);
    if (shared !== undefined) return shared;
    const handler = part.entry.kind === "ui-route" ? part.entry.component : part.entry.handler;
    if (!context && handler !== "unknown" && this.bindings.get(handler)?.status === "resolved") {
      const { symbol: _symbol, ...place } = this.anchor(handler);
      if (this.key(place) === this.key(this.evidencePlace(id))) return this.anchorReference(handler);
    }
    return `E${this.evidenceNumbers.get(id)!}`;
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

  private partRow(part: Part, context = false): Row {
    const anchorReference = (id: AnchorId) => context ? this.anchor(id).symbol : this.anchorReference(id);
    const support = [...new Set(part.supports.map(item => this.read(item.read)))].join(", ");
    const provenance = part.supports;
    switch (part.kind) {
      case "entrypoint": {
        const entry = part.entry;
        const handler = entry.kind === "ui-route" ? entry.component : entry.handler;
        const anchor = handler === "unknown" ? undefined : this.anchor(handler);
        let description: string;
        let attributes = "";
        switch (entry.kind) {
          case "http-route": {
            const base = entry.basePath;
            const keys = (value: BasePathKeys) => Object.entries(value).toSorted(([a], [b]) => compareText(a, b)).map(([name, text]) => `${name}=${text}`).join(", ") || "none";
            const paths = base.status === "unknown" ? `unknown (${base.reason})` : [`default ${keys(base.value.default)}`, ...Object.entries(base.value.profiles).toSorted(([a], [b]) => compareText(a, b)).map(([profile, value]) => `${profile} ${keys(value)}`)].join("; ");
            description = `${entry.method} ${entry.path}${entry.version === undefined ? "" : ` v${entry.version}`}`;
            attributes = `; basePath ${paths}`;
            break;
          }
          case "ui-route": description = `${entry.path}${entry.outlet === undefined ? "" : ` outlet ${entry.outlet}`}`; break;
          case "listener": description = `${entry.protocol} ${entry.destination}`; break;
          case "job": description = `${entry.trigger.attribute}=${entry.trigger.value}`; break;
          case "callback": description = `${entry.contract.type}${entry.contract.member === undefined ? "" : `.${entry.contract.member}`}`; break;
        }
        const groups = entry.kind === "ui-route" ? [["guard", entry.guards], ["resolver", entry.resolvers ?? []], ["leave guard", entry.exitGuards ?? []]] as const : [];
        const children: Row[] = groups.flatMap(([kind, guards]) => guards.map(guard => ({ key: this.key([part.kind, entry.name, kind, guard, provenance]), label: `${kind} ${guard.name}${guard.external === true ? " (external)" : ""}`, ...(guard.path === undefined ? {} : { place: { path: guard.path, ...(anchor?.repo === undefined ? {} : { repo: anchor.repo }), ...(anchor?.origin === undefined ? {} : { origin: anchor.origin }) } }) })));
        const entity = context ? undefined : this.partEntities.get(part.id);
        const key = this.key([part.kind, entry, provenance]);
        const baseEvidence = entry.kind === "http-route" ? entry.basePath.evidence : [];
        const evidence = [...new Set([...part.evidence, ...baseEvidence])];
        const reference = (id: EvidenceId) => this.entryEvidenceReference(part, id, context);
        const catalog = entity === undefined ? evidence.filter(id => reference(id).startsWith("E")).map(id => ({ key: this.key([key, "evidence", id]), place: this.evidencePlace(id), label: `E${this.evidenceNumbers.get(id)!}` })) : [];
        const route = part.evidence.length === 0 ? "none" : part.evidence.map(reference).join(", ");
        const same = entry.kind === "http-route" && canonicalJson(part.evidence) === canonicalJson(baseEvidence);
        const claims = same ? [{ name: "route+basePath", value: route }] : [
          { name: "route", value: route },
          ...(entry.kind !== "http-route" ? [] : [{ name: "basePath", value: baseEvidence.length === 0 ? "none" : baseEvidence.map(reference).join(", ") }]),
        ];
        return { key, label: `${entity === undefined ? `${entry.kind} ${entry.name}: ${description}${attributes}` : `observation${attributes}`}${entity !== undefined ? "" : handler === "unknown" ? "; component unknown" : `; handler ${anchorReference(handler)}`}`, qualifiers: [{ name: support }, ...claims], children: [...catalog, ...children], childrenAreAnswer: true };
      }
      case "entrypoint-reach": {
        const anchor = this.anchor(part.handler);
        const key = this.key([part.kind, anchor, part.kindName, part.name, part.depth, provenance]);
        const children: Row[] = part.kindName === "unknown" ? part.observations.map(observation => {
          const [place, ...evidence] = observation.evidence.map(id => this.evidencePlace(id));
          return { key: this.key([key, observation.reason, place, evidence]), ...(place === undefined ? {} : { place }), label: `unknown (${observation.reason})`, evidence };
        }) : [];
        return { key, label: `reached ${part.kindName} ${part.name ?? "(unnamed)"}; handler ${anchorReference(part.handler)}; seeds ${part.seeds.map(seed => seed.status === "present" ? `#${seed.index}` : `#${seed.index} missing`).join(", ") || "none"}`, qualifiers: [{ name: "depth", value: String(part.depth) }, { name: "confidence", value: String(part.confidence) }, { name: support }], children, childrenAreAnswer: true };
      }
      case "entrypoint-change": {
        const anchor = this.anchor(part.handler);
        return { key: this.key([part.kind, anchor, part.change, part.kindName, part.name, provenance]), label: `${part.change} ${part.kindName} ${part.name}; handler ${anchorReference(part.handler)}${this.comparison(part.comparison, part.supports)}`, qualifiers: [{ name: support }] };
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
        return { key, place: file, label: `module ${part.side}; origins ${part.origins.map(origin => origin.status === "present" ? `#${origin.index}` : `#${origin.index} missing`).join(", ") || "none"}`, qualifiers: [{ name: "depth", value: String(part.depth) }, { name: support }], ...(via === undefined ? {} : { childrenAreAnswer: true, children: [{ key: this.key([key, "via", via]), place: { ...file, path: via.file, line: via.line }, label: `via ${via.kind} ${JSON.stringify(via.specifier)}${via.typeOnly ? " type-only" : ""}${via.form === undefined ? "" : ` ${via.form}`}` }] }) };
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
        const children: Row[] = [
          ...(part.leaves ?? []).map(leaf => { const place = this.anchor(leaf.anchor); return { key: this.key([key, "leaf", place, leaf.deferred]), place, label: `leaf ${place.symbol}${leaf.deferred === true ? " deferred" : ""}` }; }),
          ...(part.alternatives ?? []).map(id => { const place = this.anchor(id); return { key: this.key([key, "alternative", place]), place, label: `dispatch ${place.symbol}` }; }),
          ...(part.external ?? []).map(group => ({ key: this.key([key, "external", group]), label: `external ${group.kind === "import" ? group.module : group.kind}: ${group.names.join(", ")}` })),
          ...(part.effects ?? []).map(effect => {
            const shared = context ? undefined : this.sharedPlace(effect.place, part.id);
            const place = effect.place === undefined ? { ...this.file(this.anchors.get(part.anchor)!.file), line: effect.line, ...(effect.column === undefined ? {} : { column: effect.column }) } : this.evidencePlace(effect.place);
            return { key: this.key([key, "effect", effect]), ...(shared === undefined ? { place } : {}), label: `${effectText(effect)}${shared === undefined ? "" : ` at ${shared}`}` };
          }),
          ...(part.unresolvedEffects ?? []).map(site => ({ key: this.key([key, "unresolved", site]), place: { ...this.file(this.anchors.get(part.anchor)!.file), line: site.line }, label: `unresolved request ${statedRequestText(site)}${site.deferred === true ? " deferred" : ""}` })),
        ];
        const qualifiers = [{ name: "depth", value: String(part.depth) }, ...(part.parent === undefined ? [] : [{ name: "parent", value: `#${part.parent}` }]), ...(part.at === undefined ? [] : [{ name: "at", value: `${part.at.line}${part.at.column === undefined ? "" : `:${part.at.column}`}` }]), ...(part.via === undefined ? [] : [{ name: "via", value: part.via }]), ...(part.deferred === true ? [{ name: "deferred" }] : []), ...(part.seen === undefined ? [] : [{ name: "seen", value: `#${part.seen}` }]), { name: support }];
        return { key, label: `trace #${part.step} ${anchorReference(part.anchor)} [${part.kindName}]`, qualifiers, children, childrenAreAnswer: true };
      }
      case "trace-root": return { key: this.key([part.kind, part.target, part.steps, provenance]), label: `trace root ${JSON.stringify(part.target)} selects ${part.steps.map(step => `#${step}`).join(", ") || "nothing"}`, qualifiers: [{ name: support }] };
      case "reading-range": {
        const file = this.file(part.file);
        const place = { ...file, line: part.start, endLine: part.end };
        return { key: this.key([part.kind, place, part.steps, provenance]), place, label: `reading range for ${part.steps.map(step => `#${step}`).join(", ")}`, qualifiers: [{ name: support }] };
      }
      case "outward-name": {
        const evidence = part.evidence.map(id => this.evidencePlace(id));
        return { key: this.key([part.kind, part.name, part.kindName, part.origin, part.disposition, provenance]), label: `${part.disposition} outward ${part.kindName} ${JSON.stringify(part.name)}`, evidence, qualifiers: [{ name: "origin", value: this.origin(part.origin) }, { name: support }] };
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
        return { key, ...(shared === undefined ? { place } : {}), label: `link ${link.id}${shared === undefined ? "" : ` at ${shared}`}${part.direction === undefined ? "" : ` ${part.direction}`}: ${link.from.symbol} → ${link.to.repo} ${link.to.kind} ${link.to.name}; handler ${anchorReference(link.to.handler)} basis ${link.basis} ${link.transport}${link.profiles === undefined ? "" : ` profiles ${link.profiles.join(", ")}`}${link.authority === undefined ? " base-url undecided" : ""}${link.drift === undefined ? "" : ` ${driftText(link.drift)}`}${link.deferred === true ? " deferred" : ""}${reach === undefined ? "" : `; reach ${reach || "none"}`}${operations === undefined ? "" : `; calls changed operations ${operations} (not proof changed data is read)`}`, qualifiers: [{ name: "confidence", value: String(link.confidence) }, { name: support }], children: issued, childrenAreAnswer: true };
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
        return { key, label: `${part.kindName} ${JSON.stringify(part.subject)} (${part.decisionId})${part.required ? " required" : ""}${part.allowsFreeText ? "; free text allowed" : ""}${part.outwardKinds === undefined ? "" : `; outward kinds ${part.outwardKinds.join(", ")}`}; context ${this.read(part.context)}`, evidence: part.evidence.map(id => this.evidencePlace(id)), qualifiers: [{ name: support }], childrenAreAnswer: true, children: part.options.map(option => ({ key: this.key([key, option]), label: `option ${JSON.stringify(option.value)}${option.basis === undefined ? "" : ` basis ${option.basis}`}${option.recommended ? " recommended" : ""}`, evidence: option.evidence.map(id => this.evidencePlace(id)) })) };
      }
      case "impact-context": return { key: this.key([part.kind, part.mergeBase, part.changedEntrypoints, part.changedContracts, provenance]), label: `impact ${this.read(part.owner)}: ${part.mergeBase === undefined ? "no merge base" : `diff ${this.revision(this.snapshotsById.get(this.reads.get(part.owner)!.snapshot)!.value.repo, part.mergeBase)}..V${this.snapshotNumbers.get(this.reads.get(part.owner)!.snapshot)}`}; entrypoint changes ${part.changedEntrypoints.state === "absent" ? "not provided" : part.changedEntrypoints.count}; contract changes ${part.changedContracts.state === "absent" ? "not provided" : part.changedContracts.count}` };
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
        return { key: this.key([part.kind, part.reason, place, evidence, provenance]), label: `unknown ${subject}finding (${part.reason})`, ...(place === undefined ? {} : { place }), evidence, qualifiers: [{ name: support }] };
      }
      case "seed": {
        const anchor = this.anchor(part.anchor);
        return { key: this.key([part.kind, anchor, part.basis, provenance]), label: `${part.basis === "requested" ? "requested target" : `seed ${part.basis}`} ${anchorReference(part.anchor)}${this.comparison(part.comparison, part.supports)}`, qualifiers: [{ name: support }] };
      }
      case "symbol-reach": {
        const anchor = this.anchor(part.anchor);
        const key = this.key([part.kind, anchor, part.depth, part.confidence, part.via, provenance]);
        const via = part.via;
        const relation = this.partRelations.get(part.id);
        const target = relation?.value.kind === "symbol-dependence" ? this.entities.get(relation.value.to) : undefined;
        const named = via !== undefined && target?.kind === "declaration" && target.anchors.some(id => { const anchor = this.anchors.get(id)!; return anchor.file === via.target.file && anchor.symbol === via.target.symbol; }) ? this.entity(target.id) : undefined;
        return { key, label: `reached ${anchorReference(part.anchor)} [${part.kindName}]`, qualifiers: [{ name: "depth", value: String(part.depth) }, { name: "confidence", value: String(part.confidence) }, { name: "fan-in", value: String(part.fanIn) }, { name: support }], ...(via === undefined ? {} : { childrenAreAnswer: true, children: [{ key: `${key}\0via`, ...(named === undefined ? { place: this.file(via.target.file) } : {}), label: `via ${via.target.symbol}${named === undefined ? "" : ` ${named}`} basis ${via.basis}${via.lines === undefined ? "" : ` lines ${via.lines.join(", ")}`}` }] }) };
      }
    }
  }

  private sourceRows(): Row[] {
    const roots = new Map<string, { repo: string; path: string; sources: SourceId[] }>();
    const ordered = this.graph.sources.toSorted((a, b) => a.requestIndex - b.requestIndex);
    const deliveryBySource = new Map((this.result.delivery ?? []).map(item => [item.source, item]));
    for (const source of ordered) for (const root of deliveryBySource.get(source.id)?.repositoryRoots ?? []) {
      const key = this.key([root.repo, root.path]);
      const entry = roots.get(key) ?? { ...root, sources: [] };
      entry.sources.push(source.id);
      roots.set(key, entry);
    }
    const pathsByRepo = Map.groupBy([...roots.values()], root => root.repo);
    const rootsByOwner = Map.groupBy([...roots.values()], root => root.sources[0]!);
    return ordered.map(source => {
      const read = this.reads.get(source.rootRead)!;
      const request = this.result.requests[source.requestIndex];
      const status = source.analysis.status === "unknown" ? `unknown (${source.analysis.reason})` : source.analysis.status;
      const snapshots = source.snapshotVector.map(item => `V${this.snapshotNumbers.get(item.snapshot)}`).join(", ");
      const branch = "branch" in source ? `/${source.branch}` : "";
      const config = read.inputs.declaredConfig;
      const unlistedFiles = config.files?.filter(file => !this.listedFiles.get(source.id)?.has(file));
      const selection = [config.changed === undefined ? undefined : `changed ${config.changed.join(", ")}`, config.targets === undefined ? undefined : `targets ${config.targets.join(", ")}`, config.focus === undefined ? undefined : `focus ${config.focus.join(", ")}`, unlistedFiles === undefined || unlistedFiles.length === 0 ? undefined : `files ${unlistedFiles.join(", ")}`, config.walk === undefined ? undefined : `walk ${Object.entries(config.walk).map(([name, value]) => `${name} ${value}`).join(", ")}`, config.exportBudget === undefined ? undefined : `export budget ${config.exportBudget.maxEntries} entries/${config.exportBudget.maxBytes} bytes`].filter(item => item !== undefined);
      const { id: _sourceId, requestIndex: _requestIndex, ...sourceIdentity } = source;
      const key = this.key(sourceIdentity);
      const delivery = deliveryBySource.get(source.id);
      const children: Row[] = [];
      if (delivery?.live !== undefined) children.push({ key: this.key([key, "live", delivery.live]), label: `live: changed after state ${delivery.live.stateId}: ${delivery.live.changed.join(", ")}` });
      for (const notice of delivery?.workspaceLive ?? []) children.push({ key: this.key([key, "workspace-live", notice]), label: notice.kind === "stale" ? `${notice.repo}: changed after state ${notice.notice.stateId}: ${notice.notice.changed.join(", ")}` : `${notice.repo}: staleness unavailable (${notice.cause.kind})` });
      for (const remote of delivery?.freshness ?? []) if (remote.freshness.status === "unverified") children.push({ key: this.key([key, "freshness", remote]), label: `${remote.repo}: unverified (${remote.freshness.reason})` });
      for (const resolution of delivery?.resolution ?? []) children.push({ key: this.key([key, "resolution", resolution]), label: `${resolution.repo}: ${resolution.step}${resolution.sha === undefined ? "" : ` ${resolution.sha}`}` });
      const ownRoots = (rootsByOwner.get(source.id) ?? []).map(root => ({ key: this.key([key, "root", { repo: root.repo, path: root.path }]), label: `${root.repo}=${root.path}${pathsByRepo.get(root.repo)!.length === 1 ? "" : ` (${root.sources.map(id => this.source(id)).join(", ")})`}` }));
      if (ownRoots.length > 0) children.push({ key: this.key([key, "roots"]), label: "repository roots", children: ownRoots });
      return { key, label: `${this.source(source.id)} ${source.family}${branch}: ${status}; ${snapshots}${request?.status === "unavailable" ? `; request unavailable (${request.reason})` : ""}${selection.length === 0 ? "" : `; ${selection.join("; ")}`}`, children, childrenAreAnswer: true };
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

  private entityRows(grouped: ReadonlyMap<EntityId, readonly Row[]>, owned: ReadonlyMap<EntityId, readonly Part[]>, kinds: ReadonlyMap<EntityId, readonly string[]>, direct: ReadonlySet<EntityId>, contextual: ReadonlyMap<EntityId, RelationId>): Row[] {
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
      const name = this.entityName(entity.id);
      const handler = identity.kind === "ui-route" ? identity.component : identity.handler;
      const handlerEntity = handler === "unknown" ? undefined : this.entities.get(handler);
      const place = direct.has(entity.id) && handlerEntity?.kind === "declaration" ? this.anchor(handlerEntity.anchors[0]!) : undefined;
      const evidence = new Set<EvidenceId>();
      for (const part of owned.get(entity.id) ?? []) if (part.kind === "entrypoint") {
        const base = part.entry.kind === "http-route" ? part.entry.basePath.evidence : [];
        for (const id of [...part.evidence, ...base]) if (this.entryEvidenceReference(part, id, false).startsWith("E")) evidence.add(id);
      }
      const catalog: Row[] = [...evidence].map(id => ({ key: this.key([key, "evidence", id]), place: this.evidencePlace(id), label: `E${this.evidenceNumbers.get(id)!}` }));
      const owner = contextual.get(entity.id);
      const relation = owner === undefined ? undefined : this.graph.relations[this.relationNumbers.get(owner)! - 1];
      const statedByOwner = relation?.value.kind === "serves-entrypoint" && relation.value.entrypoint === entity.id;
      return { key, ...(place === undefined ? {} : { place }), label: `N${this.entityNumbers.get(entity.id)!} ${identity.kind} ${name}${handler === "unknown" ? "; component unknown" : statedByOwner ? "" : `; handler ${direct.has(handler) || contextual.has(handler) ? this.entity(handler) : this.entityName(handler)}`}`, children: [...catalog, ...(grouped.get(entity.id) ?? [])], childrenAreAnswer: true };
    });
  }

  private partReference(id: PartId, context = false): string {
    if (context) {
      const part = this.parts.get(id)!;
      switch (part.kind) {
        case "entrypoint": return `${part.entry.kind} ${part.entry.name}`;
        case "unknown-finding": return `unknown (${part.reason})`;
        case "seed": return `${part.basis === "requested" ? "requested" : `seed ${part.basis}`} ${this.anchor(part.anchor).symbol}`;
        case "symbol-reach": return `reached ${this.anchor(part.anchor).symbol}`;
        case "entrypoint-reach": return `reach of ${part.kindName} ${part.name ?? "(unnamed)"} handler ${this.anchor(part.handler).symbol}`;
        case "entrypoint-change": return `${part.change} ${part.kindName} ${part.name} handler ${this.anchor(part.handler).symbol}`;
        case "contract-change": return `contract ${part.contract.change} ${part.contract.method} ${part.contract.path}`;
        case "module-origin": return `diff ${part.change} ${part.file}`;
        case "module-reach": return `module ${this.file(part.file).path} (${part.side})`;
        case "file-dependency": return `${this.file(part.from).path} → ${this.file(part.to).path} ${part.category}`;
        case "file-query": case "outline-file": case "unheld-file": return `${part.kind} ${this.file(part.file).path}`;
        case "outline-declaration": case "trace-step": return `${part.kind} ${this.anchor(part.anchor).symbol}`;
        case "trace-root": return `trace root ${part.target}`;
        case "reading-range": return `reading range ${this.file(part.file).path}:${part.start}-${part.end}`;
        case "outward-name": return `${part.kindName} ${part.name}`;
        case "name-candidate": return `candidate ${part.name} ${part.repo}`;
        case "call-site": return `${part.disposition} ${part.site.symbol}`;
        case "unresolved-call-site": return `unresolved ${part.site.symbol}`;
        case "inherited-gap": return `inherited ${part.gap.causePlace.path}:${part.gap.causePlace.line}`;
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
    const part = this.parts.get(id)!;
    if (part.kind === "outline-declaration") return this.anchorReference(part.anchor);
    const entity = this.partEntities.get(id);
    if (entity !== undefined) return this.entity(entity);
    return `P${this.partNumbers.get(id)!}`;
  }
  private relation(id: RelationId): string { return `L${this.relationNumbers.get(id)!}`; }

  private relationRows(grouped: ReadonlyMap<RelationId, readonly Row[]>, direct: ReadonlySet<RelationId>, contextual: ReadonlyMap<RelationId, readonly Row[]>, directEntities: ReadonlySet<EntityId>): Row[] {
    const noted = new Set<string>();
    const groupedKeys = new Map([...grouped].map(([relation, rows]) => [relation, new Set(rows.map(row => row.key))]));
    return this.graph.relations.map((relation, index) => {
      const value = relation.value;
      const entity = (id: EntityId) => this.entity(id);
      const part = (id: PartId) => {
        if (direct.has(relation.id)) return this.partReference(id);
        const record = this.parts.get(id)!;
        const binding = record.kind === "outline-declaration" ? this.bindings.get(record.anchor) : undefined;
        const represented = record.kind === "outline-declaration" ? binding?.status === "resolved" ? binding.entity : undefined : this.partEntities.get(id);
        if (represented !== undefined && directEntities.has(represented)) return this.entity(represented);
        const { id: _id, ...identity } = record;
        const owned = groupedKeys.get(relation.id)?.has(this.key(identity)) === true;
        const reference = this.partReference(id);
        return owned && reference.startsWith("P") ? reference : this.partReference(id, true);
      };
      let label: string;
      let place: Place | undefined;
      let target: Place | undefined;
      switch (value.kind) {
        case "serves-entrypoint": label = `${entity(value.entrypoint)} served by ${entity(value.handler)}`; break;
        case "symbol-dependence": label = `${entity(value.from)} → ${entity(value.to)} symbol-dependence basis ${value.basis} (no breakage claim)`; break;
        case "file-import": case "file-use": case "unresolved-file-name": label = value.kind; place = this.file(value.from); target = this.file(value.to); break;
        case "module-dependence": label = `module-dependence ${value.qualifier.kind} ${JSON.stringify(value.qualifier.specifier)}${value.qualifier.typeOnly ? " type-only" : ""}${value.qualifier.form === undefined ? "" : ` ${value.qualifier.form}`}`; place = this.file(value.from); target = this.file(value.to); break;
        case "entrypoint-origin": label = `${part(value.entrypoint)} entrypoint-origin ${part(value.seed)}`; break;
        case "module-origin": label = `${part(value.module)} module-origin ${part(value.origin)}`; break;
        case "workspace-match": {
          const links = relation.attestations.flatMap(attestation => attestation.parts.map(id => this.parts.get(id)!)).filter((part): part is Extract<Part, { kind: "workspace-link" }> => part.kind === "workspace-link");
          const owners = links.map(part => this.sharedPlace(part.link.from.place, part.id));
          const shared = owners.length > 0 && owners.every(owner => owner !== undefined && owner === owners[0]) ? owners[0] : undefined;
          label = `${value.from.symbol} → ${value.to.repo} ${value.to.kind} ${value.to.name} handler ${entity(value.to.handler)} workspace-match basis ${value.basis} ${value.transport}${value.profiles === undefined ? "" : ` profiles ${value.profiles.join(", ")}`}${value.authority === undefined ? " base-url undecided" : ""}${shared === undefined ? "" : ` at ${shared}`}`;
          if (shared === undefined) place = this.location(value.from);
          break;
        }
        case "candidate-for-name": label = `${part(value.name)} candidate-for-name ${value.repo} basis ${value.basis}`; break;
        case "shares-evidence": label = `${value.parts.map(id => part(id)).join(", ")} shares-evidence`; place = this.evidencePlace(value.evidence); break;
      }
      const { id: _relationId, ...relationIdentity } = relation;
      const key = this.key(relationIdentity);
      const attestations = relation.attestations.map(attestation => {
        const parts = attestation.parts.map(id => this.parts.get(id)!);
        const categories = [...new Set(parts.flatMap(part => part.kind === "file-dependency" ? [part.category] : []))];
        const operations = parts.flatMap(part => part.kind === "workspace-link" ? part.operations ?? [] : []);
        const label = `${attestation.reads.map(id => this.read(id)).join(", ")}${categories.length === 0 ? "" : `; category ${categories.join(", ")}`}${operations.length === 0 ? "" : `; calls changed operations ${operations.map(item => `${item.change} ${item.method} ${item.path}`).join(", ")} (not proof changed data is read)`}`;
        return { key: this.key([key, attestation]), label, ...(attestation.confidence === undefined ? {} : { qualifiers: [{ name: "confidence", value: String(attestation.confidence) }] }) };
      });
      const single = attestations.length === 1 ? attestations[0] : undefined;
      const children: Row[] = single === undefined ? attestations.map(attestation => ({ ...attestation, label: `attested by ${attestation.label}` })) : [];
      const locations = relation.attestations.flatMap(attestation => (attestation.locations ?? []).map(location => ({ place: this.location(location), reads: attestation.reads })));
      for (const group of Map.groupBy(locations, item => this.key(item.place)).values()) {
        const place = group[0]!.place;
        const reads = [...new Set(group.flatMap(item => item.reads))].map(id => this.read(id));
        children.push({ key: this.key([key, "site", place]), place, label: `site ${reads.join(", ")}` });
      }
      const observations = grouped.get(relation.id) ?? [];
      const targetStated = value.kind === "module-dependence" && target !== undefined && observations.some(row => row.children?.some(child => child.label.startsWith("via ") && child.place !== undefined && child.place.repo === target!.repo && child.place.path === target!.path && child.place.origin === target!.origin));
      if (target !== undefined && !targetStated) children.unshift({ key: this.key([key, "target", target]), place: target, label: "target" });
      children.push(...(contextual.get(relation.id) ?? []), ...observations);
      const notes: Partial<Record<typeof value.kind, string>> = { "file-import": "categories per attestation; not static/runtime evidence nor a symbol use", "file-use": "not an import", "unresolved-file-name": "not a dependency", "module-dependence": "not proof of execution", "entrypoint-origin": "association, not a call chain", "workspace-match": "admitted link, not a consequence", "candidate-for-name": "candidate only", "shares-evidence": "same location, not causality" };
      const note = noted.has(value.kind) ? undefined : notes[value.kind];
      noted.add(value.kind);
      return { key, ...(place === undefined ? {} : { place }), label: `L${index + 1} ${label}${note === undefined ? "" : ` (${note})`}`, ...(single === undefined ? {} : { qualifiers: [{ name: "attested", value: single.label }, ...(single.qualifiers ?? [])] }), children, childrenAreAnswer: true };
    });
  }

  private connectionRows(grouped: ReadonlyMap<string, readonly Row[]>, relations: readonly Row[], direct: ReadonlySet<string>, directRelations: ReadonlySet<RelationId>): { rows: Row[]; mergedRelations: ReadonlySet<RelationId>; contextKeys: ReadonlySet<string> } {
    const candidates = this.graph.connections.map((connection, index) => ({ connection, index }));
    const groups = Map.groupBy(candidates.filter(({ connection }) => connection.rule === "shared-support" && connection.relations.length === 1 && (grouped.get(connection.id)?.length ?? 0) === 0 && (direct.has(connection.id) || !directRelations.has(connection.relations[0]!))), ({ connection }) => `${connection.relations[0]!}\0${direct.has(connection.id)}`);
    const mergedRelations = new Set<RelationId>();
    const contextKeys = new Set<string>();
    const noted = new Set<string>();
    const notes: Partial<Record<Connection["rule"], string>> = { "change-dependent": "recorded dependence, not proof of breakage", "reached-handler": "seed associations stay those of the reach", "shared-file-import": "each category kept", "used-import": "recorded use, not proof of runtime dependence through this import", "shared-support": "same evidence, not causality; compatibility is not transitive" };
    const rowOf = (connection: Connection, index: number, inGroup: boolean): Row => {
      const support = [...new Set(connection.supports.map(item => this.source(item.source)))].join(", ");
      const relations = connection.relations.map(id => this.graph.relations[this.relationNumbers.get(id)! - 1]!);
      const related = new Set(relations.flatMap(relation => relation.attestations.flatMap(attestation => attestation.parts)));
      const represented = new Set(relations.flatMap(relation => {
        const value = relation.value;
        if (value.kind === "serves-entrypoint") return [value.entrypoint, value.handler];
        if (value.kind === "symbol-dependence") return [value.from, value.to];
        return value.kind === "workspace-match" ? [value.to.handler] : [];
      }));
      const context = !direct.has(connection.id);
      const references = [...new Set([...connection.relations.map(id => context && !directRelations.has(id) ? this.graph.relations[this.relationNumbers.get(id)! - 1]!.value.kind : this.relation(id)), ...[...new Set(connection.entities ?? [])].filter(id => !represented.has(id)).map(id => context ? this.entityName(id) : this.entity(id)), ...connection.parts.filter(id => !related.has(id)).map(id => this.partReference(id, context))])];
      const { id: _connectionId, ...identity } = connection;
      const note = inGroup || noted.has(connection.rule) ? undefined : notes[connection.rule];
      if (!inGroup) noted.add(connection.rule);
      return { key: this.key(identity), label: `C${index + 1} ${connection.rule}: ${references.join(", ")} [${support}]${note === undefined ? "" : ` (${note})`}`, children: grouped.get(connection.id) ?? [], childrenAreAnswer: true };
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
      return [{ ...original, label: `${original.label}; shared support ${group.map(item => `C${item.index + 1}`).join(", ")} (compatibility is not transitive)`, children: [...(original.children ?? []), ...group.map(item => rowOf(item.connection, item.index, true))], childrenAreAnswer: true as const }];
    });
    return { rows, mergedRelations, contextKeys };
  }

  private issueRow(issue: CompositionIssue): Row {
    const support = issue.sources.map(id => this.source(id)).join(", ");
    let label: string;
    switch (issue.kind) {
      case "snapshot-difference": label = `snapshot-difference ${issue.repo}: ${issue.snapshots.map(id => `V${this.snapshotNumbers.get(id)!}`).join(", ")} (separate partitions)`; break;
      case "context-mismatch": label = `context-mismatch ${issue.field} ${issue.reason} (no connection combines them)`; break;
      case "ambiguous-declaration": label = `ambiguous-declaration ${this.anchorReference(issue.anchor)}: ${issue.candidates.map(id => this.partReference(id)).join(", ")} (left unresolved)`; break;
      case "conflicting-coordinate": label = `conflicting-coordinate ${issue.anchors.map(id => this.anchorReference(id)).join(", ")} (left unresolved)`; break;
      case "unresolved-endpoint": label = `unresolved-endpoint ${this.partReference(issue.part)} → ${issue.target.symbol} in ${this.file(issue.target.file).path} (no edge fabricated)`; break;
      case "missing-provenance": label = `missing-provenance ${issue.repo}${issue.side === undefined ? "" : ` ${issue.side}`}${issue.part === undefined ? "" : ` for ${this.partReference(issue.part)}`} (snapshot unproven; kept local)`; break;
      case "missing-origin-reference": label = `missing-origin-reference ${this.partReference(issue.part)} ${issue.table} index ${issue.index}`; break;
      case "missing-link-reference": label = `missing-link-reference ${this.partReference(issue.part)} reach position ${issue.position} ${issue.linkId}`; break;
      case "redacted-identity": label = `redacted-identity ${this.owner(issue.owner)}${issue.pointer === undefined ? "" : ` at ${issue.pointer}`} (joins blocked)`; break;
    }
    return { key: this.key(issue), label, qualifiers: [{ name: "sources", value: support }] };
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
    this.shownRelations = directRelations;
    const connected = new Set(this.graph.connections.filter(connection => directConnections.has(connection.id)).flatMap(connection => connection.parts));
    for (const relation of this.graph.relations.filter(relation => directRelations.has(relation.id))) {
      for (const attestation of relation.attestations) for (const part of attestation.parts) connected.add(part);
      const value = relation.value;
      if (value.kind === "entrypoint-origin") { connected.add(value.entrypoint); connected.add(value.seed); }
      if (value.kind === "module-origin") { connected.add(value.module); connected.add(value.origin); }
      if (value.kind === "candidate-for-name") connected.add(value.name);
      if (value.kind === "shares-evidence") for (const part of value.parts) connected.add(part);
    }
    for (const issue of this.result.coverage.issues) {
      if (issue.kind === "ambiguous-declaration") for (const part of issue.candidates) connected.add(part);
      if (issue.kind === "unresolved-endpoint" || issue.kind === "missing-origin-reference" || issue.kind === "missing-link-reference") connected.add(issue.part);
      if (issue.kind === "missing-provenance" && issue.part !== undefined) connected.add(issue.part);
    }
    for (const relation of this.graph.relations) if (relation.value.kind === "shares-evidence" && relation.value.parts.every(part => connected.has(part))) directRelations.add(relation.id);
    const direct = (part: Part) => asking.size === 0 || part.supports.some(item => asking.has(item.source)) || connected.has(part.id) || part.kind === "impact-context" || part.kind === "unknown-finding" || (part.kind === "entrypoint" && part.entry.kind === "ui-route" && part.entry.component === "unknown");
    const referenced = new Set(connected);
    for (const relation of this.graph.relations) {
      const value = relation.value;
      if (value.kind === "entrypoint-origin") { referenced.add(value.entrypoint); referenced.add(value.seed); }
      if (value.kind === "module-origin") { referenced.add(value.module); referenced.add(value.origin); }
      if (value.kind === "candidate-for-name") referenced.add(value.name);
      if (value.kind === "shares-evidence") for (const part of value.parts) referenced.add(part);
    }
    const observations = this.graph.parts.map((part, index) => {
      const { id: _id, ...payload } = part;
      const key = this.key(payload);
      const namespace = (row: Row): Row => ({ ...row, key: `${key}\0${row.key}`, ...(row.children === undefined ? {} : { children: row.children.map(namespace) }) });
      const row = this.partRow(part, !direct(part));
      const reference = referenced.has(part.id) && this.partReference(part.id).startsWith("P") ? `P${index + 1} ` : "";
      return { part, row: { ...row, key, label: `${reference}${row.label}`, ...(row.children === undefined ? {} : { children: row.children.map(namespace) }) } };
    });
    const directPartRelations = new Map<PartId, RelationRecord>();
    const directPartConnections = new Map<PartId, Connection>();
    for (const connection of this.graph.connections) if (directConnections.has(connection.id)) for (const part of connection.parts) if (!directPartConnections.has(part)) directPartConnections.set(part, connection);
    for (const relation of this.graph.relations) if (directRelations.has(relation.id)) for (const attestation of relation.attestations) for (const part of attestation.parts) {
      const existing = directPartRelations.get(part);
      if (existing === undefined || (this.parts.get(part)?.kind === "workspace-link" && relation.value.kind === "workspace-match" && existing.value.kind !== "workspace-match")) directPartRelations.set(part, relation);
    }
    const byEntity = new Map<EntityId, Row[]>();
    const ownedByEntity = new Map<EntityId, Part[]>();
    const byAnchor = new Map<AnchorId, Row[]>();
    const entityKinds = new Map<EntityId, string[]>();
    const anchorKinds = new Map<AnchorId, string[]>();
    const outlineFiles: Row[] = [];
    const byRelation = new Map<RelationId, Row[]>();
    const byConnection = new Map<string, Row[]>();
    const ungrouped: typeof observations = [];
    for (const item of observations) {
      if (!direct(item.part)) {
        const relation = this.partRelations.get(item.part.id);
        if (relation !== undefined && !directRelations.has(relation.id)) append(byRelation, relation.id, item.row);
        else ungrouped.push(item);
        continue;
      }
      if (item.part.kind === "outline-file") { outlineFiles.push(item.row); continue; }
      let entity = item.part.kind === "outline-declaration" ? undefined : this.partEntities.get(item.part.id);
      const anchor = item.part.kind === "outline-declaration" ? item.part.anchor : undefined;
      const binding = anchor === undefined ? undefined : this.bindings.get(anchor);
      if (entity === undefined && binding?.status === "resolved") entity = binding.entity;
      if (item.part.kind === "outline-declaration" && item.part.uses === undefined && item.part.unproved !== true) {
        const kind = `${item.part.kindName} ${[...new Set(item.part.supports.map(support => this.read(support.read)))].join(", ")}`;
        if (entity !== undefined) { append(entityKinds, entity, kind); continue; }
        if (anchor !== undefined) { append(anchorKinds, anchor, kind); continue; }
      }
      if (entity !== undefined) {
        const { evidence: _evidence, ...withoutEvidence } = item.row;
        const row = item.part.kind === "entrypoint" ? withoutEvidence : item.row;
        append(byEntity, entity, row);
        append(ownedByEntity, entity, item.part);
        continue;
      }
      if (anchor !== undefined) { append(byAnchor, anchor, item.row); continue; }
      const relation = directPartRelations.get(item.part.id);
      if (relation !== undefined) {
        let row = item.row;
        if (item.part.kind === "workspace-link" && relation.value.kind === "workspace-match") {
          const link = item.part.link;
          const operations = item.part.operations?.map(operation => `${operation.change} ${operation.method} ${operation.path}${operation.parts === undefined ? "" : ` (${operation.parts.join(", ")})`}`).join(", ");
          const reach = item.part.reach?.map(reference => reference.status === "present" ? "present" : `missing ${reference.linkId}`).join(", ");
          const { place: _place, ...rest } = row;
          row = { ...rest, label: `P${this.partNumbers.get(item.part.id)!} link ${link.id}${item.part.direction === undefined ? "" : ` ${item.part.direction}`}${link.deferred === true ? " deferred" : ""}${link.drift === undefined ? "" : ` ${driftText(link.drift)}`}${reach === undefined ? "" : `; reach ${reach || "none"}`}${operations === undefined ? "" : `; calls changed operations ${operations} (not proof changed data is read)`}` };
        } else if (item.part.kind === "file-dependency" && ["file-import", "file-use", "unresolved-file-name"].includes(relation.value.kind)) {
          const { place: _place, children: _children, ...rest } = row;
          row = { ...rest, label: `P${this.partNumbers.get(item.part.id)!} ${item.part.category} observation` };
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
    const directEntities = new Set<EntityId>(byEntity.keys());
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
    const entityOwners = new Map<EntityId, RelationId>();
    for (const relation of this.graph.relations) if (!directRelations.has(relation.id)) {
      const value = relation.value;
      const entities = value.kind === "serves-entrypoint" ? [value.entrypoint, value.handler] : value.kind === "symbol-dependence" ? [value.from, value.to] : value.kind === "workspace-match" ? [value.to.handler] : [];
      for (const entity of entities) if (!directEntities.has(entity) && !entityOwners.has(entity)) entityOwners.set(entity, relation.id);
    }
    const partByKey = new Map(this.graph.parts.map(part => { const { id: _id, ...identity } = part; return [this.key(identity), part] as const; }));
    for (const [relation, rows] of byRelation) if (!directRelations.has(relation)) {
      const retained: Row[] = [];
      for (const row of rows) {
        const part = partByKey.get(row.key);
        const entity = part?.kind === "entrypoint" ? this.partEntities.get(part.id) : undefined;
        if (part?.kind === "entrypoint" && entity !== undefined && entityOwners.has(entity)) {
          const rendered = this.partRow(part);
          const namespace = (child: Row): Row => ({ ...child, key: `${row.key}\0${child.key}`, ...(child.children === undefined ? {} : { children: child.children.map(namespace) }) });
          append(byEntity, entity, { ...rendered, key: row.key, children: rendered.children?.map(namespace) ?? [] });
          append(ownedByEntity, entity, part);
        } else retained.push(row);
      }
      byRelation.set(relation, retained);
    }
    const subjects = this.entityRows(byEntity, ownedByEntity, entityKinds, directEntities, entityOwners);
    const contextualSubjects = new Map<RelationId, Row[]>();
    subjects.forEach((row, index) => {
      const owner = entityOwners.get(this.graph.entities[index]!.id);
      if (owner !== undefined) append(contextualSubjects, owner, row);
    });
    const anchors = this.unboundAnchorRows(byAnchor, anchorKinds);
    const anchorOwners = new Map(this.graph.anchors.map(anchor => { const { id, ...identity } = anchor; return [this.key(identity), id] as const; }));
    const relations = this.relationRows(byRelation, directRelations, contextualSubjects, directEntities);
    const connections = this.connectionRows(byConnection, relations, directConnections, directRelations);
    const sections: Section[] = [
      { id: "graph.snapshots", title: "snapshots", role: "answer", layout: "list", rows: snapshots },
      { id: "graph.sources", title: "sources", role: "answer", layout: "list", rows: this.sourceRows() },
      { id: "graph.reads", title: "reads", role: "answer", layout: "list", rows: reads },
      { id: "graph.reads", title: "context", role: "answer", layout: "list", rows: contexts },
      { id: "graph.entities", title: "subjects", role: "answer", layout: "by-file", rows: [...subjects.filter((_, index) => directEntities.has(this.graph.entities[index]!.id)), ...outlineFiles] },
      { id: "graph.anchors", title: "unbound declarations", role: "answer", layout: "by-file", rows: anchors.filter(row => directAnchors.has(anchorOwners.get(row.key)!)) },
      { id: "graph.entities", title: "other subjects", role: "context", layout: "by-file", rows: subjects.filter((_, index) => !directEntities.has(this.graph.entities[index]!.id) && !entityOwners.has(this.graph.entities[index]!.id)) },
      { id: "graph.anchors", title: "other unbound declarations", role: "context", layout: "by-file", rows: anchors.filter(row => !directAnchors.has(anchorOwners.get(row.key)!)) },
      { id: "graph.connections", title: "connections", role: "answer", layout: "list", primary: true, rows: connections.rows.filter(row => !connections.contextKeys.has(row.key)) },
      { id: "graph.relations", title: "relations", role: "answer", layout: "list", rows: relations.filter((_, index) => directRelations.has(this.graph.relations[index]!.id) && !connections.mergedRelations.has(this.graph.relations[index]!.id)) },
      { id: "graph.connections", title: "other connections", role: "context", layout: "list", rows: connections.rows.filter(row => connections.contextKeys.has(row.key)) },
      { id: "graph.relations", title: "other relations", role: "context", layout: "list", rows: relations.filter((_, index) => !directRelations.has(this.graph.relations[index]!.id) && !connections.mergedRelations.has(this.graph.relations[index]!.id)) },
      { id: "graph.parts", title: "observations", role: "answer", layout: "by-file", rows: ungrouped.filter(item => direct(item.part)).map(item => item.row) },
      { id: "graph.parts", title: "enumeration context", role: "context", layout: "by-file", rows: ungrouped.filter(item => !direct(item.part)).map(item => item.row) },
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
          return namespace(diagnostics.has(row.key) ? { ...selected, label: `${selected.label}: ${diagnostics.get(row.key)}` } : selected);
        });
        return [{ ...section, rows }, ...(places.length === 0 ? [] : [{ id: "graph.reads", title: `importer cut places ${this.read(read.id)}`, role: "context" as const, layout: "list" as const, rows: places }])];
      }),
    ];
    const { coverage, verification } = this.result;
    const unmarked = [...this.primaryOrigins].filter(([repo]) => (this.originsByRepo.get(repo)?.size ?? 0) > 1).map(([repo, origin]) => `${repo} ${origin}`);
    return { status: [`reads: ${coverage.reads.complete} complete, ${coverage.reads.partial} partial, ${coverage.reads.unknown} unknown`, ...(unmarked.length === 0 ? [] : [`unmarked: ${unmarked.join(", ")}`]), ...(verification.status === "unavailable" ? [`verification unavailable (${verification.reason})`] : []), ...(this.graph.parts.some(part => part.kind === "decision") ? ["recommendations are not user decisions, trust grants or approvals"] : [])], snapshots: [], sections };
  }
}

export const present = (result: CompositionResult): Presentation => new CompositionPresentation(result).present();
