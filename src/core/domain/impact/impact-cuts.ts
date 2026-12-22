import type { RemovedDeclaration } from "../change/seeds.ts";
import { CALL_EDGE_KINDS } from "./call-kinds.ts";
import { fileReach, mayRunDeclarationOf, sharesRuntime } from "../languages/call-targets.ts";
import { JAVA_PROFILE, profileOf } from "../languages/profiles.ts";
import { compactSpelling, nameTail, withoutTypeArguments } from "../shared/call-place.ts";
import type { ReassignedMemberUseOrigin } from "../relations/member-use.ts";
import { compareText } from "../shared/code-node.ts";
import { CAPABILITY_ABSENT, type Cut, type CutCause, type CutReach, type CutReason } from "../shared/fact.ts";

/** A reference the index could not resolve to a declaration. */
export interface UnresolvedUse {
  /** The name as written, qualifier included: `Promise.resolve`, `this.svc.get`. */
  name: string;
  kind: string;
  file: string;
  line: number;
  column?: number;
  from?: string;
  /** The declarations the index considered for this reference, by qualified name; absent when it considered none. */
  candidates?: readonly string[];
}

/** A dynamic load a source declares: where, and the module it names when its specifier is a string literal. */
export interface DynamicLoadUse {
  file: string;
  line: number;
  specifier?: string;
}

export interface WalkedDeclaration {
  file: string;
  name: string;
  kind: string;
  /** The name that places the declaration in its container: `AddressService::resolve`. */
  qualifiedName: string;
}

/** Exact occurrence keys name their joined target anchors; only distinct admitted anchors can be excluded. */
export interface MemberReferenceProofs {
  targets: ReadonlyMap<string, string>;
  expanded: ReadonlySet<string>;
}

const SUPERTYPE_KINDS: readonly string[] = ["extends", "implements"];

const REFERENCED_BY: Readonly<Record<string, readonly string[]>> = {
  calls: ["function", "method", "property"],
  instantiates: ["class", "component"],
  references: ["function", "method", "property", "constant", "variable", "class", "component", "interface", "type_alias", "enum"],
  extends: ["class", "component", "interface"],
  implements: ["class", "component", "interface"],
};

/** Calls that load a module, a class or a file by a name the index cannot resolve. */
const DYNAMIC_LOADERS: ReadonlySet<string> = new Set(["import", "require", "forName", "loadClass", "import_module", "__import__"]);

/**
 * Whether a declaration may be what an unresolved reference names: a call or an instantiation runs it, so a
 * configuration file declares none it runs; any other reference may still read a configuration key.
 */
function mayReach(reference: UnresolvedUse, declarationFile: string): boolean {
  return CALL_EDGE_KINDS.includes(reference.kind) ? mayRunDeclarationOf(reference.file, declarationFile) : sharesRuntime(reference.file, declarationFile);
}

/** The lead of a `Cut.at` that stops at a declaration: its file and name ([RFC-0002](../../../../docs/architecture/rfc/0002-facts-contract.md)). */
export function declarationAnchor(file: string, name: string): string {
  return `${file}::${name}`;
}

/** An entry of a `Cut.at` after its lead: a line of a file, followed by the reason it is named when there is one. */
export function placeAt(file: string, line: number, reason?: string): string {
  return reason === undefined ? `${file}:${line}` : `${file}:${line} ${reason}`;
}

export function repositoryWideCut(causes: readonly { kind: CutCause; path: string; line: number }[], reason: CutReason = "receiver-unproven"): Cut | undefined {
  if (causes.length === 0) return undefined;
  return { kind: "unresolved-link", at: [...new Set(causes.map(({ path, line }) => placeAt(path, line)))].sort(compareText), reason, subReason: "repository-wide", cause: [...new Set(causes.map(({ path, line, kind }) => placeAt(path, line, kind)))].sort(compareText), reach: { kind: "anything", runtime: "java" } };
}

/** Exact raw graph occurrence; missing or invalid coordinates cannot support a proof. */
export function referenceKey(reference: Pick<UnresolvedUse, "file" | "line" | "column" | "from" | "name" | "kind">): string | undefined {
  if (!Number.isInteger(reference.line) || reference.line < 1 || !Number.isInteger(reference.column) || reference.column! < 0 || !reference.from) return undefined;
  return JSON.stringify([reference.file, reference.line, reference.column, reference.from, reference.name, reference.kind]);
}

export function declarationUseKey(anchor: string, occurrence: string): string {
  return JSON.stringify([anchor, occurrence]);
}

/** Duplicate full graph tuples cannot identify either occurrence uniquely. */
export function uniqueReferenceKeys(references: readonly UnresolvedUse[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const reference of references) {
    const key = referenceKey(reference);
    if (key !== undefined) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count === 1).map(([key]) => key));
}

/** The identifier a qualified name is rooted at: `a.b()` is rooted at `a`, and `this.svc.get` at `this`. */
export function rootedName(name: string): string {
  return name.split(/[.:#]/)[0] ?? name;
}

function isKnownReference(reference: UnresolvedUse, known: ReadonlySet<string>, unique: ReadonlySet<string>): boolean {
  const key = referenceKey(reference);
  return key !== undefined && unique.has(key) && known.has(key);
}

/**
 * The written calls nothing binds that are attributed to a reached declaration (ADR-0041 decision 8): one cut per
 * declaration, led by it, at every such call, as a reference the index left unresolved that names it is cut.
 */
export function attributedCallCuts(calls: readonly { declaration: { file: string; name: string }; place: { file: string; line: number; name: string } }[]): Cut[] {
  return [...Map.groupBy(calls, ({ declaration }) => declarationAnchor(declaration.file, declaration.name))].map(([anchor, here]) => unresolvedLinkAt(anchor, new Set(here.map(({ place }) => placeAt(place.file, place.line, place.name))), "hidden-caller", callersOf([anchor])));
}

/**
 * The calls whose reading proves no step that may run a reached declaration by name alone (ADR-0089 decision 1): one cut
 * per calling file, led by it, at every such call, reaching the callers of those declarations, as a reference no
 * candidate attributes is cut.
 */
export function nameOnlyCallCuts(calls: readonly { declaration: { file: string; name: string }; place: { file: string; line: number; name: string } }[]): Cut[] {
  return [...Map.groupBy(calls, ({ place }) => place.file)]
    .toSorted(([a], [b]) => compareText(a, b))
    .map(([file, here]) => unresolvedLinkAt(file, new Set(here.map(({ place }) => placeAt(place.file, place.line, place.name))), "name-only", callersOf(here.map(({ declaration }) => declarationAnchor(declaration.file, declaration.name)))));
}

/** By the place a call is written, the places that may have replaced the property it calls (ADR-0108), each `path:line` and its cause. */
export function reassignedPlaces(uses: readonly ReassignedMemberUseOrigin[]): ReadonlyMap<string, readonly string[]> {
  const byPlace = new Map<string, string[]>();
  for (const { reference, writes } of uses) {
    const key = placeAt(reference.file, reference.line, compactSpelling(reference.name));
    byPlace.set(key, [...(byPlace.get(key) ?? []), ...writes.map(({ path, line }) => placeAt(path, line, "reassignment"))]);
  }
  return byPlace;
}

/**
 * A `name-only` cut at calls of a property a write may have replaced is a `reassignable` cut instead (ADR-0108): the
 * property's own declaration proves nothing about the value those calls run, and the cause names where it may have changed.
 */
export function reassignableCuts(cuts: readonly Cut[], reassigned: ReadonlyMap<string, readonly string[]>): Cut[] {
  if (reassigned.size === 0) return [...cuts];
  return cuts.flatMap((cut): Cut[] => {
    if (cut.kind !== "unresolved-link" || cut.reason !== "name-only") return [cut];
    const [anchor = "", ...places] = cut.at;
    const split = Map.groupBy(places, (place) => reassigned.has(spelledPlace(place)));
    const moved = split.get(true) ?? [];
    if (moved.length === 0) return [cut];
    const cause = [...new Set(moved.flatMap((place) => reassigned.get(spelledPlace(place)) ?? []))].sort(compareText);
    const kept = split.get(false) ?? [];
    return [...(kept.length === 0 ? [] : [{ ...cut, at: [anchor, ...kept] }]), { ...cut, at: [anchor, ...moved], reason: "reassignable", ...(cause.length === 0 ? {} : { cause }) }];
  });
}

/** A cut place with the call's spelling compacted, as `reassignedPlaces` keys it. */
function spelledPlace(place: string): string {
  const [, at, spelling] = /^(\S+:\d+) ([\s\S]*)$/.exec(place) ?? [];
  return at === undefined || spelling === undefined ? place : `${at} ${compactSpelling(spelling)}`;
}

/**
 * One cut per place a call record is contradicted (ADR-0041 U6): the index placed a call where its source writes none, so
 * the record proves no dependence there. The cut names the targets the index held.
 */
export function contradictedCallCuts(calls: readonly { record: UnresolvedUse; target: { file: string; name: string } }[]): Cut[] {
  return [...Map.groupBy(calls, ({ record }) => placeAt(record.file, record.line, record.name))].map(([place, here]) => ({ kind: "unresolved-link", at: [place, ...[...new Set(here.map(({ target }) => declarationAnchor(target.file, target.name)))].sort()], reason: "contradicted", reach: { kind: "call-at", place } }));
}

function unresolvedLinkAt(anchor: string, places: Iterable<string>, reason: CutReason, reach: CutReach): Cut {
  return { kind: "unresolved-link", at: [anchor, ...[...places].sort()], reason, reach };
}

const callersOf = (declarations: Iterable<string>): CutReach => ({ kind: "callers-of", declarations: [...new Set(declarations)].sort() });

/** A cut at one file, which could hide anything in the file's runtime. */
export function fileCut(kind: Cut["kind"], file: string, reason: CutReason): Cut {
  return { kind, at: [file], reason, reach: fileReach(file) };
}

/** An asked file whose declarations the index does not place: not indexed when the export listed it, otherwise not exported. */
export function unheldCut(file: string, listed: ReadonlySet<string>): Cut {
  return listed.has(file) ? fileCut("no-extractor", file, "not-indexed") : fileCut("not-exported", file, "unwritten");
}

/** One unresolved-link cut per file, anchored at the file, its places after it, as `Cut.at` reads everywhere. */
function placeCuts(places: readonly { file: string; line: number; reason: string }[], reason: CutReason, reach: (file: string, here: readonly { reason: string }[]) => CutReach): Cut[] {
  return [...Map.groupBy(places, (place) => place.file)]
    .sort(([left], [right]) => compareText(left, right))
    .map(([file, here]) => unresolvedLinkAt(file, new Set(here.map((place) => placeAt(place.file, place.line, place.reason))), reason, reach(file, here)));
}

/**
 * The module specifiers no resolver rule placed, one cut per importing file; a specifier names no file only when every
 * statement of it in the file does, and keeps its stem only when every statement read the same one.
 */
export function unresolvedSpecifierCuts(specifiers: readonly { file: string; line: number; specifier: string; namesNoFile?: true; stem?: string }[]): Cut[] {
  const key = (file: string, specifier: string): string => `${file}\0${specifier}`;
  const named = new Set(specifiers.filter((edge) => edge.namesNoFile !== true).map(({ file, specifier }) => key(file, specifier)));
  const stems = Map.groupBy(specifiers, ({ file, specifier }) => key(file, specifier));
  const stemOf = (importer: string, specifier: string): { stem?: string } => {
    const [first, ...rest] = (stems.get(key(importer, specifier)) ?? []).map(({ stem }) => stem);
    return first !== undefined && rest.every((stem) => stem === first) ? { stem: first } : {};
  };
  return placeCuts(specifiers.map(({ file, line, specifier }) => ({ file, line, reason: specifier })), "specifier", (importer, here) => ({
    kind: "module",
    importer,
    specifiers: [...new Set(here.map(({ reason }) => reason))].sort().map((specifier) => ({ specifier, ...(named.has(key(importer, specifier)) ? {} : { namesNoFile: true as const }), ...stemOf(importer, specifier) })),
  }));
}

/** Places whose data a reader could not follow, for `reason`, one cut per file: what they would bind is anything. */
export function unresolvedPlaceCuts(places: readonly { file: string; line: number; reason: string }[], reason: CutReason): Cut[] {
  return placeCuts(places, reason, fileReach);
}

/** The name by which a reference names a declaration: a supertype clause names its type without type arguments (`Repo` of `Repo<String>`). */
export function referencedName(reference: Pick<UnresolvedUse, "name" | "kind">): string {
  return SUPERTYPE_KINDS.includes(reference.kind) ? withoutTypeArguments(reference.name) : reference.name;
}

/** Whether the reference names a declaration without qualifying it, so its tail is the whole name. */
export function isBareName(name: string): boolean {
  return !/[.:#]/.test(name);
}

/**
 * Whether a reference names a declaration. A bare name is file-scoped, so it names a declaration of its own file, or
 * the one its import binds — never a homonym in another file it never imported (`RFC-0016` S12). A qualified one names
 * only a declaration the index considered for it, so a receiver that never resolved is never read as a homonym.
 */
function namesDeclaration(reference: UnresolvedUse, declaration: WalkedDeclaration, bound: ReadonlyMap<string, string>, proofKey: string | undefined): boolean {
  if (!isBareName(reference.name)) return (reference.candidates ?? []).includes(declaration.qualifiedName);
  if (reference.name !== declaration.name) return false;
  if (reference.file === declaration.file) return true;
  return proofKey !== undefined && bound.get(proofKey) === declaration.file;
}

/**
 * A walked declaration may have callers the index could not link: an unresolved reference that names it is one cut at
 * those references, led by the declaration they might call. A qualified reference no candidate attributes to the walked
 * declaration cuts the caller's file instead, led by it, so the name it might reach is not left out. A file that loads
 * modules by a name the index cannot resolve may load anything and is a cut of its own, unless every dynamic load the
 * reader found on that file and line has a string-literal specifier, which names its module like a static import; a file
 * the reader did not read keeps the cut. A bare reference, or a qualified one with no candidate, cuts nothing toward a
 * walked declaration the base binds it away from (`boundAway`, by `declarationUseKey`; ADR-0079 decision 3, ADR-0088), and its cut
 * reaches only the ones it is not bound away from.
 */
export function unresolvedLinkCuts(
  references: readonly UnresolvedUse[],
  walked: readonly WalkedDeclaration[],
  loads: readonly DynamicLoadUse[],
  settled: ReadonlySet<string> = new Set(),
  known: ReadonlySet<string> = new Set(),
  bound: ReadonlyMap<string, string> = new Map(),
  members?: MemberReferenceProofs,
  boundAway: ReadonlySet<string> = new Set(),
): Cut[] {
  const unique = uniqueReferenceKeys(references);
  const byName = Map.groupBy(walked, (declaration) => declaration.name);
  const pointingCache = new Map<string, readonly WalkedDeclaration[]>();
  const hidden = new Map<string, Set<string>>();
  const unattributed = new Map<string, Set<string>>();
  const unattributedNames = new Map<string, Set<string>>();
  const loaders = new Map<string, Set<string>>();
  const loadsAt = Map.groupBy(loads, (load) => placeAt(load.file, load.line));
  const namesModule = (place: string): boolean => {
    const here = loadsAt.get(place);
    return here !== undefined && here.every((load) => load.specifier !== undefined);
  };
  for (const reference of references) {
    const occurrence = referenceKey(reference);
    const proofKey = occurrence !== undefined && unique.has(occurrence) ? occurrence : undefined;
    const name = referencedName(reference);
    const tail = nameTail(name);
    const place = placeAt(reference.file, reference.line);
    /**
     * A reference whose own root the file imports from outside is no cut. The proof is keyed by the complete graph occurrence, before line-based output aggregation.
     */
    if (isKnownReference(reference, known, unique)) continue;
    /** The same place, named by the reference as written: the reader settles a reference it is told, without opening the file. */
    const named = placeAt(reference.file, reference.line, reference.name);
    if (reference.kind === "calls" && DYNAMIC_LOADERS.has(tail) && !namesModule(place)) loaders.set(reference.file, (loaders.get(reference.file) ?? new Set()).add(named));
    const pointingKey = JSON.stringify([tail, reference.kind]);
    let pointing = pointingCache.get(pointingKey);
    if (pointing === undefined) {
      pointing = (byName.get(tail) ?? []).filter((declaration) => (REFERENCED_BY[reference.kind] ?? []).includes(declaration.kind));
      pointingCache.set(pointingKey, pointing);
    }
    pointing = pointing.filter((declaration) => mayReach(reference, declaration.file));
    const unnamed = !isBareName(name) && (reference.candidates?.length ?? 0) === 0;
    const attributing = unnamed ? [] : pointing.filter((declaration) => namesDeclaration({ ...reference, name }, declaration, bound, proofKey));
    const actual = proofKey === undefined ? undefined : members?.targets.get(proofKey);
    const settledAt = (declaration: WalkedDeclaration): boolean => {
      if (proofKey === undefined) return false;
      const anchor = declarationAnchor(declaration.file, declaration.name);
      return (settled.size > 0 && settled.has(declarationUseKey(anchor, proofKey))) || (actual !== undefined && actual !== anchor && members?.expanded.has(anchor) === true);
    };
    const bindable = isBareName(name) || (reference.candidates?.length ?? 0) === 0;
    const boundAwayFrom = (declaration: WalkedDeclaration): boolean => bindable && proofKey !== undefined && boundAway.has(declarationUseKey(declarationAnchor(declaration.file, declaration.name), proofKey));
    for (const declaration of attributing) {
      const key = declarationAnchor(declaration.file, declaration.name);
      if (settledAt(declaration) || boundAwayFrom(declaration)) continue;
      hidden.set(key, (hidden.get(key) ?? new Set()).add(place));
    }
    const decided = pointing.some(settledAt) || pointing.every(boundAwayFrom);
    if (attributing.length === 0 && pointing.length > 0 && !decided) {
      unattributed.set(reference.file, (unattributed.get(reference.file) ?? new Set()).add(named));
      const names = unattributedNames.get(reference.file) ?? new Set();
      for (const declaration of pointing) if (!boundAwayFrom(declaration)) names.add(declarationAnchor(declaration.file, declaration.name));
      unattributedNames.set(reference.file, names);
    }
  }
  return [
    ...[...hidden].map(([declaration, places]) => unresolvedLinkAt(declaration, places, "hidden-caller", callersOf([declaration]))),
    ...[...loaders].map(([file, places]) => unresolvedLinkAt(file, places, "dynamic-load", fileReach(file))),
    ...[...unattributed].map(([file, places]) => unresolvedLinkAt(file, places, "name-only", callersOf(unattributedNames.get(file)!))),
  ];
}

/** A reference at head and the removed declaration whose name it spells, as the cut pairs them. */
export interface RemovalCandidate {
  reference: UnresolvedUse;
  declaration: RemovedDeclaration;
}

/**
 * Every pair `removedDeclarationCuts` lists before a proof of non-use is applied, in the order the cut visits them.
 */
export function removalCandidates(
  references: readonly UnresolvedUse[],
  removed: readonly RemovedDeclaration[],
  known: ReadonlySet<string> = new Set(),
  bound: ReadonlyMap<string, string> = new Map(),
  localParameters: ReadonlySet<string> = new Set(),
): RemovalCandidate[] {
  const unique = uniqueReferenceKeys(references);
  const byName = Map.groupBy(removed, (declaration) => declaration.name);
  const candidates: RemovalCandidate[] = [];
  for (const reference of references) {
    if (isKnownReference(reference, known, unique)) continue;
    const key = referenceKey(reference);
    const proofKey = key !== undefined && unique.has(key) ? key : undefined;
    const name = referencedName(reference);
    const imported = isBareName(name) && proofKey !== undefined ? bound.get(proofKey) : undefined;
    for (const declaration of byName.get(nameTail(name)) ?? []) {
      if (!mayReach(reference, declaration.file)) continue;
      if (imported !== undefined && imported !== declaration.file) continue;
      if (proofKey !== undefined && localParameters.has(proofKey) && reference.kind === "calls" && isBareName(reference.name) && reference.file !== declaration.file) continue;
      candidates.push({ reference, declaration });
    }
  }
  return candidates;
}

/**
 * A declaration removed whole leaves no node for a caller to reach, so a reference at head that never resolved and names
 * it is the only trace: one cut per removed declaration, at every such reference a proof of non-use does not place
 * elsewhere.
 */
export function removedDeclarationCuts(
  references: readonly UnresolvedUse[],
  removed: readonly RemovedDeclaration[],
  known: ReadonlySet<string> = new Set(),
  bound: ReadonlyMap<string, string> = new Map(),
  localParameters: ReadonlySet<string> = new Set(),
  /** `declarationUseKey(declarationAnchor(removed.file, removed.name), referenceKey(reference))` of every pair a proof says is no use. */
  notUses: ReadonlySet<string> = new Set(),
): Cut[] {
  const unique = uniqueReferenceKeys(references);
  const places = new Map<string, Set<string>>();
  for (const { reference, declaration } of removalCandidates(references, removed, known, bound, localParameters)) {
    const anchor = declarationAnchor(declaration.file, declaration.name);
    const key = referenceKey(reference);
    if (key !== undefined && unique.has(key) && notUses.has(declarationUseKey(anchor, key))) continue;
    places.set(anchor, (places.get(anchor) ?? new Set()).add(placeAt(reference.file, reference.line)));
  }
  return [...places].map(([declaration, at]) => unresolvedLinkAt(declaration, at, "removed-declaration", callersOf([declaration])));
}

/**
 * A Java type target whose type references no stage reads (ADR-0042 decision 1, RFC-0027 U0): the answer about its
 * dependents is partial at the target, reached by its callers, never complete with zero dependents.
 */
export function unreadTypeReferenceCut(target: { file: string; name: string }): Cut {
  const anchor = declarationAnchor(target.file, target.name);
  return { kind: "unresolved-link", at: [anchor], reason: "relation-unread", subReason: CAPABILITY_ABSENT, reach: callersOf([anchor]) };
}

/**
 * A supertype a type's clause writes that neither the index nor the language pack placed: what the type inherits through
 * it is unread, so an answer that reached the type, a member of it or a type below it may miss a dependent arriving
 * through that supertype. One cut per type, led by its anchor and followed by each such clause's place.
 */
export function unplacedSupertypeCuts(unplaced: readonly { type: { file: string; name: string }; reference: { file: string; line: number; name: string } }[]): Cut[] {
  return [...Map.groupBy(unplaced, ({ type }) => declarationAnchor(type.file, type.name))]
    .toSorted(([a], [b]) => compareText(a, b))
    .map(([anchor, here]) => unresolvedLinkAt(anchor, new Set(here.map(({ reference }) => placeAt(reference.file, reference.line, reference.name))), "relation-unread", callersOf([anchor])));
}

/** An injection or template use the relation reader named but could not place: where, and why. */
export interface UnreadRelation {
  path: string;
  line: number;
  reason: string;
}

/**
 * An unread relation may be a dependence on a walked class that the walk could not follow. It cuts the answer only in a
 * file the walk reached, or a template that a reached component names (`templateOwners`, by the template's path): one
 * cut per such file, led by it and followed by every place with its reason.
 */
export function unreadRelationCuts(unread: readonly UnreadRelation[], walkedFiles: ReadonlySet<string>, templateOwners: ReadonlyMap<string, readonly string[]>): Cut[] {
  const reached = unread.filter(({ path }) => walkedFiles.has(path) || (templateOwners.get(path) ?? []).some((owner) => walkedFiles.has(owner)));
  return [...Map.groupBy(reached, ({ path }) => path)]
    .toSorted(([a], [b]) => compareText(a, b))
    .map(([path, places]) => unresolvedLinkAt(path, places.map(({ line, reason }) => placeAt(path, line, reason)), "relation-unread", fileReach(path)));
}

const SNAPSHOT_ANCHOR = /^module:(?:base|head):/;

/**
 * One cut per file and reason: the same gap read at base and at head, or at several places of one file, is one cut with
 * its anchors and places merged, none twice. A cut is anchored at its first `at` entry, a file or `module:<snapshot>:<file>`.
 */
export function cutsPerFileAndReason(cuts: readonly Cut[]): Cut[] {
  const merged = new Map<string, Cut>();
  for (const cut of cuts) {
    const key = [cut.kind, cut.reason, cut.limit ?? "", cut.at[0]!.replace(SNAPSHOT_ANCHOR, "")].join("\0");
    const held = merged.get(key);
    if (held === undefined) merged.set(key, cut);
    else {
      const at = [...new Set([...held.at, ...cut.at])];
      merged.set(key, { ...held, at: [...at.filter((place) => SNAPSHOT_ANCHOR.test(place)), ...at.filter((place) => !SNAPSHOT_ANCHOR.test(place))], reach: mergedReach(held.reach, cut.reach) });
    }
  }
  return [...merged.values()];
}

/** Two statements of one specifier name no file only when each does, and keep a stem only when both read it the same. */
function mergedReach(left: CutReach, right: CutReach): CutReach {
  if (left.kind !== "module" || right.kind !== "module") return left;
  const bySpecifier = new Map<string, Extract<CutReach, { kind: "module" }>["specifiers"][number]>();
  for (const entry of [...left.specifiers, ...right.specifiers]) {
    const held = bySpecifier.get(entry.specifier);
    if (held === undefined) bySpecifier.set(entry.specifier, entry);
    else bySpecifier.set(entry.specifier, {
      specifier: entry.specifier,
      ...(held.package === undefined ? {} : { package: held.package }),
      ...(held.namesNoFile === true && entry.namesNoFile === true ? { namesNoFile: true as const } : {}),
      ...(held.stem !== undefined && held.stem === entry.stem ? { stem: held.stem } : {}),
    });
  }
  return { ...left, specifiers: [...bySpecifier.values()].sort((a, b) => compareText(a.specifier, b.specifier)) };
}
