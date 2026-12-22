import type { ChangeFrontier, ClassifiedDifference, ConsequenceFinding, ConsequencesValue, HypothesisAnswer, ProducerConsequence, UseConsequence } from "../../../core/domain/contracts/consequence-fact.ts";
import { canonicalJson } from "../../../core/domain/shared/canonical-json.ts";
import type { Fact } from "../../../core/domain/shared/fact.ts";
import { completeText, cutCounts, renderFactNarrowing, renderFactStatus, undecidedOf } from "../../presentation-context.ts";
import type { UseEnd, UseOperation } from "../../../core/domain/contracts/use-operation.ts";
import type { Place, Presentation, Row, Section, Words } from "../model.ts";
import { nextSteps } from "../next-steps.ts";
import { cutSection, qualifiedEvidence } from "../rows.ts";

export const ROOT_PATH_TEXT = "(whole body)";
const accessPath = (path: string) => path === "" ? ROOT_PATH_TEXT : path;
const keyOf = (value: unknown) => canonicalJson(value);

const placeKey = ({ repo, path, line, column }: Place): string => keyOf([repo ?? "", path, line ?? 0, column ?? 0]);

/** What a use does with the value, as the code writes it: the accesses past the property, then how it ends. */
function operationText({ steps, end }: UseOperation): string {
  const accesses = steps.map((step) => `${step.optional ? "?." : step.kind === "member" ? "." : ""}${step.kind === "member" ? step.name : step.kind === "call" ? "()" : `[${step.key === undefined ? "" : JSON.stringify(step.key)}]`}`).join("");
  return [accesses, endText(end)].filter((part) => part !== "").join(" ");
}
function endText(end: UseEnd): string {
  switch (end.kind) {
    case "none": return "";
    case "iterate": return "iterated";
    case "destructure": return `destructured ${end.shape}`;
    case "compare": return `${end.operator}${end.literal === undefined ? "" : ` ${JSON.stringify(end.literal)}`}`;
    case "coerce": return `coerced by ${end.operator}`;
    case "consume": return `${end.as}${end.detail === undefined ? "" : ` ${end.detail}`}`;
    case "unmodelled": return end.detail;
  }
}

type LostFinding = Extract<ConsequenceFinding<UseConsequence | ProducerConsequence>, { status: "unknown" }>;
type FoundFinding = Exclude<ConsequenceFinding<UseConsequence | ProducerConsequence>, LostFinding>;

function findingRow(finding: FoundFinding, places: Map<string, number>): Row {
  const [first, ...others] = finding.evidence;
  const key = keyOf(finding);
  const { value } = finding;
  const verdict = value.verdict;
  const kind = "operation" in value ? "use" : "producer";
  const operation = "operation" in value ? operationText(value.operation) : "";
  const path = "operation" in value ? `reads ${accessPath(value.path)}${operation === "" ? "" : ` as ${operation}`}, changed ${accessPath(value.changed)}` : `writes ${accessPath(value.path)}`;
  const steps = value.chain.map(({ step, evidence }) => ({ ...qualifiedEvidence(evidence), via: step }));
  const guards = "guards" in verdict ? verdict.guards.map((guard) => ({ ...qualifiedEvidence(guard.evidence, value.repo), via: guard.kind })) : [];
  const written = verdict.kind === "incompatible" && typeof verdict.witness !== "string" ? verdict.witness : undefined;
  const conditions = (written?.conditions ?? []).map(({ expression, holds, at }) => ({ ...qualifiedEvidence(at, value.repo), via: `${holds ? "" : "not "}${expression}` }));
  const writtenAt = written === undefined ? [] : [qualifiedEvidence(written.at, value.repo)];
  const stated = new Set([...steps, ...guards, ...writtenAt].map(placeKey));
  const evidence = [...steps, ...guards, ...conditions, ...others.map(place => qualifiedEvidence(place)).filter((place) => !stated.has(placeKey(place)))];
  const reason = verdict.kind === "review" ? ` (${verdict.reason})` : "";
  const witness = verdict.kind !== "incompatible" ? "" : typeof verdict.witness === "string" ? `; witness ${verdict.witness}` : `; witness ${verdict.witness.value}`;
  const { call, handler } = value.link;
  const callPlace = { repo: value.repo, path: call.file, line: call.line };
  const handlerPlace = { repo: handler.repo, path: handler.path, line: handler.line, ...(handler.endLine === undefined ? {} : { endLine: handler.endLine }) };
  const children: Row[] = [];
  const reference = (kind: string, place: typeof callPlace, symbol: string) => {
    const identity = keyOf([kind, place, symbol]);
    const known = places.get(identity);
    if (known !== undefined) return known;
    const number = places.size + 1;
    places.set(identity, number);
    children.push({ key: `${key}\0${kind}`, place, label: `${kind} ${number} ${symbol}` });
    return number;
  };
  const callNumber = reference("call", callPlace, call.symbol);
  const handlerNumber = reference("handler", handlerPlace, handler.symbol);
  if (written !== undefined) children.push({ key: `${key}\0witness`, place: writtenAt[0]!, label: `witness ${written.value}` });
  return { key, label: `${kind} ${verdict.kind}${reason}; ${path}${witness}; via call ${callNumber}, handler ${handlerNumber}`, qualifiers: [{ name: value.link.basis }], ...(first === undefined ? {} : { place: qualifiedEvidence(first) }), evidence, children, childrenAreAnswer: true };
}

const UNRESOLVED_CALL = "unresolved-call-site";

/** The places a doubt stands at: every request that may be the operation, or the last place its value was followed to. */
function stopsOf({ evidence }: LostFinding): readonly Place[] {
  const requests = evidence.filter(({ via }) => via === UNRESOLVED_CALL);
  return (requests.length > 0 ? requests : evidence.slice(-1)).map((place) => qualifiedEvidence(place));
}

/** What stopped the walk, without what it says of one place: `unmodelled-sink` of `unmodelled-sink:open`. */
const causeOf = (finding: LostFinding): string => (stopsOf(finding)[0]?.via ?? "").split(":")[0]!;

const separated = (places: readonly Place[]): Exclude<Words, string> => places.flatMap((place, index) => (index === 0 ? [place] : [", ", place]));

/** The doubts of one cause: their count and every place they stand at, proven by what led to each. */
function lostRow(findings: readonly LostFinding[]): Row {
  const [first] = findings as [LostFinding];
  const stops = [...new Map(findings.flatMap(stopsOf).map((place) => [placeKey(place), place])).values()];
  const vias = new Set(findings.flatMap(stopsOf).map(({ via }) => via));
  const stated = vias.size === 1 ? [...vias][0] : causeOf(first);
  const isStated = (place: Place) => stops.some((stop) => placeKey(stop) === placeKey(place)) && (place.via === undefined || place.via === stated);
  const evidence = new Map(findings.flatMap((finding) => finding.evidence.map((place) => qualifiedEvidence(place))).filter((place) => !isStated(place)).map((place) => [keyOf(place), place]));
  return { key: keyOf(first), label: [`unknown (${first.reason}): ${stops.length}${stated === undefined || stated === "" ? "" : ` ${stated}`} at `, ...separated(stops)], evidence: [...evidence.values()] };
}

/** What tells a use from another one: everything but the way its value came. */
const useOf = ({ value: { chain, ...use }, evidence }: FoundFinding): string => keyOf([use, evidence[0]]);

/** A finding of an answer, and the answer and finding that stated it before. */
interface Stated { finding: ConsequenceFinding<UseConsequence | ProducerConsequence>; before?: { answer: number; finding: number } }

function findingRows(stated: readonly Stated[], places: Map<string, number>): Row[] {
  const groups = Map.groupBy(stated, ({ finding, before }) => (before !== undefined ? `before ${before.answer}` : finding.status === "unknown" ? `unknown ${finding.reason} ${causeOf(finding)}` : useOf(finding)));
  return [...groups.values()].flatMap((group): Row[] => {
    const [{ finding, before }] = group as [Stated];
    if (before !== undefined) return [{ key: keyOf(finding), label: `same as answer ${before.answer}, finding${group.length === 1 ? "" : "s"} ${group.map((one) => one.before!.finding).join(", ")}` }];
    if (finding.status === "unknown") return [lostRow(group.map((one) => one.finding as LostFinding))];
    return [findingRow(finding, places), ...group.slice(1).map((one): Row => ({ key: keyOf(one.finding), label: "", counted: { as: "other way to a use below" } }))];
  });
}

function answerRow(answer: HypothesisAnswer, index: number, seen: Map<string, NonNullable<Stated["before"]>>, places: Map<string, number>): Row {
  const { hypothesis } = answer;
  const changes = Array.isArray(hypothesis.change) ? hypothesis.change : [hypothesis.change];
  const name = `${hypothesis.method} ${hypothesis.path} ${hypothesis.target} ${hypothesis.property} ${changes.map(change => typeof change === "string" ? change : keyOf(change)).join(" + ")}`;
  const status = answer.status === "unknown" ? `unknown (${answer.reason}): ${answer.detail}` : answer.status === "partial" ? `partial (cuts: ${cutCounts(answer.cuts)})` : completeText(undecidedOf(answer.findings));
  const uncalled = (answer.uncalled ?? []).map((place) => qualifiedEvidence(place));
  const stated = answer.findings.map((finding, position): Stated => {
    const key = keyOf(finding);
    const before = seen.get(key);
    if (before === undefined) seen.set(key, { answer: index + 1, finding: position + 1 });
    return { finding, ...(before === undefined ? {} : { before }) };
  });
  return {
    key: keyOf(hypothesis),
    label: [
      `${name}: ${status}${answer.silent === undefined ? "" : `; ${answer.silent} silent uses`}${answer.status !== "unknown" && answer.findings.length === 0 ? "; no findings" : ""}`,
      ...(uncalled.length === 0 ? [] : ["; no given repository calls ", ...separated(uncalled)]),
    ],
    childrenAreAnswer: true,
    children: findingRows(stated, places),
  };
}

function differenceRow(difference: ClassifiedDifference, snapshots: { base: string; head: string }): Row {
  const sameSnapshot = snapshots.base === snapshots.head;
  const { level, rule, operation, property, subject, base, head, places } = difference;
  const about = subject === undefined ? "" : base === undefined && head === undefined ? ` (${subject})` : ` (${subject}: ${base === undefined ? "absent" : JSON.stringify(base)} -> ${head === undefined ? "absent" : JSON.stringify(head)})`;
  const basePlace = places.base === undefined ? undefined : { ...qualifiedEvidence(places.base), origin: sameSnapshot ? "head" : "base" };
  const headPlace = places.head === undefined ? undefined : { ...qualifiedEvidence(places.head), origin: "head" };
  const place = headPlace ?? basePlace;
  return { key: keyOf([difference, snapshots]), ...(level === "compatible" ? { counted: { as: "compatible difference" } } : {}), label: `${level} ${rule} ${operation}${property ? ` ${property}` : ""}${about}`, ...(place === undefined ? {} : { place }), evidence: [basePlace, headPlace].filter((item): item is NonNullable<typeof item> => item !== undefined) };
}

function frontierRow(frontier: ChangeFrontier, snapshots: { base: string; head: string }): Row {
  const origin = frontier.side === undefined ? undefined : frontier.side === "base" && snapshots.base !== snapshots.head ? "base" : "head";
  const [first, ...others] = frontier.evidence.map(place => ({ ...qualifiedEvidence(place), ...(origin === undefined ? {} : { origin }) }));
  const subject = [frontier.operation, frontier.target, frontier.property, frontier.side === undefined ? undefined : `at ${frontier.side}`].filter(Boolean).join(" ");
  return { key: keyOf([frontier, snapshots]), label: `${frontier.kind} (${frontier.reason})${subject === "" ? "" : ` ${subject}`}${frontier.detail === undefined ? "" : `: ${frontier.detail}`}`, ...(first === undefined ? {} : { place: first }), evidence: others };
}

export function present(fact: Fact<ConsequencesValue>): Presentation {
  const value = fact.status === "unknown" ? undefined : fact.value;
  const sections: Section[] = [];
  if (value !== undefined) {
    const seen = new Map<string, NonNullable<Stated["before"]>>();
    const places = new Map<string, number>();
    sections.push({ id: "value.answers", title: "answers", role: "answer", layout: "list", primary: true, rows: value.answers.map((answer, index) => answerRow(answer, index, seen, places)) });
    value.answers.forEach((answer, index) => {
      if (answer.status === "partial") sections.push(cutSection(answer.cuts, `value.answers.${index}.cuts`, `answer ${index + 1} cuts`));
    });
    const change = value.change;
    if (change !== undefined) {
      const derivation = change.derivation;
      if (derivation.status !== "unknown") {
        sections.push({ id: "value.change.derivation.value.differences", title: "differences", role: "answer", layout: "by-file", rows: derivation.value.differences.map(difference => differenceRow(difference, change.snapshots)) },
          { id: "value.change.derivation.value.frontiers", title: "frontiers", role: "answer", layout: "by-file", rows: derivation.value.frontiers.map(frontier => frontierRow(frontier, change.snapshots)) });
        if (derivation.status === "partial") sections.push(cutSection(derivation.cuts, "value.change.derivation.cuts", "derivation cuts"));
      }
      sections.push({ id: "value.change", title: "change", role: "context", layout: "list", rows: [{ key: keyOf([change.base, change.head, change.snapshots]), label: `${change.base} -> ${change.head} (commits @base ${change.snapshots.base} -> @head ${change.snapshots.head}); derivation ${derivation.status}${derivation.status === "unknown" ? ` (${derivation.reason})` : ""}` }] });
    }
  }
  sections.push(cutSection(fact.status === "partial" ? fact.cuts : []));
  const undecided = value?.answers.reduce((total, answer) => total + (answer.status === "unknown" ? 0 : undecidedOf(answer.findings)), 0) ?? 0;
  const sectionsByName = new Map<string, { status: string; reason?: string }>(value?.answers.map((answer, index) => [`answers.${index}`, answer]) ?? []);
  if (value?.change !== undefined) sectionsByName.set("change.derivation", value.change.derivation);
  const unknownSection = (name: string) => {
    const section = sectionsByName.get(name);
    return section?.status === "unknown" ? section.reason : undefined;
  };
  return { status: renderFactStatus(fact, "", { undecided, unknownSection }), snapshots: value === undefined || value.repositorySnapshots.length === 0 ? [fact.snapshot] : value.repositorySnapshots.map(item => item.snapshot), narrowing: renderFactNarrowing(fact), sections, next: nextSteps([fact, ...(value?.change === undefined ? [] : [value.change.derivation])]) };
}
