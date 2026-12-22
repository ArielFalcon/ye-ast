import { withCuts } from "../../domain/shared/question.ts";
import { formatAccessPath, relatePaths, type AccessPath } from "../../domain/contracts/access-path.ts";
import { consequencesFact, OLD_ACCEPTANCE, OLD_GUARANTEE, type AnswerBody, type ConsequenceFinding, type ConsequencesValue, type HypothesisAnswer, type LocatedHop, type ProducerConsequence, type UseConsequence } from "../../domain/contracts/consequence-fact.ts";
import { writtenChange } from "../../domain/contracts/change.ts";
import { carrierKey, siteFile, siteLine, type Carrier, type CarrierSite, type EnteredCall, type FlowFrontier, type FlowNext, type FlowResult, type FlowUse, type Hop } from "../../domain/contracts/consumer-flow.ts";
import { formatHypothesis, parseHypothesis, type Hypothesis, type RequestHypothesis, type ResponseHypothesis } from "../../domain/contracts/hypothesis.ts";
import { writtenRequestChange } from "../../domain/contracts/request-change.ts";
import { decideProducer, firstRejectedWrite, type Origin, type SettledOrigin } from "../../domain/contracts/request-origin.ts";
import { decideUse, type Decision, type Verdict } from "../../domain/contracts/verdict.ts";
import { canonicalJson } from "../../domain/shared/canonical-json.ts";
import { compareText } from "../../domain/shared/code-node.ts";
import { ANYTHING, type CallSiteReach, type Cut, type CutReason, type Evidence, type Fact, type FactBase, type UnknownReason } from "../../domain/shared/fact.ts";
import type { Link, LinkBasis } from "../../domain/topology/link.ts";
import { callSiteReach, type PlacedCallSite } from "../../domain/topology/call-site.ts";
import type { RepositoryEvidence } from "../../domain/shared/repository-evidence.ts";
import type { ContractConsequencesQueries } from "../../ports/contract-consequences-queries.port.ts";
import type { ConsumerPlacedSites, ConsumerSession, ConsumerSources, PreparedWorkspace, WrittenElsewhere } from "../../ports/consumer-sources.port.ts";
import type { RequestOriginReader } from "../../ports/request-origins.port.ts";
import type { Result } from "../../domain/shared/result.ts";
import { isCallOf } from "./consumer-sources.ts";
import { httpRouteName } from "../../domain/entrypoints/http-route.ts";
import { placeAt } from "../../domain/impact/impact-cuts.ts";

/** The bases that say the call reaches this operation; the others say it may, and are reported where they stop. */
const QUALIFIED_BASES: ReadonlySet<LinkBasis> = new Set(["exact", "base-path"]);

export interface ContractConsequencesQueriesDeps {
  sources: ConsumerSources;
  /** The operation that answers a change, which derives its hypotheses and answers them with `answerOn`. */
  ofChange: ContractConsequencesQueries["ofChange"];
}

/**
 * The call that handed the value to a function through an argument, and the function it entered. A template expression
 * that handed it to a component method also names where the method's result goes back to, and the method by its name only.
 */
interface Entry extends EnteredCall {
  repo: string;
  returnsTo?: Extract<CarrierSite, { kind: "template-call-result" }>;
}

/** A boundary still to follow: the link the value came through and, nearest last, the calls that entered the functions it is inside. */
interface Pending {
  carrier: Carrier;
  chain: readonly Hop[];
  link: Link;
  entries: readonly Entry[];
  trail?: readonly string[];
  evidence?: readonly Evidence[];
}

const located = (evidence: Evidence, repo: string): RepositoryEvidence => ({ ...evidence, repo });
const locatedHops = (hops: readonly Hop[], repo: string): LocatedHop[] => hops.map((hop) => ({ ...hop, evidence: located(hop.evidence, repo) }));

export function createContractConsequencesQueries({ sources, ofChange }: ContractConsequencesQueriesDeps): ContractConsequencesQueries {
  return {
    async ofHypotheses({ hypotheses, ...workspace }) {
      const parsed: Hypothesis[] = [];
      for (const [index, input] of hypotheses.entries()) {
        const hypothesis = parseHypothesis(input);
        if (!hypothesis.ok) return { ok: false, fault: { kind: "invalid-hypothesis", detail: `hypotheses[${index}]: ${hypothesis.fault.detail}`, index, refusal: hypothesis.fault } };
        parsed.push(hypothesis.value);
      }
      return sources.withWorkspace(workspace, async (prepared) => {
        const asked = { hypotheses: parsed.map(formatHypothesis) };
        const base = prepared.base(asked);
        const answered: Answered[] = [];
        for (const hypothesis of parsed) answered.push(await answerOn(prepared, base, hypothesis));
        return assemble(prepared, prepared.base(asked), answered);
      });
    },
    ofChange,
  };
}

/** One hypothesis answered, and the call sites its answer searched. */
export interface Answered {
  answer: HypothesisAnswer;
  sites: readonly RepositoryEvidence[];
}

/** The composite fact of the answers, whose evidence is every call site they searched. */
export function assemble(workspace: PreparedWorkspace, base: FactBase, answered: readonly Answered[], change?: ConsequencesValue["change"]): Fact<ConsequencesValue> {
  const sites = [...new Map(answered.flatMap((one) => one.sites).map((place) => [canonicalJson(place), place])).values()].sort((a, b) => compareEvidence(a, b) || compareText(a.repo, b.repo));
  const value: ConsequencesValue = { repositorySnapshots: workspace.repositorySnapshots, answers: answered.map(({ answer }) => answer), ...(change === undefined ? {} : { change }) };
  return consequencesFact({ ...base, evidence: sites }, value);
}

const assumedOf = (hypothesis: Hypothesis): Pick<AnswerBody, "hypothesis" | "oldContract"> =>
  hypothesis.target === "response"
    ? {
        hypothesis: {
          method: hypothesis.method,
          path: hypothesis.path,
          target: hypothesis.target,
          property: formatAccessPath(hypothesis.property),
          change: writtenChange(hypothesis.change),
          ...(hypothesis.change.renamedTo === undefined ? {} : { renamedTo: formatAccessPath(hypothesis.change.renamedTo) }),
          ...(hypothesis.change.elementsAt === undefined ? {} : { elementsAt: formatAccessPath(hypothesis.change.elementsAt) }),
        },
        oldContract: hypothesis.change.oldGuarantee ?? OLD_GUARANTEE,
      }
    : { hypothesis: { method: hypothesis.method, path: hypothesis.path, target: hypothesis.target, property: formatAccessPath(hypothesis.property), change: writtenRequestChange(hypothesis.change) }, oldContract: hypothesis.change.oldAcceptance ?? OLD_ACCEPTANCE };

/** The consequences of one hypothesis on a workspace already prepared, so a caller with several hypotheses prepares once. */
export async function answerOn(workspace: PreparedWorkspace, base: FactBase, hypothesis: Hypothesis, derivedFrom?: AnswerBody["derivedFrom"]): Promise<Answered> {
  const stated = { ...assumedOf(hypothesis), ...(derivedFrom === undefined ? {} : { derivedFrom }) };
  const unknown = (reason: UnknownReason, detail: string): Answered => ({ answer: { ...stated, findings: [], status: "unknown", reason, detail }, sites: [] });
  const session = await workspace.session(hypothesis);
  if (!session.ok) return unknown("source-unreadable", session.fault.detail);
  const operation = httpRouteName({ method: hypothesis.method, path: hypothesis.path });
  const selected = selectCalls(session.value, operation);
  if (!selected.ok) return unknown("unresolved", selected.fault);
  const followed = hypothesis.target === "response" ? await consequencesOf(session.value, selected.value, hypothesis) : await producersOf(session.value, selected.value, hypothesis);
  const { lost, ...found } = followed;
  const body: AnswerBody = { ...stated, ...found };
  const remaining = [...workspace.cuts.flatMap((cut) => (cut.reason === "section-partial" ? workspace.sectionCuts[cut.at[0]!] ?? [cut] : [cut])), ...session.value.cutsAfterWalk(), ...cutsAt("join-unsettled", selected.value.open), ...cutsAt("use-unproven", lost)];
  const sealed = withCuts(base, body, remaining, { kind: "operation", transport: "http", excludes: session.value.excludes });
  return { answer: sealed.status === "partial" ? { ...body, status: "partial", cuts: sealed.cuts } : { ...body, status: "complete" }, sites: selected.value.sites.toSorted(compareEvidence) };
}

/** What one hypothesis was answered with, and the places a value was lost at, behind which a consumer may stand. */
type Followed = Pick<AnswerBody, "findings" | "silent" | "uncalled"> & { lost: readonly Unread[] };

/** An item of the answer that may hide a consumer or a producer. */
type Unread = Extract<ConsequenceFinding<UseConsequence | ProducerConsequence>, { status: "unknown" }>;

/** A cut per item, where it stopped: every undecided request of it, or the last place its value was seen at. */
function cutsAt(reason: CutReason, items: readonly Unread[]): Cut[] {
  const cuts = items.map(({ evidence }): Cut => {
    const requests = evidence.filter((place) => place.via === UNRESOLVED_CALL);
    const at = (requests.length > 0 ? requests : evidence.slice(-1)).map(({ path, line }) => placeAt(path, line));
    return { kind: "unresolved-link", at: [...new Set(at)], reason, reach: ANYTHING };
  });
  return [...new Map(cuts.map((cut) => [canonicalJson(cut), cut])).values()];
}

const UNRESOLVED_CALL = "unresolved-call-site";

/**
 * The HTTP call sites that call an operation: the qualified links to follow, the requests that may be the operation as
 * open items, and the handlers of an operation no request of the given repositories calls or may call.
 */
interface CallSelection {
  qualified: Link[];
  open: Unread[];
  unlinked: Unread[];
  sites: RepositoryEvidence[];
}

/** An operation no repository serves has no contract to change, so the hypothesis is unknown rather than a fault. */
function selectCalls(session: ConsumerSession, operation: string): Result<CallSelection, string> {
  if (session.serving.length === 0) return { ok: false, fault: `no repository of the workspace serves ${operation}${session.similar.length === 0 ? "" : `; served routes it could mean: ${session.similar.join(", ")}`}` };
  const open: Unread[] = [];
  const unlinked: Unread[] = [];
  const qualified: Link[] = [];
  const sites: RepositoryEvidence[] = [];
  const links = session.links
    .filter((link) => isCallOf(link, operation))
    .sort((a, b) => compareText(a.from.repo, b.from.repo) || compareText(a.from.file, b.from.file) || a.from.line - b.from.line || compareText(a.id, b.id));
  for (const link of links) {
    const { from, basis } = link;
    const at = { path: from.file, line: from.line };
    sites.push(located(at, from.repo));
    if (QUALIFIED_BASES.has(basis)) qualified.push(link);
    else open.push(frontierItem({ at, cause: "link-basis", reason: "unresolved", detail: basis, hops: [] }, [], from.repo));
  }
  for (const { from, repos } of session.ambiguousCalls) {
    const at = { path: from.file, line: from.line };
    sites.push(located(at, from.repo));
    open.push(frontierItem({ at, cause: "link-basis", reason: "unresolved", detail: `ambiguous:${repos.join("|")}`, hops: [] }, [], from.repo));
  }

  const reported = new Set(sites.map(({ repo, path, line }) => `${repo}\0${path}\0${line}`));
  const unresolved = [...new Map(session.unresolvedCalls
    .filter((call) => call.reach === undefined || !session.excludes(call.reach, call.addresses))
    .filter((call) => call.addresses === undefined || !reported.has(`${call.repo}\0${call.file}\0${call.line}`))
    .flatMap((call) => [
      located({ path: call.file, line: call.line, via: UNRESOLVED_CALL }, call.repo),
      ...(call.evidence ?? []).filter((place) => place.path !== call.file || place.line !== call.line).map((place) => located(place, call.repo)),
    ])
    .map((place) => [canonicalJson(place), place])).values()].sort(compareEvidence);
  if (links.length === 0 && session.ambiguousCalls.length === 0) {
    for (const { repo, handler } of session.serving) {
      const evidence = [...unresolved, located({ path: handler.path, line: handler.line, via: "no-call-site" }, repo)];
      (unresolved.length > 0 ? open : unlinked).push({ status: "unknown", reason: "unresolved", evidence });
    }
  } else if (unresolved.length > 0) {
    open.push({ status: "unknown", reason: "unresolved", evidence: unresolved });
  }
  return { ok: true, value: { qualified, open, unlinked, sites } };
}

async function consequencesOf(session: ConsumerSession, selected: CallSelection, hypothesis: ResponseHypothesis): Promise<Followed> {
  const uses: ConsequenceFinding<UseConsequence>[] = [];
  const lost: Unread[] = [];
  const uncalled: RepositoryEvidence[] = [];
  const placed = await placedSitesOf(session, selected.qualified);
  const queue: Pending[] = [];
  for (const link of selected.qualified) {
    const start = startOf(link, hypothesis, placed, session.excludes);
    if (start.kind === "ambiguous") lost.push(start.finding);
    else queue.push(start.pending);
  }
  let silent = 0;

  const seen = new Map<string, AccessPath>();
  const seenChains = new Set<string>();
  const flows = new Map<string, FlowResult>();
  const members = new Map<string, ReturnType<ConsumerSession["memberOccurrences"]>>();
  const callers = new Map<string, ReturnType<ConsumerSession["callers"]>>();
  const readCallers: ConsumerSession["callers"] = (declaration) => {
    const key = canonicalJson(declaration);
    const found = callers.get(key) ?? session.callers(declaration);
    callers.set(key, found);
    return found;
  };
  for (let index = 0; index < queue.length; index++) {
    const { carrier, chain, link, entries, trail = [], evidence: carried = [] } = queue[index]!;
    const repo = link.from.repo;
    const key = `${link.id}\0${carrierKey(carrier.site)}\0${canonicalJson(entries)}`;
    const before = seen.get(key);
    if (before !== undefined && relatePaths(before, carrier.path) !== "exact") {
      lost.push(frontierItem({ at: placeOf(carrier, chain), cause: "path-conflict", reason: "unresolved", hops: [] }, chain, repo, carried));
      continue;
    }
    if (trail.includes(key)) continue;
    const chainKey = `${key}\0${canonicalJson([chain, carried])}`;
    if (seenChains.has(chainKey)) continue;
    seenChains.add(chainKey);
    seen.set(key, carrier.path);
    const nextTrail = [...trail, key];

    const flowKey = canonicalJson(carrier);
    const result = flows.get(flowKey) ?? read(session, carrier);
    flows.set(flowKey, result);
    const report = (use: FlowUse, verdict: Verdict): void => {
      const evidence = [use.site, ...(verdict.kind === "admits" ? verdict.guards.map((guard) => guard.evidence) : []), ...carried].map((place) => located(place, repo));
      const value: UseConsequence = {
        repo,
        link: linkOf(link),
        verdict,
        operation: use.operation,
        path: formatAccessPath(use.path),
        changed: formatAccessPath(use.changed),
        chain: locatedHops([...chain, ...use.hops], repo),
      };
      uses.push({ status: "complete", evidence, value });
    };
    for (const use of result.uses) {
      const verdict = decideUse(use, hypothesis.change);
      if (verdict?.kind === "silent") silent++;
      else if (verdict !== undefined) report(use, verdict);
    }
    for (const frontier of result.frontiers) {
      const verdict = frontier.guarded === undefined ? undefined : decideUse(frontier.guarded, hypothesis.change);
      if (verdict !== undefined && isKeptOut(verdict)) report(frontier.guarded!, verdict);
      else lost.push(frontierItem(frontier, chain, repo, carried));
    }
    for (const next of result.next) {
      const entered = entriesAfter(carrier, next, entries);
      if (entered === "recursion") lost.push(frontierItem({ at: next.hops.at(-1)?.evidence ?? placeOf(carrier, chain), cause: "unmodelled-flow", reason: "unresolved", detail: "recursion", hops: [] }, chain, repo, [...carried, ...(next.evidence ?? [])]));
      else queue.push({ carrier: next.carrier, chain: [...chain, ...next.hops], link, entries: entered, trail: nextTrail, evidence: [...carried, ...(next.evidence ?? [])] });
    }
    if (carrier.site.kind === "member") {
      const memberKey = canonicalJson(carrier.site);
      const found = members.get(memberKey) ?? session.memberOccurrences(carrier.site);
      members.set(memberKey, found);
      const readers = readersOfMember(found, carrier.site, carrier.path, chain);
      for (const frontier of readers.frontiers) lost.push(frontierItem(frontier, chain, repo, carried));
      queue.push(...readers.next.map((next) => ({ ...next, link, trail: nextTrail, evidence: carried })));
    }
    if (carrier.site.kind === "return") {
      const returned = returnsOf(readCallers, carrier.site, carrier.path, chain, entries, result);
      for (const frontier of returned.frontiers) lost.push(frontierItem(frontier, chain, repo, carried));
      if (returned.uncalled !== undefined) {
        const elsewhere = await session.writtenElsewhere(carrier.site);
        if (isNowhere(elsewhere)) uncalled.push(located(returned.uncalled, repo));
        else lost.push(namedAt(frontierItem({ at: returned.uncalled, cause: "no-caller", reason: "unresolved", hops: [] }, chain, repo, carried), elsewhere));
      }
      queue.push(...returned.next.map((next) => ({ ...next, link, trail: nextTrail, evidence: carried })));
    }
  }

  return { ...(hypothesis.change.values === undefined ? {} : { silent }), ...uncalledOf(uncalled), findings: [...selected.open, ...selected.unlinked, ...uses, ...lost].sort(compareFindings), lost };
}

const isNowhere = (elsewhere: WrittenElsewhere): boolean => elsewhere !== "not-read" && elsewhere.length === 0;

/** A doubt about who calls a function, with the places that write its name before the function's own. */
function namedAt<T extends Unread>(item: T, elsewhere: WrittenElsewhere): T {
  if (elsewhere === "not-read") return item;
  return { ...item, evidence: [...item.evidence.slice(0, -1), ...elsewhere.map((place) => ({ ...place, via: "written-name" })), ...item.evidence.slice(-1)] };
}

/** Whether the guards of a use keep every value the change introduces from it, so nothing of the change goes on. */
const isKeptOut = (verdict: Decision): verdict is Verdict => verdict.kind === "admits" || (verdict.kind === "review" && verdict.reason === "removed-behind-guard");

/** The placed sites of each repository a qualified link starts in, read once per repository by the session that holds it. */
async function placedSitesOf(session: ConsumerSession, links: readonly Link[]): Promise<ReadonlyMap<string, ConsumerPlacedSites>> {
  const repos = [...new Set(links.map((link) => link.from.repo))].sort(compareText);
  return new Map(await Promise.all(repos.map(async (repo) => [repo, await session.placedSites(repo)] as const)));
}

/** Where a qualified link's value is followed from: one boundary, or an ambiguity frontier when its issuing call is not established. */
type Start = { kind: "start"; pending: Pending } | { kind: "ambiguous"; finding: Unread };

interface IssuingCall {
  file: string;
  line: number;
  symbol: string;
}

/**
 * The issuing calls a link's reported sites establish (ADR-0044 decision 7): `direct` when no site came through owned
 * bodies, the one or several owned placed calls its owned leaves are, or `unplaced` when an owned leaf is no placed call
 * or no owned leaf ends the owned bodies, which names every owned origin and never stands for `direct`.
 */
type Issuing =
  | { kind: "direct" }
  | { kind: "one"; call: IssuingCall }
  | { kind: "several"; calls: readonly IssuingCall[] }
  | { kind: "unplaced"; origins: readonly { file: string; line: number }[] };

/**
 * The boundary a link's value is followed from (ADR-0044 decision 7, ADR-0051 decision 7): a propagated link starts at
 * its one issuing owned call, with the call it was reached from as the second step of the chain, and a direct site starts
 * where the join reported it. Several issuing calls, placed sites the session did not read and origins no placed call
 * stands at start no carrier: each is an ambiguity frontier at the link's call naming what is known.
 */
function startOf(link: Link, hypothesis: ResponseHypothesis, placed: ReadonlyMap<string, ConsumerPlacedSites>, excludes: ConsumerSession["excludes"]): Start {
  const { from } = link;
  const placing = placed.get(from.repo) ?? { kind: "not-read" };
  if (placing.kind === "not-read") return ambiguous(from, [], "not-read");
  const issuing = issuingOf(sitesAt(from, placing.sites, excludes), placing.sites, placing.owned);
  switch (issuing.kind) {
    case "several":
      return ambiguous(from, issuing.calls);
    case "unplaced":
      return ambiguous(from, issuing.origins, "unplaced");
    case "direct":
      return { kind: "start", pending: { carrier: { site: { kind: "call-site", ...from }, path: hypothesis.property }, chain: [{ step: "http-call", evidence: { path: from.file, line: from.line, via: `basis:${link.basis}` } }], link, entries: [] } };
    case "one": {
      const { call } = issuing;
      return {
        kind: "start",
        pending: {
          carrier: { site: { kind: "call-site", repo: from.repo, ...call }, path: hypothesis.property },
          chain: [
            { step: "http-call", evidence: { path: call.file, line: call.line } },
            { step: "caller", evidence: { path: from.file, line: from.line } },
          ],
          link,
          entries: [],
        },
      };
    }
  }
}

/** The ambiguity frontier of a link whose issuing call is not one: each place known to issue it is a chain step, and the link's own call site is its final place. */
function ambiguous(from: Link["from"], places: readonly { file: string; line: number }[], detail?: string): Start {
  const hops = places.map((place): Hop => ({ step: "http-call", evidence: { path: place.file, line: place.line } }));
  return { kind: "ambiguous", finding: frontierItem({ at: { path: from.file, line: from.line }, cause: "ambiguous-caller", reason: "unresolved", ...(detail === undefined ? {} : { detail }), hops }, [], from.repo) };
}

/**
 * The placed site the join reported for a link: the same file, line and enclosing symbol, the same column when the link
 * states one, and the operation the link reaches. Several operations can be written at one place, so the operation is
 * decided by the session's own matcher, never by the first site found; no site that reaches the operation is no site.
 */
function sitesAt(from: Link["from"], sites: readonly PlacedCallSite[], excludes: ConsumerSession["excludes"]): PlacedCallSite[] {
  const here = sites.filter(({ site }) => site.file === from.file && site.line === from.line && site.symbol === from.symbol);
  const at = from.column === undefined ? here : here.filter(({ column }) => column !== undefined && column + 1 === from.column);
  return at.filter(({ site }) => !excludes(callSiteReach(site)));
}

/** The issuing calls of the sites a link reaches: each owned leaf as the placed call at its place, once, in file then line order. */
function issuingOf(sites: readonly PlacedCallSite[], placed: readonly PlacedCallSite[], owned: ReadonlySet<string>): Issuing {
  if (sites.some((site) => site.issuingBoundary === "site")) {
    if (sites.length === 1) return { kind: "direct" };
    return unplaced(sites.flatMap((site) => [site.site, ...(site.origins ?? []).filter((origin) => owned.has(origin.file))]));
  }
  const origins = sites.flatMap((site) => (site.origins ?? []).filter((origin) => owned.has(origin.file)));
  if (origins.length === 0) return { kind: "direct" };
  const leaves = origins.filter((origin) => origin.kind === "leaf");
  if (leaves.length === 0) return unplaced(origins);
  const calls = leaves.flatMap((leaf) => placed.filter((candidate) => candidate.site.file === leaf.file && candidate.site.line === leaf.line && candidate.column === leaf.column).slice(0, 1));
  if (calls.length < leaves.length) return unplaced(leaves);
  const issuing = inFileOrder(calls.map(({ site }) => ({ file: site.file, line: site.line, symbol: site.symbol })));
  return issuing.length === 1 ? { kind: "one", call: issuing[0]! } : { kind: "several", calls: issuing };
}

const unplaced = (origins: readonly { file: string; line: number }[]): Issuing => ({ kind: "unplaced", origins: inFileOrder(origins.map(({ file, line }) => ({ file, line }))) });

const inFileOrder = <Place extends { file: string; line: number }>(places: readonly Place[]): Place[] =>
  [...new Map(places.map((place) => [canonicalJson(place), place])).values()].sort((a, b) => compareText(a.file, b.file) || a.line - b.line);

const linkOf = (link: Link): UseConsequence["link"] => ({ id: link.id, basis: link.basis, call: { file: link.from.file, line: link.from.line, symbol: link.from.symbol }, handler: { repo: link.to.repo, ...link.to.handler } });

/**
 * The producers of a request body: each qualified HTTP call site that sends the operation's request, with what it can
 * write at the changed property, followed backward from the call through the callers of the functions that pass it on.
 */
async function producersOf(session: ConsumerSession, selected: CallSelection, hypothesis: RequestHypothesis): Promise<Followed> {
  const findings: AnswerBody["findings"][number][] = [...selected.open, ...selected.unlinked];
  const uncalled: RepositoryEvidence[] = [];
  for (const link of selected.qualified) findings.push(...(await producerOf(session, link, hypothesis, session.requestOrigins(link.from.repo), uncalled)));
  return { ...uncalledOf(uncalled), findings: findings.sort(compareFindings), lost: [] };
}

/** The functions nobody of the given repositories calls, once each: the value ends there. */
function uncalledOf(places: readonly RepositoryEvidence[]): Pick<AnswerBody, "uncalled"> {
  const distinct = [...new Map(places.map((place) => [canonicalJson(place), place])).values()];
  return distinct.length === 0 ? {} : { uncalled: distinct.sort((a, b) => compareText(a.repo, b.repo) || compareEvidence(a, b)) };
}

async function producerOf(session: ConsumerSession, link: Link, hypothesis: RequestHypothesis, reader: RequestOriginReader | undefined, uncalled: RepositoryEvidence[]): Promise<ConsequenceFinding<ProducerConsequence>[]> {
  const { from, basis } = link;
  const repo = from.repo;
  const call: Hop = { step: "http-call", evidence: { path: from.file, line: from.line, via: `basis:${basis}` } };
  const unreadable: Origin = { kind: "frontier", reason: "untracked", detail: "no-origin-reader", at: { path: from.file, line: from.line }, hops: [], conditions: [] };
  const start: Origin[] = reader === undefined ? [unreadable] : [...(await reader.ofBody({ file: from.file, line: from.line, symbol: from.symbol, ...(from.column === undefined ? {} : { column: from.column }) }, hypothesis.property))];
  const work: OriginStep[] = start.map((origin) => ({ origin, through: [] }));
  const settled: SettledOrigin[] = [];
  const named = new Map<SettledOrigin, WrittenElsewhere>();
  for (let index = 0; index < work.length; index++) {
    const { origin, through, elsewhere } = work[index]!;
    if (origin.kind === "parameter") work.push(...(await resolveParameter(session, reader!, repo, origin, through, uncalled)));
    else {
      settled.push(origin);
      if (elsewhere !== undefined) named.set(origin, elsewhere);
    }
  }
  const { rejected, unread } = hypothesis.change;
  const verdict = decideProducer(settled, rejected, unread);
  const witness = firstRejectedWrite(settled, rejected);
  const decided: ConsequenceFinding<ProducerConsequence> = {
    status: "complete",
    evidence: [located({ path: from.file, line: from.line }, repo), ...(witness === undefined ? [] : [located(witness.at, repo)])],
    value: { repo, link: linkOf(link), verdict, path: formatAccessPath(hypothesis.property), chain: locatedHops([call, ...(witness?.hops ?? [])], repo) },
  };
  const frontiers = settled.flatMap((origin): ConsequenceFinding<ProducerConsequence>[] => {
    if (origin.kind !== "frontier") return [];
    const via = origin.detail === undefined ? origin.reason : `${origin.reason}:${origin.detail}`;
    return [namedAt({ status: "unknown", reason: "unresolved", evidence: chainEvidence([call, ...origin.hops], { ...origin.at, via }, repo) }, named.get(origin) ?? [])];
  });
  return [decided, ...frontiers];
}

/** An origin still to settle, and the parameters it was reached through: a parameter met again on that way is a recursion, while one reached by another way is a result to compute again. */
interface OriginStep {
  origin: Origin;
  through: readonly string[];
  /** Where the name of the function it is lost at is written. */
  elsewhere?: WrittenElsewhere;
}

/** What a parameter holds at each proven caller of its function; a caller the graph cannot prove, a function a library may call and a recursion are frontiers, and one nobody calls sends nothing. */
async function resolveParameter(session: ConsumerSession, reader: RequestOriginReader, repo: string, origin: Extract<Origin, { kind: "parameter" }>, through: readonly string[], uncalled: RepositoryEvidence[]): Promise<OriginStep[]> {
  const { parameter } = origin;
  const key = canonicalJson([parameter.file, parameter.symbol, parameter.line, parameter.index, parameter.path, parameter.body]);
  const lost = (at: Evidence, detail: string): OriginStep => ({ origin: { kind: "frontier", reason: "unresolved-callers", detail, at, hops: origin.hops, conditions: origin.conditions }, through });
  const declaration = { path: parameter.file, line: parameter.line };
  if (through.includes(key)) return [lost(declaration, "recursion")];
  const found = session.callers({ repo, file: parameter.file, symbol: parameter.symbol, line: parameter.line });
  if (found.kind === "unavailable") return [lost(declaration, "graph-unavailable")];
  if (found.kind === "unresolved") return [lost(declaration, "unresolved")];
  if (found.callers.length === 0) {
    const run = session.flow.follow({ site: { kind: "return", repo, file: parameter.file, symbol: parameter.symbol, line: parameter.line }, path: parameter.path });
    const elsewhere = run.calledOnlyWhereWritten === true ? await session.writtenElsewhere({ repo, file: parameter.file, symbol: parameter.symbol, line: parameter.line }) : "not-read";
    if (!isNowhere(elsewhere)) return [{ ...lost(declaration, "no-caller"), elsewhere }];
    uncalled.push(located(declaration, repo));
    return [];
  }
  const resolved: OriginStep[] = [];
  for (const caller of found.callers) {
    const at: Evidence = { path: caller.resource ?? caller.file, line: caller.at ?? caller.line };
    if (caller.resource !== undefined) resolved.push(lost(at, "template-caller"));
    else if (caller.kind === "reference") resolved.push(lost(at, "function-reference"));
    else if (!caller.proven) resolved.push(lost(at, "ambiguous-caller"));
    else if (caller.at === undefined) resolved.push(lost(at, "unresolved-caller"));
    else {
      const argument = await reader.ofArgument({ file: caller.file, line: caller.at, callee: parameter.symbol }, parameter.index, parameter.path, parameter.body);
      const step: Hop = { step: "caller", evidence: { path: caller.file, line: caller.at } };
      for (const value of argument.kind === "omitted" ? parameter.omitted : argument.origins) resolved.push({ origin: { ...value, hops: [...origin.hops, step, ...value.hops], conditions: [...origin.conditions, ...value.conditions] }, through: [...through, key] });
    }
  }
  return resolved;
}

function read(session: ConsumerSession, carrier: Carrier): FlowResult {
  const { site } = carrier;
  if (site.kind === "template-call-result") return session.templates.follow({ site, path: carrier.path });
  const flow = session.flow.follow(carrier);
  const template = site.kind === "member" ? session.templates.follow({ site, path: carrier.path }) : undefined;
  if (template === undefined) return flow;
  return { uses: [...flow.uses, ...template.uses], next: [...flow.next, ...template.next], frontiers: [...flow.frontiers, ...template.frontiers] };
}

/**
 * The places outside the declaring class that read a member holding the value. The reads in a template are the template
 * reader's; one through any receiver the graph did not resolve is lost, since two instances of a class share no field.
 */
function readersOfMember(found: ReturnType<ConsumerSession["memberOccurrences"]>, site: Extract<CarrierSite, { kind: "member" }>, path: AccessPath, chain: readonly Hop[]): { next: Omit<Pending, "link">[]; frontiers: FlowFrontier[] } {
  const declaration = { path: site.file, line: site.line ?? 1 };
  if (found.kind === "unavailable") return { next: [], frontiers: [{ at: declaration, cause: "graph-unavailable", reason: "index-unavailable", detail: "member-readers", hops: [] }] };
  if (found.kind === "unresolved") return { next: [], frontiers: [{ at: declaration, cause: "unresolved-caller", reason: "unresolved", detail: "member-readers", hops: [] }] };
  const next: Omit<Pending, "link">[] = [];
  const frontiers: FlowFrontier[] = [];
  for (const { file, line, column, receiver } of found.occurrences) {
    if (receiver === "template") continue;
    if (receiver === "other") frontiers.push({ at: { path: file, line }, cause: "unmodelled-flow", reason: "unresolved", detail: "member-receiver", hops: [] });
    else next.push({ carrier: { site: { kind: "member-read", repo: site.repo, file, line, column, owner: site.owner, member: site.member }, path }, chain, entries: [] });
  }
  return { next, frontiers };
}

/**
 * Where a value goes when its function returns it. A value that entered the function through an argument leaves at the
 * result of that very call; any other return continues at the places that depend on the function, each occurrence on its own.
 */
function returnsOf(callers: ConsumerSession["callers"], site: Extract<CarrierSite, { kind: "return" }>, path: AccessPath, chain: readonly Hop[], entries: readonly Entry[], flowed: FlowResult): { next: Omit<Pending, "link">[]; frontiers: FlowFrontier[]; uncalled?: Evidence } {
  const declaration = { path: site.file, line: site.line };
  const entry = entries.at(-1);
  if (entry?.returnsTo !== undefined) {
    if (entry.callee.symbol !== site.symbol) return { next: [], frontiers: [{ at: declaration, cause: "unmodelled-flow", reason: "unresolved", detail: "return-context", hops: [] }] };
    return { next: [{ carrier: { site: entry.returnsTo, path }, chain: [...chain, { step: "caller", evidence: entry.at }], entries: entries.slice(0, -1) }], frontiers: [] };
  }
  if (entry !== undefined) {
    if (entry.callee.file !== site.file || entry.callee.symbol !== site.symbol || entry.callee.line !== site.line) return { next: [], frontiers: [{ at: declaration, cause: "unmodelled-flow", reason: "unresolved", detail: "return-context", hops: [] }] };
    const call = { kind: "call-result" as const, repo: entry.repo, file: entry.at.path, line: entry.at.line, ...(entry.at.column === undefined ? {} : { column: entry.at.column }), callee: site.symbol };
    return { next: [{ carrier: { site: call, path }, chain: [...chain, { step: "caller", evidence: { path: entry.at.path, line: entry.at.line } }], entries: entries.slice(0, -1) }], frontiers: [] };
  }
  const found = callers(site);
  if (found.kind === "unavailable") return { next: [], frontiers: [{ at: declaration, cause: "graph-unavailable", reason: "index-unavailable", hops: [] }] };
  if (found.kind === "unresolved") return { next: [], frontiers: [{ at: declaration, cause: "unresolved-caller", reason: "unresolved", hops: [] }] };
  if (found.callers.length === 0) {
    if (flowed.next.length > 0) return { next: [], frontiers: [] };
    return flowed.calledOnlyWhereWritten ? { next: [], frontiers: [], uncalled: declaration } : { next: [], frontiers: [{ at: declaration, cause: "no-caller", reason: "unresolved", hops: [] }] };
  }

  const registered = new Set([...flowed.next.flatMap(({ hops }) => hops), ...flowed.frontiers.flatMap(({ hops }) => hops), ...flowed.uses.flatMap(({ hops }) => hops)].filter((hop) => hop.step === "resolver-input").map(({ evidence }) => `${evidence.path}:${evidence.line}`));
  const next: Omit<Pending, "link">[] = [];
  const frontiers: FlowFrontier[] = [];
  for (const caller of found.callers) {
    const at: Evidence = { path: caller.resource ?? caller.file, line: caller.at ?? caller.line, ...(caller.kind === "call" && caller.provenance === "heuristic" ? { confidence: caller.confidence } : {}) };
    const lost = (cause: FlowFrontier["cause"], detail?: string) => frontiers.push({ at, cause, reason: "unresolved", ...(detail === undefined ? {} : { detail }), hops: [] });
    if (caller.resource !== undefined) lost("unmodelled-flow", "template-caller");
    else if (caller.kind === "reference") {
      if (!registered.has(`${at.path}:${at.line}`)) lost("unmodelled-flow", "function-reference");
    } else if (!caller.proven) lost("ambiguous-caller");
    else if (caller.at === undefined) lost("unresolved-caller");
    else {
      const call = { kind: "call-result" as const, repo: site.repo, file: caller.file, line: caller.at, callee: site.symbol };
      next.push({ carrier: { site: call, path }, chain: [...chain, { step: "caller", evidence: { path: caller.file, line: caller.at } }], entries: [] });
    }
  }
  return { next, frontiers };
}

/** The calls that entered the functions a value is inside once it continues at `next`; a parameter pushes one, a request inside wrappers states its own, a return keeps them, anything else leaves every function. */
function entriesAfter({ site }: Carrier, { carrier, hops, returnsTo, entered }: FlowNext, entries: readonly Entry[]): readonly Entry[] | "recursion" {
  if (entered !== undefined) return entered.map((call) => ({ ...call, repo: site.repo }));
  if (carrier.site.kind === "return" || carrier.site.kind === "call-result") return entries;
  let entry: Entry;
  if (carrier.site.kind === "method-parameter") {
    if (returnsTo === undefined) return [];
    entry = { repo: site.repo, at: hops.at(-1)?.evidence ?? { path: returnsTo.resource, line: 1 }, callee: { file: carrier.site.file, symbol: carrier.site.method, line: 0 }, returnsTo };
  } else {
    if (carrier.site.kind !== "parameter") return [];
    const call = hops.findLast((hop) => hop.step === "argument");
    if (call === undefined) return [];
    entry = { repo: site.repo, at: { path: call.evidence.path, line: call.evidence.line }, callee: { file: carrier.site.file, symbol: carrier.site.symbol, line: carrier.site.line } };
  }
  return entries.some((held) => canonicalJson(held) === canonicalJson(entry)) ? "recursion" : [...entries, entry];
}

function frontierItem(frontier: FlowFrontier, chain: readonly Hop[], repo: string, evidence: readonly Evidence[] = []): Unread {
  const via = frontier.detail === undefined ? frontier.cause : `${frontier.cause}:${frontier.detail}`;
  return { status: "unknown", reason: frontier.reason, evidence: chainEvidence([...chain, ...frontier.hops], { ...frontier.at, via }, repo, evidence) };
}

/**
 * The places a chain passed through on its way to `at`, which stays last: each place once, at its last pass, with the
 * label a pass gave it; two different labels at one place stay apart.
 */
function chainEvidence(hops: readonly Hop[], at: Evidence, repo: string, evidence: readonly Evidence[] = []): RepositoryEvidence[] {
  const places: RepositoryEvidence[] = [];
  for (const place of [...hops.map((hop) => hop.evidence), ...evidence, at].map((place) => located(place, repo))) {
    const earlier = places.findIndex((kept) => samePlace(kept, place) && (kept.via === undefined || place.via === undefined || kept.via === place.via));
    const via = place.via ?? (earlier === -1 ? undefined : places[earlier]!.via);
    if (earlier !== -1) places.splice(earlier, 1);
    places.push(via === undefined ? place : { ...place, via });
  }
  return places;
}

function samePlace(a: Evidence, b: Evidence): boolean {
  return a.path === b.path && a.line === b.line && a.endLine === b.endLine && a.column === b.column;
}

function placeOf({ site }: Carrier, chain: readonly Hop[]): Evidence {
  const line = siteLine(site);
  return line === undefined ? chain.at(-1)!.evidence : { path: siteFile(site), line };
}

function compareEvidence(a: Evidence, b: Evidence): number {
  return compareText(a.path, b.path) || a.line - b.line;
}

function compareFindings(a: ConsequenceFinding<UseConsequence | ProducerConsequence>, b: ConsequenceFinding<UseConsequence | ProducerConsequence>): number {
  const where = (finding: ConsequenceFinding<UseConsequence | ProducerConsequence>) => (finding.status === "complete" ? finding.evidence[0] : finding.evidence.at(-1))!;
  return compareEvidence(where(a), where(b)) || Number(a.status === "unknown") - Number(b.status === "unknown") || compareText(canonicalJson(a), canonicalJson(b));
}
