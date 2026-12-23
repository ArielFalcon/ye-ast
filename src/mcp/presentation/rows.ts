import type { ChangedContract } from "../../core/domain/impact/changed-contracts.ts";
import { TYPE_KINDS } from "../../core/domain/impact/edge-policy.ts";
import type { Decision } from "../../core/domain/decisions/decision.ts";
import type { Entrypoint } from "../../core/domain/entrypoints/entrypoint.ts";
import type { RouteGuard } from "../../core/domain/entrypoints/ui-route.ts";
import type { Handler } from "../../core/domain/entrypoints/http-route.ts";
import type { DependenceBasis, DependenceDerivation, ImpactedSymbol, ReachedEntrypoint, Seed } from "../../core/domain/impact/impact-fact.ts";
import type { OutlineDeclaration } from "../../core/domain/outline/outline-fact.ts";
import { canonicalJson } from "../../core/domain/shared/canonical-json.ts";
import { compareText } from "../../core/domain/shared/code-node.ts";
import { nameTail } from "../../core/domain/shared/call-place.ts";
import type { Cut, Evidence, Finding } from "../../core/domain/shared/fact.ts";
import type { ExternalCalls } from "../../core/domain/trace/trace-fact.ts";
import type { InheritedGap, PropagatedPlace, UnresolvedCallSite } from "../../core/domain/topology/call-site.ts";
import type { Gateway } from "../../core/domain/topology/link-match.ts";
import { linkIdentity, type Link, type UnlinkedCallSite } from "../../core/domain/topology/link.ts";
import type { OutwardName } from "../../core/domain/topology/outward-name.ts";
import { FIXED_LAYER_DIRECTORY } from "../../core/ports/fixed-layer-store.port.ts";
import { WORKSPACE_MANIFEST_FILE } from "../../core/ports/workspace-defaults.port.ts";
import type { WorkspaceSource } from "../../core/ports/workspace-repos.port.ts";
import { cutRowLabel, subjectText } from "../presentation-context.ts";
import { driftText, statedRequestText, unresolvedLabel } from "../presentation.ts";
import { chainsOf } from "./call-chains.ts";
import { isQualified } from "./file-names.ts";
import type { Place, QualifiedName, Qualifier, Row, Section, Words } from "./model.ts";

const HOLDER_KINDS: ReadonlySet<string> = new Set(TYPE_KINDS);

/** A type reached only because it contains a dependent is counted: the row of that dependent, under the same file, says where. */
export const holderCount = (kind: string, basis: DependenceBasis | undefined): Pick<Row, "counted"> => basis === "contains" && HOLDER_KINDS.has(kind) ? { counted: { as: `enclosing ${kind}` } } : {};

export type DeclarationSource = Seed | ImpactedSymbol | OutlineDeclaration;

const isWords = (value: Exclude<Words, string> | Place | QualifiedName): value is Exclude<Words, string> => Array.isArray(value);

/** A template whose values may name files; each stays a place for the writer to name. */
export function words(literals: TemplateStringsArray, ...values: readonly (Words | Place | QualifiedName | number)[]): Words {
  const parts = literals.flatMap((literal, index): Exclude<Words, string> => {
    const value = index === 0 ? "" : values[index - 1]!;
    return typeof value === "string" || typeof value === "number" ? [String(value), literal] : [...(isWords(value) ? value : [value]), literal];
  }).filter((part) => part !== "");
  return parts.every((part) => typeof part === "string") ? parts.join("") : parts;
}

/** Several texts as one, a comma between them. */
export const listed = (items: readonly (Words | Place)[]): Words => items.slice(1).reduce<Words>((text, item) => words`${text}, ${item}`, items.length === 0 ? "" : words`${items[0]!}`);

/** A confidence is stated only when it is not whole. */
export const confidenceQualifiers = (confidence: number): Qualifier[] => (confidence < 1 ? [{ name: "confidence", value: String(confidence) }] : []);

/** The derivations that lower what a dependence is worth. */
export const derivationQualifiers = (derivation: DependenceDerivation | undefined): Qualifier[] => (derivation === "name-match" ? [{ name: "name match" }] : derivation === "typed" ? [{ name: "typed" }] : []);

function qualifiersOf(declaration: DeclarationSource): Qualifier[] {
  if ("fanIn" in declaration) {
    const qualifiers: Qualifier[] = declaration.depth === 0 ? [] : [{ name: "depth", value: String(declaration.depth) }];
    qualifiers.push(...confidenceQualifiers(declaration.confidence), ...derivationQualifiers(declaration.via?.derivation));
    if (declaration.fanIn > 0) qualifiers.push({ name: "fan-in", value: String(declaration.fanIn) });
    return qualifiers;
  }
  return "basis" in declaration ? [{ name: declaration.basis }] : [];
}

/** A signature that says whose declaration it is: the symbol stands where the signature has its last name, or beside it where that name is not one word. */
function ownedSignature(symbol: string, signature: string): string {
  const name = nameTail(symbol);
  const word = /^[\p{ID_Continue}$#]+$/u.test(name) ? `(?<![\\p{ID_Continue}$#])${name.replaceAll("$", "\\$")}` : undefined;
  const at = word === undefined ? -1 : [`${word}(?=[<(])`, `${word}(?![\\p{ID_Continue}$])`].map((pattern) => signature.search(new RegExp(pattern, "u"))).find((index) => index >= 0) ?? -1;
  return at < 0 ? `${symbol}: ${signature}` : `${signature.slice(0, at)}${symbol}${signature.slice(at + name.length)}`;
}

/** The label that names a declaration, and the one that states its signature in the place of the name. */
export function namedLabel(symbol: string, signature: string | undefined, labelOf: (named: string) => Words): Pick<Row, "label" | "signature"> {
  const label = labelOf(symbol);
  return signature === undefined ? { label } : { label, signature: { text: signature, names: symbol, label: labelOf(ownedSignature(symbol, signature)) } };
}

/** The names dependents print: a member whose type is only counted keeps that type where its file has two dependents of its name. */
export function memberNames(symbols: readonly ImpactedSymbol[]): string[] {
  const lastLine = ({ line, endLine = line }: ImpactedSymbol) => endLine;
  const isHolder = ({ kind, via }: ImpactedSymbol) => holderCount(kind, via?.basis).counted !== undefined;
  const namesakes = Map.groupBy(symbols, ({ file, symbol }) => `${file}\0${symbol}`);
  const holders = Map.groupBy(symbols.filter(isHolder), ({ file }) => file);
  return symbols.map((member) => {
    if (isHolder(member) || namesakes.get(`${member.file}\0${member.symbol}`)!.length < 2) return member.symbol;
    const [holder] = (holders.get(member.file) ?? []).filter((type) => type.line <= member.line && lastLine(member) <= lastLine(type)).toSorted((a, b) => b.line - a.line);
    return holder === undefined || member.symbol.startsWith(`${holder.symbol}.`) ? member.symbol : `${holder.symbol}.${member.symbol}`;
  });
}

/** The row of a declaration, which it calls `shown`; its key is the repository, file, line and symbol, so overloads and moves stay distinct. */
export function declarationRow(file: string, declaration: DeclarationSource, repo?: string, shown?: string): Row {
  const name = "symbol" in declaration ? declaration.symbol : declaration.name;
  const place: Place = { ...(repo === undefined ? {} : { repo }), path: file, line: declaration.line, ...(declaration.endLine === undefined ? {} : { endLine: declaration.endLine }) };
  const qualifiers = qualifiersOf(declaration);
  const children = "children" in declaration ? declaration.children : undefined;
  return {
    key: [repo ?? "", file, String(declaration.line), name].join("\0"),
    place,
    ...namedLabel(shown ?? name, declaration.signature, (named) => "kind" in declaration ? `${named} [${declaration.kind}]` : named),
    ...(qualifiers.length === 0 ? {} : { qualifiers }),
    ...(children === undefined || children.length === 0 ? {} : { children: children.map((child) => declarationRow(file, child, repo)) }),
  };
}

const CUT_PLACE = /^(module:\w+:)?(?:([^:]+):(\d+)(?:-(\d+))?(?=\s|$)|([^:]*\/[^:]*|[^:]+(?=::)))(?:::(\S+))?(.*)$/s;

/** Where a cut stopped: a line is a place, and a qualified name does not repeat the folders of its file. */
function cutPlace(at: string, repo?: string): Pick<Row, "place" | "label"> {
  const match = CUT_PLACE.exec(at);
  if (match === null) return { label: at };
  const [, side = "", placed, line, endLine, whole, symbol, rest] = match;
  const path = (placed ?? whole)!;
  const place: Place = { ...(repo === undefined ? {} : { repo }), path, ...(line === undefined ? {} : { line: Number(line) }), ...(endLine === undefined ? {} : { endLine: Number(endLine) }) };
  if (side === "" && line !== undefined) return { place, label: unqualified(rest!.trimStart(), path) };
  return { label: words`${side}${place}${symbol === undefined ? "" : `::${unqualified(symbol, path)}`}${rest!}` };
}

/** A qualified name without the package the folders of its file already spell; one folder alone may as well be the name of something else. */
function unqualified(name: string, path: string): string {
  const folders = path.split("/").slice(0, -1);
  const packages = folders.slice(1).map((_, index) => `${folders.slice(index).join(".")}.`);
  return name.slice(packages.find((spelled) => name.startsWith(spelled))?.length ?? 0);
}

function cutRow(cut: Cut, repo?: string): Row {
  const key = ["cut", cut.kind, cut.reason, cut.subReason ?? "", String(cut.limit ?? ""), cut.at.join("\u0001")].join("\0");
  const cause = cutCausePlaces(cut.cause ?? [], repo);
  const places = cut.kind === "section" ? [] : [...cut.at, ...cause.unplaced];
  return {
    key,
    label: `${cut.kind === "section" ? `${cutRowLabel(cut)}: ${cut.at.join(", ")}` : cutRowLabel(cut)}${cut.limit === undefined ? "" : ` (limit ${cut.limit})`}${cause.summary}`,
    ...(cause.evidence.length === 0 ? {} : { evidence: cause.evidence }),
    ...(places.length === 0 ? {} : { children: places.map((at) => ({ key: `${key}\0${at}`, ...cutPlace(at, repo) })) }),
  };
}

export const numberedRows = (rows: readonly Row[]): Row[] => rows.map((row, number) => ({ ...row, number }));

/**
 * The cuts as the completeness section of an answer, the cause that cut most first (ADR-0042 decision 8). Where a
 * selection addresses a cut, `addressedIn` is the list its index refers to; `repo` is the repository of its places.
 */
export function cutSection(cuts: readonly Cut[], id = "cuts", title = "cuts", addressedIn: readonly Cut[] = [], repo?: string): Section {
  const numbers = new Map(addressedIn.map((cut, number) => [cut, number] as const));
  const groups = [...Map.groupBy(cuts, cutRowLabel)].toSorted(([a, ofA], [b, ofB]) => ofB.length - ofA.length || compareText(a, b));
  return { id, title, role: "completeness", layout: "list", rows: groups.flatMap(([, ofLabel]) => ofLabel.map((cut) => ({ ...cutRow(cut, repo), ...(numbers.has(cut) ? { number: numbers.get(cut)! } : {}) }))) };
}

const placeOfEvidence = ({ path, line, column, endLine }: Evidence): Place => ({ path, line, ...(column === undefined ? {} : { column }), ...(endLine === undefined ? {} : { endLine }) });

/** An evidence place with how it was found, when the extractor recorded that. */
export const evidencePlace = (evidence: Evidence): Place => ({ ...placeOfEvidence(evidence), ...(evidence.via === undefined ? {} : { via: evidence.via }), ...(evidence.confidence === undefined ? {} : { confidence: evidence.confidence }) });
const placeOfHandler = ({ path, line, endLine }: Pick<Handler, "path" | "line" | "endLine">): Place => ({ path, line, ...(endLine === undefined ? {} : { endLine }) });

function entrypointKey(repo: string | undefined, kind: string, name: string, place: Place | undefined): string {
  return [repo ?? "", kind, name, place?.path ?? "", String(place?.line ?? "")].join("\0");
}

/** What leaves an entrypoint undecided; under the row of the declaration it was reached at, only what that row does not say. */
function unknownRow(finding: Extract<Finding<Entrypoint>, { status: "unknown" }>, repo?: string, declaration?: Handler): Row {
  const [first, ...others] = finding.evidence;
  const { symbol, ...cause } = finding.subject ?? {};
  const place = first === undefined ? undefined : placeOfEvidence(first);
  const isStated = first !== undefined && declaration !== undefined && first.path === declaration.path && first.line === declaration.line && first.endLine === declaration.endLine;
  const annotated = (evidence: Evidence): Place => evidence.via === cause.raisedBy && evidence.confidence === undefined ? placeOfEvidence(evidence) : evidencePlace(evidence);
  const isPlaceAlone = first === undefined || (annotated(first).via === undefined && first.confidence === undefined);
  const rest = isPlaceAlone ? others : finding.evidence;
  return {
    key: entrypointKey(repo, "unknown", `${finding.reason}${subjectText(finding.subject)}`, place),
    ...(place === undefined || isStated ? {} : { place }),
    label: `${declaration === undefined ? `unknown (${finding.reason})` : finding.reason}${subjectText(symbol === undefined || symbol === declaration?.symbol ? cause : finding.subject)}`,
    ...(rest.length === 0 ? {} : { evidence: rest.map(annotated) }),
  };
}

function entrypointHandler(entrypoint: Entrypoint): Handler | undefined {
  if (entrypoint.kind !== "ui-route") return entrypoint.handler;
  return entrypoint.component === "unknown" ? undefined : entrypoint.component;
}

function guardRows(parent: string, entrypoint: Entrypoint): Row[] {
  if (entrypoint.kind !== "ui-route") return [];
  const groups: readonly (readonly [string, readonly RouteGuard[]])[] = [["guard", entrypoint.guards], ["resolver", entrypoint.resolvers ?? []], ["leave guard", entrypoint.exitGuards ?? []]];
  return groups.flatMap(([kind, guards]) =>
    guards.map((guard) => ({
      key: [parent, kind, guard.name, guard.path ?? ""].join("\0"),
      ...(guard.path === undefined ? {} : { place: { path: guard.path } }),
      label: `${kind} ${guard.name}`,
      ...(guard.external === true ? { qualifiers: [{ name: "external" }] } : {}),
    })),
  );
}

function accessRows(parent: string, entrypoint: Entrypoint): Row[] {
  if (entrypoint.kind !== "http-route") return [];
  return (entrypoint.access?.rules ?? []).map((rule) => ({
    key: canonicalJson([parent, "access", rule]),
    label: `@${rule.annotation.split(".").at(-1)}(${rule.values === "unread" ? "values not read" : rule.values.join(", ")}) on ${rule.on}`,
  }));
}

const QUALIFIED = /((?:[a-z_][\w$]*\.){2,}[A-Z][\w$]*(?:\.[\w$]+)*)/;

/** The name of an entrypoint, with the contract that calls a callback or a listener as the qualified name it is. */
const entrypointName = (kind: string, name: string): Words => (kind !== "callback" && kind !== "listener") || !QUALIFIED.test(name) ? name : name.split(QUALIFIED).map((part, index) => index % 2 === 1 ? { qualified: part } : part).filter((part) => part !== "");

function foundRow(finding: Extract<Finding<Entrypoint>, { status: "complete" }>, repo?: string): Row {
  const entrypoint = finding.value;
  const handler = entrypointHandler(entrypoint);
  const place = handler === undefined ? undefined : placeOfHandler(handler);
  const [declaration, ...rest] = finding.evidence;
  const declared = entrypoint.kind === "ui-route" ? declaration : undefined;
  const evidence = (declared === undefined ? finding.evidence : rest).map(evidencePlace);
  const key = entrypointKey(repo, entrypoint.kind, entrypoint.name, place ?? (declaration === undefined ? undefined : placeOfEvidence(declaration)));
  const guards = guardRows(key, entrypoint);
  const access = accessRows(key, entrypoint);
  const children = [...guards, ...access];
  const qualifiers: Qualifier[] = [
    ...(declared === undefined ? [] : [{ name: "at", value: [placeOfHandler(declared)] }]),
    ...(entrypoint.kind !== "ui-route" || entrypoint.guards.length === 0 ? [] : [{ name: "guards", value: String(entrypoint.guards.length) }]),
    ...(entrypoint.kind !== "ui-route" || !entrypoint.resolvers?.length ? [] : [{ name: "resolvers", value: String(entrypoint.resolvers.length) }]),
    ...(entrypoint.kind !== "ui-route" || !entrypoint.exitGuards?.length ? [] : [{ name: "leave guards", value: String(entrypoint.exitGuards.length) }]),
    ...(access.length === 0 ? [] : [{ name: "access rules", value: String(access.length) }]),
  ];
  return {
    key,
    ...(place === undefined ? {} : { place }),
    ...namedLabel(handler?.symbol ?? "component unknown", handler?.signature, (named) => words`${entrypoint.kind} ${entrypointName(entrypoint.kind, entrypoint.name)} -> ${named}`),
    ...(qualifiers.length === 0 ? {} : { qualifiers }),
    ...(evidence.length === 0 ? {} : { evidence }),
    ...(children.length === 0 ? {} : { children }),
  };
}

export interface ReachedOptions { seeds?: readonly Seed[] }

/** What a reach starts from: each seed by its symbol, with its place where another seed has the same one. */
function originNames(indexes: readonly number[], seeds: readonly Seed[], repo: string | undefined): Words {
  return listed([...new Set(indexes)].map((index) => {
    const seed = seeds[index];
    if (seed === undefined) return `#${index}`;
    const place: Place = { ...(repo === undefined ? {} : { repo }), path: seed.file, line: seed.line };
    return seeds.some((other) => other !== seed && other.symbol === seed.symbol) ? words`${seed.symbol} ${place}` : seed.symbol;
  }));
}

function reachedRow(reached: ReachedEntrypoint, repo: string | undefined, { seeds = [] }: ReachedOptions): Row {
  const place = placeOfHandler(reached.handler);
  const name = reached.name === undefined ? reached.kind : words`${reached.kind} ${entrypointName(reached.kind, reached.name)}`;
  const qualifiers: Qualifier[] = [
    { name: "depth", value: String(reached.depth) },
    ...(reached.seeds.length === 0 ? [] : [{ name: "origins", value: originNames(reached.seeds, seeds, repo) }]),
    ...confidenceQualifiers(reached.confidence),
    ...(reached.declaredAt === undefined ? [] : [{ name: "at", value: [placeOfHandler(reached.declaredAt)] }]),
  ];
  const observations = reached.kind === "unknown" ? [...new Map(reached.observations.map((observation) => unknownRow(observation, repo, reached.handler)).map((row) => [row.key, row])).values()] : [];
  return {
    key: entrypointKey(repo, reached.kind, reached.name ?? "", place),
    place,
    ...namedLabel(reached.handler.symbol, reached.handler.signature, (named) => words`${name} -> ${named}`),
    qualifiers,
    ...(observations.length === 0 ? {} : { children: observations, childrenAreAnswer: true }),
  };
}

/**
 * The row of an entrypoint a fact states, found by the entrypoints map or reached from a change. Its key is the
 * repository, kind, name and place, so the same entrypoint has one key whichever family states it. A UI route's guards
 * are its children, and the place its route entry is declared at is a qualifier.
 */
export function entrypointRow(source: Finding<Entrypoint> | ReachedEntrypoint, repo?: string, options: ReachedOptions = {}): Row {
  const row = "depth" in source ? reachedRow(source, repo, options) : source.status === "unknown" ? unknownRow(source, repo) : foundRow(source, repo);
  return repo === undefined ? row : repositoryRow(row, repo);
}

const inRepository = (text: Words, repo: string): Words => typeof text === "string" ? text : text.map((part) => typeof part === "string" || isQualified(part) ? part : { ...part, repo });

/** The external calls of a body, one row per module or library they are named in and one for the calls no declaration in scope names. */
export const externalRows = (groups: readonly ExternalCalls[], keyOf: (group: ExternalCalls) => string): Row[] =>
  chainsOf(groups).map(({ group, names }) => ({ key: keyOf(group), label: `external ${group.kind === "import" ? group.module : group.kind}: ${names.join(", ")}` }));

/** What an unknown entrypoint is counted as where another row of its file states what it says. */
export const STATED_BY_KNOWN = "unknown of a known handler and kind";
export const STATED_BY_HOLDER = "unknown as its type is";

/** An entrypoint of a list as far as another one may state it. */
export interface StatedEntrypoint {
  /** The identity of the file its handler is in. */
  file: string;
  line: number;
  endLine?: number;
  symbol?: string;
  /** The kind of a known one; the causes that leave an unknown one undecided, each with the kind it may be. */
  is: { kind: string } | { causes: readonly { id: string; kind?: string }[] };
}

const spans = (outer: StatedEntrypoint, inner: { line: number; endLine?: number }): boolean => outer.line <= inner.line && (inner.endLine ?? inner.line) <= (outer.endLine ?? outer.line);

/**
 * What each unknown entrypoint of a list is counted as: only when, for every cause it has, the list holds a known one of
 * the same handler and of the kind it may be, or prints the unknown one of the type that holds it with the same cause.
 */
export function statedUnknowns(items: readonly StatedEntrypoint[]): readonly (string | undefined)[] {
  const ofFile = Map.groupBy(items, ({ file }) => file);
  const position = new Map(items.map((item, index) => [item, index]));
  const decided = new Map<StatedEntrypoint, string | undefined>();
  const isHandler = (known: StatedEntrypoint, item: StatedEntrypoint) => known.line === item.line || (known.symbol !== undefined && known.symbol === item.symbol && spans(known, item));
  const holds = (outer: StatedEntrypoint, item: StatedEntrypoint) => spans(outer, item) && (!spans(item, outer) || position.get(outer)! < position.get(item)!);
  const countedAs = (item: StatedEntrypoint): string | undefined => {
    if ("kind" in item.is) return undefined;
    if (decided.has(item)) return decided.get(item);
    const beside = ofFile.get(item.file)!;
    const byKnown = ({ kind }: { kind?: string }) => kind !== undefined && beside.some((known) => "kind" in known.is && known.is.kind === kind && isHandler(known, item));
    const byHolder = ({ id }: { id: string }) => beside.some((outer) => outer !== item && "causes" in outer.is && outer.is.causes.some((cause) => cause.id === id) && holds(outer, item) && countedAs(outer) === undefined);
    const { causes } = item.is;
    const as = causes.every(byKnown) ? STATED_BY_KNOWN : causes.every((cause) => byKnown(cause) || byHolder(cause)) ? STATED_BY_HOLDER : undefined;
    decided.set(item, as);
    return as;
  };
  return items.map(countedAs);
}

const causeOf = ({ reason, evidence, subject }: Extract<Finding<Entrypoint>, { status: "unknown" }>) => ({ id: canonicalJson([reason, evidence, subject ?? null]), ...(subject?.candidate === undefined ? {} : { kind: subject.candidate }) });

function statedEntrypoint(source: Finding<Entrypoint> | ReachedEntrypoint): StatedEntrypoint | undefined {
  const at = ({ path, line, endLine, symbol }: { path: string; line: number; endLine?: number; symbol?: string }) => ({ file: path, line, ...(endLine === undefined ? {} : { endLine }), ...(symbol === undefined ? {} : { symbol }) });
  if ("depth" in source) return { ...at(source.handler), is: source.kind === "unknown" ? { causes: source.observations.map(causeOf) } : { kind: source.kind } };
  if (source.status === "unknown") {
    const [place] = source.evidence;
    const symbol = source.subject?.symbol;
    return place === undefined ? undefined : { ...at({ ...place, ...(symbol === undefined ? {} : { symbol }) }), is: { causes: [causeOf(source)] } };
  }
  const handler = entrypointHandler(source.value);
  return handler === undefined ? undefined : { ...at(handler), is: { kind: source.value.kind } };
}

/** The rows of a list of entrypoints. */
export function entrypointRows(sources: readonly (Finding<Entrypoint> | ReachedEntrypoint)[], repo?: string, options: ReachedOptions = {}): Row[] {
  const placed = sources.flatMap((source, index) => { const item = statedEntrypoint(source); return item === undefined ? [] : [{ index, item }]; });
  const counted = new Map(statedUnknowns(placed.map(({ item }) => item)).map((as, at) => [placed[at]!.index, as] as const));
  return sources.map((source, index) => {
    const as = counted.get(index);
    return { ...entrypointRow(source, repo, options), ...(as === undefined ? {} : { counted: { as } }) };
  });
}

/** How many entrypoints a walk reached without deciding what they are. */
export const undecidedEntrypoints = (reached: readonly ReachedEntrypoint[]): number => reached.filter(({ kind }) => kind === "unknown").length;

function repositoryRow(row: Row, repo: string): Row {
  return {
    ...row,
    ...(row.place === undefined ? {} : { place: { ...row.place, repo } }),
    label: inRepository(row.label, repo),
    ...(row.qualifiers === undefined ? {} : { qualifiers: row.qualifiers.map(({ name, value }) => ({ name, ...(value === undefined ? {} : { value: inRepository(value, repo) }) })) }),
    ...(row.evidence === undefined ? {} : { evidence: row.evidence.map((place) => ({ ...place, repo })) }),
    ...(row.children === undefined ? {} : { children: row.children.map((child) => repositoryRow(child, repo)) }),
  };
}

export function qualifiedEvidence(evidence: Evidence, repo?: string): Place {
  const owner = "repo" in evidence && typeof evidence.repo === "string" ? evidence.repo : repo;
  return { ...evidencePlace(evidence), ...(owner === undefined ? {} : { repo: owner }) };
}

/** The row of an outward name or of the decision about one; a library dependency is background, so it is counted. */
export function nameRow(source: OutwardName | Decision, repo?: string): Row {
  const decision = "subject" in source ? source : undefined;
  const evidence = source.evidence.map(place => qualifiedEvidence(place, repo));
  const kinds = decision === undefined ? [source.kind] : decision.outwardKinds ?? [];
  const key = decision === undefined ? [repo ?? canonicalJson(source.evidence), source.kind, (source as OutwardName).name].join("\0") : decision.id;
  return {
    key,
    label: `${source.kind} ${decision?.subject ?? (source as OutwardName).name}`,
    evidence,
    ...(kinds.length > 0 && kinds.every((kind) => kind === "dependency") ? { counted: { as: decision === undefined ? "dependency" : `${decision.kind} named as dependency` } } : {}),
    qualifiers: [
      ...(decision === undefined ? [] : [...(decision.outwardKinds === undefined ? [] : [{ name: "named as", value: decision.outwardKinds.join(", ") }]), ...(decision.required ? [{ name: "required" }] : []), ...(decision.allowsFreeText ? [{ name: "free text allowed" }] : [])]),
    ],
    ...(decision === undefined ? {} : { childrenAreAnswer: true, children: decision.options.map(option => ({
      key: [key, "option", option.value].join("\0"), label: option.value,
      qualifiers: [...(option.basis === undefined ? [] : [{ name: option.basis }]), ...(option.recommended ? [{ name: "recommended" }] : [])],
      evidence: canonicalJson(option.evidence) === canonicalJson(decision.evidence) ? [] : option.evidence.map(place => qualifiedEvidence(place)),
    })) }),
  };
}

export function changedContractRow(change: Omit<ChangedContract, "handlers">, repo?: string, sameSnapshot = false): Row {
  return {
    key: [change.document, change.line, change.method, change.path].join("\0"),
    place: { ...(repo === undefined ? {} : { repo }), path: change.document, line: change.line, origin: change.change === "removed" && !sameSnapshot ? "base" : "head" },
    label: `${change.change} ${change.method} ${change.path}${change.operationId === undefined ? "" : ` (${change.operationId})`}${change.parts === undefined ? "" : ` ${change.parts.join(" and ")}`}`,
  };
}

/** The gateway prefixes in force, declared or inferred, and the repository each leads to. */
export const gatewaySection = (gateways: readonly Gateway[]): Section => ({
  id: "value.workspace.gateways", title: "gateway prefixes", role: "context", layout: "list",
  rows: gateways.map((gateway) => ({ key: canonicalJson(gateway), label: `${gateway.prefix} -> ${gateway.repo} (${gateway.basis})` })),
});

export function propagatedEvidence(repo: string, places: readonly PropagatedPlace[] | undefined): Place[] {
  return (places ?? []).map(place => ({ repo, path: place.file, line: place.line, column: place.column, via: place.kind }));
}

export const BASE_UNDECIDED = "base URL undecided";

export function linkRow(link: Link): Row {
  const key = linkIdentity(link);
  const drift = driftText(link.drift);
  return {
    key, tier: 0,
    place: { repo: link.from.repo, path: link.from.file, line: link.from.line, ...(link.from.column === undefined ? {} : { column: link.from.column }) },
    label: `${link.from.symbol} -> ${link.to.repo} ${link.to.name}`,
    qualifiers: [{ name: link.transport }, { name: link.basis }, ...confidenceQualifiers(link.confidence), ...(link.profiles === undefined ? [] : [{ name: "under", value: link.profiles.join(", ") }]), ...(link.authority === undefined ? [] : [{ name: BASE_UNDECIDED }]), ...(drift === "" ? [] : [{ name: drift }])],
    childrenAreAnswer: true,
    children: [{ key: `${key}\0handler`, place: { ...link.to.handler, repo: link.to.repo }, label: `-> ${link.to.handler.symbol}` }],
    evidence: propagatedEvidence(link.from.repo, link.propagatedThrough),
  };
}

export function callSiteRow(site: UnlinkedCallSite | UnresolvedCallSite, repo?: string): Row {
  if ("from" in site) return {
    key: canonicalJson([site.from, site.transport, site.method, site.name, site.outcome]),
    place: { repo: site.from.repo, path: site.from.file, line: site.from.line, ...(site.from.column === undefined ? {} : { column: site.from.column }) },
    label: `${site.from.symbol} ${site.transport}${site.method === undefined ? "" : ` ${site.method}`} ${site.name}: ${site.outcome}`,
    qualifiers: [...(site.repos === undefined ? [] : [{ name: "repositories", value: site.repos.join(", ") }]), ...(site.routes === undefined ? [] : [{ name: "routes", value: site.routes.join(", ") }])],
    evidence: propagatedEvidence(site.from.repo, site.propagatedThrough),
  };
  return {
    key: canonicalJson([repo, site.path, site.line, site.column, site.symbol, site.transport, site.reason, site.diagnostic]),
    place: { ...(repo === undefined ? {} : { repo }), path: site.path, line: site.line, ...(site.column === undefined ? {} : { column: site.column }), ...(site.endLine === undefined ? {} : { endLine: site.endLine }) },
    label: `${site.symbol} (${site.transport}${site.via === undefined ? "" : `, through ${site.via}`})${site.stated === undefined ? "" : ` ${statedRequestText(site)}`} ${unresolvedLabel(site)}`,
    qualifiers: [{ name: site.reason + (site.diagnostic === undefined ? "" : `/${site.diagnostic.cause}`) }, ...(site.diagnostic?.source === undefined ? [] : [{ name: site.diagnostic.source }]), ...(site.deferred ? [{ name: "deferred" }] : []), ...(site.diagnostic?.alternatives === undefined ? [] : [{ name: "declared alternatives", value: site.diagnostic.alternatives.join(", ") }])],
    evidence: [...site.evidence, ...(site.diagnostic?.unreadableSources ?? [])].map(place => qualifiedEvidence(place, repo)),
  };
}

/** A gap whose cause lies in a declaration its callers inherit it from, with each call it leaves undecided, which says only what the gap does not. */
export function inheritedGapRow(gap: InheritedGap, repo: string): Row {
  return {
    key: canonicalJson([repo, gap.causePlace, gap.reason, gap.diagnostic, gap.transport, gap.via]),
    place: qualifiedEvidence(gap.causePlace, repo), label: `${gap.reason}/${gap.diagnostic.cause}`,
    qualifiers: [{ name: gap.transport }, ...(gap.via === undefined ? [] : [{ name: "through", value: gap.via }])],
    childrenAreAnswer: true, children: gap.callers.map(caller => ({
      ...callSiteRow({ ...caller, reason: gap.reason, transport: gap.transport, diagnostic: gap.diagnostic, evidence: caller.through ?? [] }, repo),
      label: `${caller.symbol}${caller.stated === undefined ? "" : ` ${statedRequestText({ ...caller, transport: gap.transport }, gap.diagnostic.cause)}`}`,
      qualifiers: caller.deferred === true ? [{ name: "deferred" }] : [],
    })),
  };
}

export function repositorySourceLine(source: WorkspaceSource): string {
  const label = { request: "the request", persisted: `${FIXED_LAYER_DIRECTORY}/${WORKSPACE_MANIFEST_FILE}`, none: "nothing: this answer covers the bound repository alone" }[source];
  return `repositories declared by: ${label}`;
}

function cutCausePlaces(causes: readonly string[], repo?: string): { evidence: Place[]; unplaced: string[]; summary: string } {
  const evidence: Place[] = [];
  const unplaced: string[] = [];
  for (const cause of causes) {
    const match = /^(.*):(\d+)(?:-(\d+))? (.+)$/.exec(cause);
    if (match === null) unplaced.push(cause);
    else evidence.push({ ...(repo === undefined ? {} : { repo }), path: match[1]!, line: Number(match[2]), ...(match[3] === undefined ? {} : { endLine: Number(match[3]) }), via: match[4]! });
  }
  const counts = [...Map.groupBy(evidence, (place) => place.via!)].map(([kind, places]) => {
    const files = new Set(places.map((place) => place.path)).size;
    return `${places.length} ${kind} in ${files} ${files === 1 ? "file" : "files"}`;
  });
  return { evidence, unplaced, summary: counts.length === 0 ? "" : `; cause: ${counts.join(", ")}` };
}
