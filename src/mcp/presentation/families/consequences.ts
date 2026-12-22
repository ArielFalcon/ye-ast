import type { ChangeFrontier, ClassifiedDifference, ConsequenceFinding, ConsequencesValue, HypothesisAnswer, ProducerConsequence, UseConsequence } from "../../../core/domain/contracts/consequence-fact.ts";
import { canonicalJson } from "../../../core/domain/shared/canonical-json.ts";
import type { Fact } from "../../../core/domain/shared/fact.ts";
import { completeText, cutCounts, renderFactNarrowing, renderFactStatus, undecidedOf } from "../../presentation-context.ts";
import type { Presentation, Row, Section } from "../model.ts";
import { nextSteps } from "../next-steps.ts";
import { cutSection, qualifiedEvidence } from "../rows.ts";

export const ROOT_PATH_TEXT = "(whole body)";
const accessPath = (path: string) => path === "" ? ROOT_PATH_TEXT : path;
const keyOf = (value: unknown) => canonicalJson(value);

function findingRow(finding: ConsequenceFinding<UseConsequence | ProducerConsequence>, places: Map<string, number>): Row {
  const [first, ...others] = finding.evidence;
  const key = keyOf(finding);
  const evidence = others.map(place => qualifiedEvidence(place));
  if (finding.status === "unknown") return { key, label: `unknown (${finding.reason})`, ...(first === undefined ? {} : { place: qualifiedEvidence(first) }), evidence };
  const { value } = finding;
  const verdict = value.verdict;
  const kind = "operation" in value ? "use" : "producer";
  const path = "operation" in value ? `reads ${accessPath(value.path)}, changed ${accessPath(value.changed)}` : `writes ${accessPath(value.path)}`;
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
  if (verdict.kind === "incompatible" && typeof verdict.witness !== "string") children.push({ key: `${key}\0witness`, place: qualifiedEvidence(verdict.witness.at), label: `witness ${verdict.witness.value}` });
  return { key, label: `${kind} ${verdict.kind}${reason}; ${path}${witness}; via call ${callNumber}, handler ${handlerNumber}`, ...(first === undefined ? {} : { place: qualifiedEvidence(first) }), evidence, children, childrenAreAnswer: true };
}

function answerRow(answer: HypothesisAnswer, index: number, seen: Map<string, string>, places: Map<string, number>): Row {
  const { hypothesis } = answer;
  const changes = Array.isArray(hypothesis.change) ? hypothesis.change : [hypothesis.change];
  const name = `${hypothesis.method} ${hypothesis.path} ${hypothesis.target} ${hypothesis.property} ${changes.map(change => typeof change === "string" ? change : keyOf(change)).join(" + ")}`;
  const status = answer.status === "unknown" ? `unknown (${answer.reason}): ${answer.detail}` : answer.status === "partial" ? `partial (cuts: ${cutCounts(answer.cuts)})` : completeText(undecidedOf(answer.findings));
  return { key: keyOf(hypothesis), label: `${name}: ${status}${answer.silent === undefined ? "" : `; ${answer.silent} silent uses`}${answer.status !== "unknown" && answer.findings.length === 0 ? "; no findings" : ""}`, childrenAreAnswer: true, children: answer.findings.map((finding, at) => {
    const key = keyOf(finding);
    const first = seen.get(key);
    if (first !== undefined) return { key, label: `same as ${first}` };
    seen.set(key, `answer ${index + 1}, finding ${at + 1}`);
    return findingRow(finding, places);
  }) };
}

function differenceRow(difference: ClassifiedDifference, snapshots: { base: string; head: string }): Row {
  const sameSnapshot = snapshots.base === snapshots.head;
  const { level, rule, operation, property, subject, base, head, places } = difference;
  const about = subject === undefined ? "" : base === undefined && head === undefined ? ` (${subject})` : ` (${subject}: ${base === undefined ? "absent" : JSON.stringify(base)} -> ${head === undefined ? "absent" : JSON.stringify(head)})`;
  const basePlace = places.base === undefined ? undefined : { ...qualifiedEvidence(places.base), origin: sameSnapshot ? "head" : "base" };
  const headPlace = places.head === undefined ? undefined : { ...qualifiedEvidence(places.head), origin: "head" };
  const place = headPlace ?? basePlace;
  return { key: keyOf([difference, snapshots]), label: `${level} ${rule} ${operation}${property ? ` ${property}` : ""}${about}`, ...(place === undefined ? {} : { place }), evidence: [basePlace, headPlace].filter((item): item is NonNullable<typeof item> => item !== undefined) };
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
    const seen = new Map<string, string>();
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
