import ts from "typescript";
import { ELEMENT, elementAt, isElement, relatePaths, rewritePath, startsWith, type AccessPath, type PathMapping } from "../../domain/contracts/access-path.ts";
import { RESOURCE_STATE_MEMBERS, type CarrierSite, type EnteredCall, type FlowFrontier, type FlowNext, type FlowStep, type FlowUse, type FrontierCause, type Hop } from "../../domain/contracts/consumer-flow.ts";
import type { Absence, AccessStep, EqualityOperator, Literal, Predicate, UseEnd, UseOperation } from "../../domain/contracts/use-operation.ts";
import type { FallbackGuard, Guard, TestedGuard, UntestedGuard } from "../../domain/contracts/verdict.ts";
import type { Evidence, UnknownReason } from "../../domain/shared/fact.ts";
import type { Program, Unit } from "./consumer-flow.index.ts";
import {
  assignedBinding,
  calleeName,
  chainPath,
  constantValue,
  declaredBinding,
  declaredScope,
  declaredType,
  discardsValue,
  isUndeclaredName,
  isUndefined,
  keepingReturn,
  enclosingFunction,
  enclosingLoop,
  exits,
  isAsyncOrGenerator,
  isFunctionNode,
  isGenerator,
  isNullishLiteral,
  isModified,
  isNumericUnary,
  literalOf,
  mutatedTarget,
  mutationsWithin,
  staticObjectMethod,
  isTransparent,
  mayNotFollow,
  namedFunction,
  receiptOf,
  referencesOf,
  replacementOf,
  searchRoot,
  writesWithin,
  type Binding,
  type FunctionNode,
  type NamedFunction,
} from "./consumer-flow.syntax.ts";
import { HOLDER_ROWS, type HolderRow } from "./consumer-flow.holders.ts";
import { importedNameOf } from "./imported-name.ts";
import { symbolOf, type RequestCallLookup, type WrapperCall } from "./http-call-sites.adapter.ts";
import type { RequestSummary } from "../../domain/topology/request-summary.ts";
import { FUNCTIONS, isModule, METHODS, type FunctionRow, type MethodResult, type MethodRow } from "./consumer-flow.callees.ts";
import { isStream, resolveFunction, type Resolved } from "./consumer-flow.resolution.ts";
import { baseOf, createdComponent, holdsSignal, implementationsOf, memberReceiver, lineage, memberDeclaration, type ClassRef } from "./consumer-flow.classes.ts";
import { lineOf, objectOf, thisClass, unwrapped } from "./syntax.ts";
import { memberOf, observedOf } from "./request-summaries.ts";
import { isRewritten } from "./request-escapes.ts";

/** A value being followed: where the changed property sits in it, the steps taken, and the guards that hold on it. */
interface Trail {
  origin: AccessPath;
  hops: readonly Hop[];
  guards: readonly Guard[];
  binding?: Binding;
  controls?: boolean;
  /** The path that was read off the previous value to reach this one, until the next hop records it. */
  projected?: AccessPath;
}

export interface Held<T> {
  file: string;
  pos: number;
  value: T;
}

const PRESENT: Predicate = { kind: "absence", operator: "!=", absence: "null" };
const TRUTHY: Predicate = { kind: "truthy" };
const EQUALITY: ReadonlyMap<ts.SyntaxKind, EqualityOperator> = new Map([
  [ts.SyntaxKind.EqualsEqualsToken, "=="],
  [ts.SyntaxKind.ExclamationEqualsToken, "!="],
  [ts.SyntaxKind.EqualsEqualsEqualsToken, "==="],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, "!=="],
]);
const KEEPING_OPERATORS: ReadonlySet<string> = new Set([
  "catchError",
  "tap",
  "filter",
  "take",
  "takeLast",
  "first",
  "last",
  "finalize",
  "shareReplay",
  "share",
  "takeUntil",
  "takeWhile",
  "skip",
  "skipWhile",
  "skipLast",
  "distinctUntilChanged",
  "debounceTime",
  "throttleTime",
  "delay",
  "retry",
  "timeout",
  "observeOn",
  "subscribeOn",
]);
/** The operators that emit what the stream or promise their projection returns holds; an array it returns is taken apart. */
const FLATTENING_OPERATORS: ReadonlySet<string> = new Set(["switchMap", "mergeMap", "concatMap", "exhaustMap"]);
/** The operators that emit what their projection returns, called with that one function: a second one selects another result. */
const PROJECTING_OPERATORS: ReadonlySet<string> = new Set(["map", ...FLATTENING_OPERATORS]);
const CALLBACK_OPERATORS: ReadonlySet<string> = new Set(["tap", "filter", "first", "last", "takeWhile", "skipWhile"]);
/** The operators that emit only values their predicate returned a truthy value for. */
const SELECTING_OPERATORS: ReadonlySet<string> = new Set(["filter", "first", "last"]);
const ACCESSORS: ReadonlySet<string> = new Set(["value", "json"]);

function translate(guards: readonly Guard[], mappings: readonly PathMapping[]): Guard[] {
  return guards.flatMap((guard) => {
    const [covers] = rewritePath(guard.covers, mappings);
    return covers === undefined ? [] : [{ ...guard, covers }];
  });
}

function protects(guard: Guard, path: AccessPath): boolean {
  return guard.kind !== "non-null-assertion" && startsWith(guard.covers, path);
}

/**
 * A followed value ends in a use, a next carrier or a frontier. It ends without one only where no consumer can read the
 * change, by one of these rules: the read is disjoint from the changed path; the expression only tests or drops the
 * value; a callback's result is only tested, or a table method returns no element; a write is below a path that neither
 * the change nor a built-in method touches; the read is the member carrier's own `this` read, or a member of a class
 * provably unrelated to the owner; a later member replaces the copied property.
 */
export class Walker {
  readonly uses: Held<FlowUse>[] = [];
  readonly next: Held<FlowNext>[] = [];
  readonly frontiers: Held<FlowFrontier>[] = [];
  private readonly visited = new Set<string>();
  private readonly reported = new Set<string>();
  private readonly reportedFrontiers = new Set<string>();
  private readonly clauseTests = new WeakMap<ts.CaseOrDefaultClause, ClauseTest>();
  private readonly callbackResults = new Map<FunctionNode, MethodResult>();
  /** The names that hold a whole response of the client, by the binding they declare. */
  private readonly responses = new Set<number>();
  private readonly controlMembers = new WeakMap<ts.ClassLikeDeclaration, ReadonlySet<string>>();

  constructor(
    private readonly repo: string,
    private readonly program: Program,
    readonly unit: Unit,
    private readonly requests?: RequestCallLookup,
  ) {}

  startCallSite(site: Pick<Extract<CarrierSite, { kind: "call-site" }>, "line" | "column" | "symbol" | "observed">, path: AccessPath): void {
    const call = this.requests?.at({ file: this.unit.file, ...site });
    if (call === undefined) return this.lostAt(site.line, "no call at the reported site");
    const summary = this.requests?.of(call);
    let start: Trail = { origin: path, hops: [], guards: [] };
    if (summary !== undefined && !("kind" in summary)) return this.enterWrappers(call, summary.shapes, start);
    const forwarded = site.observed === undefined || summary === undefined ? undefined : { kind: "body" as const, container: "observable" as const, observed: site.observed };
    const result = forwarded ?? summary?.result;
    if (result?.kind !== "body") return this.frontier(call, "unmodelled-flow", `request-summary:${result?.kind === "unknown" ? result.cause : "unknown"}`, start);
    if (result.observed === "response") start = this.hopped(this.rewrapped(start, ["body"]), "response-body", call, [{ from: [], to: ["body"] }]);
    if (summary?.bodyAccess === "json") start = this.hopped(this.rewrapped(start, ["json"]), "response-body", call, [{ from: [], to: ["json"] }]);
    if (result.container === "resource") {
      if (mayParse(call.arguments[1])) this.frontier(call, "unmodelled-flow", "resource parse", start);
      start = this.hopped(this.rewrapped(start, ["value"]), "resource", call);
    }
    this.read(call, start);
  }

  /**
   * A call that runs a request inside other functions: the response is born at the request, so the value is followed from
   * there, entered through each call on the way. Calls that issue different requests do not say which one is asked about.
   */
  private enterWrappers(call: ts.CallExpression, shapes: RequestSummary["shapes"], t: Trail): void {
    const issued = this.requests!.bodiesOf(call);
    if (issued.length === 0 || (issued.length > 1 && new Set(shapes.map(({ method, path }) => `${method} ${path}`)).size > 1)) return this.frontier(call, "unmodelled-flow", "request-summary:dispatch-disagreement", t);
    for (const { wrappers } of issued) {
      const request = wrappers.at(-1)?.forwarded;
      const entered = wrappers.map(enteredCall);
      if (request === undefined || !entered.every((one) => one !== undefined)) {
        this.frontier(call, "unmodelled-flow", "request-summary:unnamed-function", t);
        continue;
      }
      const at = placeOf(request);
      const site: CarrierSite = { kind: "call-site", repo: this.repo, file: at.path, line: at.line, column: at.column, symbol: symbolOf(request) ?? "", ...this.observedThrough(request, wrappers) };
      this.next.push({ file: this.unit.file, pos: call.getStart(this.unit.tree), value: { carrier: { site, path: t.origin }, hops: [{ step: "http-call", evidence: { path: at.path, line: at.line } }], entered } });
    }
  }

  /** How the calls that lead to a request say its response comes back, when the request takes its options from a parameter of the function around it. */
  private observedThrough(request: ts.CallExpression, wrappers: readonly WrapperCall[]): { observed?: "body" | "response" } {
    let given = this.requests!.optionsOf(request);
    for (const { function: fn, call } of wrappers.toReversed()) {
      const name = given === undefined ? undefined : unwrapped(given);
      const parameter = name !== undefined && ts.isIdentifier(name) ? fn.parameters.find((candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === name.text) : undefined;
      if (parameter === undefined || !ts.isIdentifier(parameter.name)) break;
      const index = fn.parameters.indexOf(parameter);
      if (parameter.dotDotDotToken !== undefined || call.arguments.slice(0, index + 1).some(ts.isSpreadElement) || isRewritten(fn, declaredBinding(parameter.name, fn), ["observe"])) return {};
      const passed = call.arguments[index];
      given = passed === undefined || isUndefined(passed) ? parameter.initializer : passed;
      if (given === undefined) return { observed: "body" };
    }
    const observed = given === undefined ? undefined : observedOf({ kind: "options", expression: given });
    return observed === undefined ? {} : { observed };
  }

  startCallResult(site: { line: number; column?: number; callee: string }, path: AccessPath): void {
    const named = this.calls().filter((call) => calleeName(call) === site.callee);
    const here = named.filter((call) => lineOf(this.unit.tree, call) === site.line);
    const candidates = here.length > 0 ? here : named.filter((call) => this.startLine(call) <= site.line && site.line <= this.endLine(call));
    const narrowed = site.column === undefined ? candidates : candidates.filter((call) => this.columns(call).includes(site.column!));
    const call = narrowed.length === 1 ? narrowed[0] : candidates.length === 1 ? candidates[0] : undefined;
    if (call === undefined) return this.lostAt(site.line, candidates.length === 0 ? "no call of the callee at the reported edge" : "several calls of the callee at the reported edge");
    this.read(call, { origin: path, hops: [], guards: [] });
  }

  startParameter(site: { symbol: string; line: number; index: number }, path: AccessPath): void {
    const fn = this.functionAt(site.symbol, site.line);
    if (fn === undefined) return this.lostAt(site.line, "no parameter at the reported position");
    this.startFunctionParameter(fn, site.index, path);
  }

  /** The parameter at `index` of a method a template calls. */
  startFunctionParameter(fn: NamedFunction, index: number, path: AccessPath): void {
    const parameter = fn.node.parameters[index];
    if (parameter === undefined) return this.lostAt(lineOf(this.unit.tree, fn.declaration), "no parameter at the reported position");
    if (fn.node.body === undefined) return this.lostAt(lineOf(this.unit.tree, fn.declaration), "a function without a body");
    this.bind(parameter.name, fn.node, { origin: path, hops: [], guards: [] });
  }

  /**
   * The reads of a member on one line of this file, as the code graph reported them. Only a read through a receiver that
   * denotes the instance the member was written on continues; the owner's own `this` reads are the member carrier's.
   */
  startMemberRead(site: { line: number; owner: string; member: string }, path: AccessPath): void {
    const reads = this.accessesOnLine(site.line, site.member);
    if (reads.length === 0) return this.lostAt(site.line, "no read of the member at the reported place");
    for (const access of reads) this.startMemberAccess(access, site.owner, site.member, path);
  }

  startMemberAccess(access: ts.PropertyAccessExpression, owner: string, member: string, path: AccessPath): void {
    if (!isModified(access) && this.denotesOwner(access, owner, member) === "read") this.read(access, { origin: path, hops: [], guards: [] });
  }

  /** `skip`: the read is the member carrier's own, or the member of a class that is provably not the owner; `lost`: the receiver cannot be told, and a frontier says so. */
  private denotesOwner(access: ts.PropertyAccessExpression, owner: string, member: string): "read" | "skip" | "lost" {
    const receiver = unwrapped(access.expression);
    const self = receiver.kind === ts.SyntaxKind.ThisKeyword;
    const ref = memberReceiver(this.program, this.unit, access);
    const chain = ref === undefined ? [] : lineage(this.program, ref);
    const at = chain.findIndex((held) => held.cls.name?.text === owner);
    if (ref !== undefined && at < 0 && !chain.some((held) => baseUnresolved(this.program, held))) return "skip";
    if (at < 0) {
      this.frontierAt(access, "unmodelled-flow", "member receiver", []);
      return "lost";
    }
    for (const below of chain.slice(0, at)) {
      const redeclared = memberDeclaration(below.cls, member, false);
      if (redeclared === undefined) continue;
      this.frontiers.push({ file: below.unit.file, pos: redeclared.getStart(below.unit.tree), value: { at: { path: below.unit.file, line: lineOf(below.unit.tree, redeclared) }, cause: "unmodelled-flow", reason: "unresolved", detail: "member redeclared", hops: [] } });
      return "lost";
    }
    return self && at === 0 ? "skip" : "read";
  }

  private accessesOnLine(line: number, member: string): ts.PropertyAccessExpression[] {
    const tree = this.unit.tree;
    const starts = tree.getLineStarts();
    if (line < 1 || line > starts.length) return [];
    const from = starts[line - 1]!;
    const to = starts[line] ?? tree.end;
    const found: ts.PropertyAccessExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (node.end <= from || node.pos >= to) return;
      if (ts.isPropertyAccessExpression(node) && node.name.text === member && (lineOf(tree, node.name) === line || lineOf(tree, node) === line)) found.push(node);
      node.forEachChild(visit);
    };
    visit(tree);
    return found;
  }

  startMember(site: { owner: string; member: string; line?: number }, path: AccessPath): void {
    const cls = this.classNamed(site.owner);
    if (cls === undefined) return this.lostAt(site.line ?? 1, "member owner not found");
    const start: Trail = { origin: path, hops: [], guards: [] };
    const setter = cls.members.find((member): member is ts.SetAccessorDeclaration => ts.isSetAccessorDeclaration(member) && member.name.getText(this.unit.tree) === site.member);
    const parameter = setter?.parameters[0];
    if (setter !== undefined && parameter !== undefined) this.bind(parameter.name, setter, start);
    else if (memberDeclaration(cls, site.member) === undefined) return this.lostAt(site.line ?? 1, "member not found in its owner");
    this.track({ kind: "member", name: site.member, scope: cls }, start);
  }

  startExpression(node: ts.Expression, path: AccessPath, hops: readonly Hop[]): void {
    this.read(node, { origin: path, hops, guards: [] });
  }

  at(node: ts.Node): Evidence {
    return { path: this.unit.file, line: lineOf(this.unit.tree, node) };
  }

  frontierAt(node: ts.Node, cause: FrontierCause, detail: string | undefined, hops: readonly Hop[], reason: UnknownReason = "unresolved", guarded?: FlowUse): void {
    this.frontiers.push({ file: this.unit.file, pos: node.getStart(this.unit.tree), value: { at: this.at(node), cause, reason, ...(detail === undefined ? {} : { detail }), hops, ...(guarded === undefined ? {} : { guarded }) } });
  }

  private holderOfCall(call: ts.CallExpression): HolderRow | undefined {
    const name = importedNameOf(call.expression, this.unit.imports, this.unit.declared);
    const binding = name?.binding;
    if (name === undefined || binding === undefined) return undefined;
    const imported = binding.imported === "*" && name.members.length === 1 ? name.members[0] : name.members.length === 0 ? binding.imported : undefined;
    return HOLDER_ROWS.find((row) => row.module !== undefined && isModule(binding.module, row.module) && row.name === imported);
  }

  private isHolderDependency(node: ts.Node): boolean {
    const fn = enclosingFunction(node);
    if (fn === undefined || !ts.isCallExpression(fn.parent)) return false;
    const call = fn.parent;
    const row = this.holderOfCall(call);
    if (row?.callback !== true || row.binds.kind !== "argument" || call.arguments[row.binds.index] !== fn) return false;
    if (fn.body === undefined) return false;
    if (!ts.isBlock(fn.body)) return true;
    for (let current = node.parent; current !== undefined && current !== fn; current = current.parent) if (ts.isReturnStatement(current)) return true;
    return false;
  }

  private isControlMember(reference: ts.Expression): boolean {
    if (!ts.isPropertyAccessExpression(reference)) return false;
    const owner = memberReceiver(this.program, this.unit, reference);
    if (owner === undefined) return false;
    let members = this.controlMembers.get(owner.cls);
    if (members === undefined) {
      const names = new Set<string>();
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const method = node.expression;
          const target = unwrapped(method.expression);
          const row = HOLDER_ROWS.find((row) => row.name === method.name.text && row.read.kind === "controls");
          if (row !== undefined && ts.isPropertyAccessExpression(target) && target.expression.kind === ts.SyntaxKind.ThisKeyword && thisClass(node) === owner.cls && resolveFunction(this.program, owner.unit, method)?.kind !== "function") names.add(target.name.text);
        }
        node.forEachChild(visit);
      };
      visit(owner.cls);
      members = names;
      this.controlMembers.set(owner.cls, members);
    }
    return members.has(reference.name.text);
  }

  private lostAt(line: number, detail: string): void {
    this.frontiers.push({ file: this.unit.file, pos: 0, value: { at: { path: this.unit.file, line }, cause: "unmodelled-flow", reason: "unresolved", detail, hops: [] } });
  }

  private frontier(node: ts.Node, cause: FrontierCause, detail: string | undefined, t: Trail, reason: UnknownReason = "unresolved", guarded?: FlowUse): void {
    const key = `${node.pos}\0${cause}\0${detail}\0${reason}\0${JSON.stringify(t.origin)}\0${JSON.stringify(t.hops)}`;
    if (this.reportedFrontiers.has(key)) return;
    this.reportedFrontiers.add(key);
    this.frontierAt(node, cause, detail, t.hops, reason, guarded);
  }

  private use(node: ts.Node, t: Trail, path: AccessPath, operation: UseOperation, guards: readonly Guard[]): void {
    this.uses.push({ file: this.unit.file, pos: node.getStart(this.unit.tree), value: this.useAt(node, t, path, operation, guards) });
  }

  private useAt(node: ts.Node, t: Trail, path: AccessPath, operation: UseOperation, guards: readonly Guard[]): FlowUse {
    const reachingGuards = guards.flatMap((guard): Guard[] => {
      if (startsWith(guard.covers, t.origin)) return [guard];
      const relation = relatePaths(guard.covers, t.origin);
      return guard.kind !== "non-null-assertion" && (relation === "exact" || relation === "beyond") ? [{ kind: "case", covers: t.origin, evidence: guard.evidence }] : [];
    });
    return { site: this.at(node), path, changed: t.origin, operation, guards: reachingGuards, hops: t.hops };
  }

  private hopped(t: Trail, step: FlowStep, node: ts.Node, rewrite?: readonly PathMapping[]): Trail {
    const mapping = rewrite ?? (t.projected !== undefined && t.projected.length > 0 ? [{ from: t.projected, to: [] }] : undefined);
    const hop: Hop = { step, evidence: this.at(node), ...(mapping === undefined ? {} : { rewrite: mapping }) };
    return { origin: t.origin, guards: t.guards, hops: [...t.hops, hop], ...(t.binding === undefined ? {} : { binding: t.binding }), ...(t.controls === undefined ? {} : { controls: t.controls }) };
  }

  private rewrapped(t: Trail, prefix: AccessPath): Trail {
    return { origin: [...prefix, ...t.origin], hops: t.hops, guards: translate(t.guards, [{ from: [], to: prefix }]) };
  }

  private untested(kind: UntestedGuard["kind"], covers: AccessPath, node: ts.Node): UntestedGuard {
    return { kind, covers, evidence: this.at(node) };
  }

  private tested(kind: TestedGuard["kind"], covers: AccessPath, test: Predicate, holds: boolean, node: ts.Node): TestedGuard {
    return { kind, covers, test, holds, evidence: this.at(node) };
  }

  private fallback(test: Predicate, right: ts.Expression, node: ts.Node): FallbackGuard {
    return { kind: "fallback", covers: [], test, holds: true, replacement: replacementOf(right), evidence: this.at(node) };
  }

  /** Reads the value `reference` holds, from the chain of reads that start there to what the code does with the result. */
  private read(reference: ts.Expression, t: Trail): void {
    if (t.controls === undefined && this.isControlMember(reference)) t = { ...t, controls: true };
    if (t.controls) {
      const access = reference.parent;
      if (ts.isPropertyAccessExpression(access) && access.expression === reference) {
        const call = access.parent;
        const row = HOLDER_ROWS.find((row) => row.name === access.name.text);
        if (row?.read.kind === "controls" && row.binds.kind === "argument") return;
        if (access.name.text === "value") return this.read(access, { ...t, controls: false });
        if (access.name.text === "controls" && t.origin.length > 0) {
          const origin = [t.origin[0]!, "value", ...t.origin.slice(1)];
          return this.read(access, this.hopped({ ...t, controls: false, origin }, "assign", access, [{ from: t.origin, to: origin }]));
        }
        if (access.name.text === "getRawValue" && ts.isCallExpression(call) && call.expression === access && call.arguments.length === 0) return this.read(call, { ...t, controls: false });
      }
    }
    const key = `${reference.pos}:${reference.end}:${t.origin.join("\0")}:${guardState(t.guards)}`;
    if (this.visited.has(key)) return;
    this.visited.add(key);
    let top = reference;
    let q: AccessPath = [];
    const chain: Guard[] = [];
    const steps: AccessStep[] = [];
    let beyondAt: ts.Node | undefined;
    const advance = (segment: string, node: ts.Node, optional: boolean, parent: ts.PropertyAccessExpression | ts.ElementAccessExpression): void => {
      if (optional) chain.push(this.tested("optional-chain", q, PRESENT, true, node));
      if (reachesChange(q, t)) steps.push(accessStep(parent));
      q = [...q, segment];
      if (beyondAt === undefined && relatePaths(q, t.origin) === "beyond") beyondAt = node;
      top = parent;
    };
    for (;;) {
      const parent = top.parent;
      if (isTransparent(parent)) {
        top = parent as ts.Expression;
      } else if (ts.isNonNullExpression(parent)) {
        chain.push(this.untested("non-null-assertion", q, parent));
        top = parent;
      } else if (ts.isPropertyAccessExpression(parent) && parent.expression === top) {
        const call = parent.parent;
        const optional = parent.questionDotToken !== undefined;
        if (ts.isCallExpression(call) && call.expression === parent && this.readsAccessor(parent, call, q, t)) {
          advance(parent.name.text, parent.name, optional, parent);
          top = call;
        } else if (ts.isCallExpression(call) && call.expression === parent && this.isMethod(parent, call, q, t)) {
          if (optional) chain.push(this.tested("optional-chain", q, PRESENT, true, parent.name));
          return this.methodCall(top, q, parent, call, t, chain, steps);
        } else {
          advance(parent.name.text, parent.name, optional, parent);
        }
      } else if (ts.isElementAccessExpression(parent) && parent.expression === top) {
        const segment = this.keySegment(parent, q, t);
        if (segment === undefined) return;
        advance(segment, parent.argumentExpression, parent.questionDotToken !== undefined, parent);
      } else if (ts.isCallExpression(parent) && parent.expression === top) {
        const relation = relatePaths(q, t.origin);
        const bare = parent.arguments.length === 0;
        if (q.length === 0 && bare) {
          top = parent;
        } else if (relation === "beyond" && bare) {
          steps.push(callStep(parent));
          top = parent;
        } else if (relation === "beyond" || relation === "exact") {
          if (parent.questionDotToken !== undefined) chain.push(this.tested("optional-chain", q, PRESENT, true, parent));
          return this.dereference(parent, t, q, chain, { steps: [...steps, callStep(parent)], end: { kind: "none" } });
        } else {
          if (relation === "contains") this.frontier(parent, "unmodelled-flow", "call", t);
          return;
        }
      } else {
        break;
      }
    }
    if (q.length > 0 && isModified(top)) {
      if (memberWriteMatters(q, t.origin)) this.frontier(top, "unmodelled-flow", WRITE_TO_MEMBER, t);
      return;
    }
    const relation = relatePaths(q, t.origin);
    if (relation === "disjoint") return;
    if (relation === "beyond") {
      const site = beyondAt ?? top;
      this.dereference(site, t, q, chain, { steps, end: this.operatorEnd(top) ?? { kind: "none" } });
      return;
    }
    if (discardsValue(top) && !(relation === "exact" && isNumericUnary(top.parent))) {
      if (relation === "exact" && this.isHolderDependency(top)) this.dereference(top, t, q, chain, { steps, end: { kind: "consume", as: "handed-on" } });
      return;
    }
    const attached = this.atTop(t, top, q, chain);
    if (attached !== undefined) this.sink(top, attached);
  }

  private dereference(node: ts.Node, t: Trail, q: AccessPath, chain: readonly Guard[], operation: UseOperation): void {
    const held = this.dominating(node, t);
    if (held !== undefined) this.use(node, t, q, operation, [...t.guards, ...chain, ...held]);
  }

  /** `value()` of a resource or `json()` of a fetch response, one a resource holds included: the change sits under the accessor the carrier was wrapped in. */
  private readsAccessor(access: ts.PropertyAccessExpression, call: ts.CallExpression, q: AccessPath, t: Trail): boolean {
    const name = access.name.text;
    const inResource = q.length === 1 && q[0] === "value" && name === "json";
    return call.arguments.length === 0 && ACCESSORS.has(name) && (q.length === 0 || inResource) && startsWith(t.origin, q) && t.origin[q.length] === name;
  }

  /** A call of a method of the value at `q`, as opposed to a call of a property on the way to the changed value. */
  private isMethod(access: ts.PropertyAccessExpression, call: ts.CallExpression, q: AccessPath, t: Trail): boolean {
    if (relatePaths(q, t.origin) !== "contains") return call.arguments.length > 0;
    return relatePaths([...q, access.name.text], t.origin) === "disjoint";
  }

  private atTop(t: Trail, top: ts.Node, q: AccessPath, chain: readonly Guard[]): Trail | undefined {
    const held = this.dominating(top, t);
    if (held === undefined) return undefined;
    const guards = translate([...t.guards, ...chain, ...held], [{ from: q, to: [] }]);
    return { origin: t.origin.slice(q.length), hops: t.hops, guards, projected: q, ...(t.controls === undefined ? {} : { controls: t.controls }) };
  }

  private keySegment(access: ts.ElementAccessExpression, q: AccessPath, t: Trail): string | undefined {
    const key = access.argumentExpression;
    if (ts.isStringLiteralLike(key)) return key.text;
    const expected = t.origin[q.length];
    if (ts.isNumericLiteral(key)) return isPosition(expected) ? elementAt(Number(key.text)) : ELEMENT;
    if (expected !== undefined && (!isElement(expected) || isPosition(expected)) && relatePaths(q, t.origin) === "contains") {
      this.frontier(access, "dynamic-access", undefined, t);
      return undefined;
    }
    return ELEMENT;
  }

  /** A method called with arguments on a value that holds, or is, the changed value. */
  private methodCall(receiver: ts.Expression, q: AccessPath, access: ts.PropertyAccessExpression, call: ts.CallExpression, t: Trail, chain: readonly Guard[], steps: readonly AccessStep[]): void {
    const relation = relatePaths(q, t.origin);
    if (relation === "disjoint") return;
    const called: UseOperation = { steps: [...steps, accessStep(access), callStep(call)], end: { kind: "none" } };
    if (relation === "beyond") return this.dereference(access.name, t, q, chain, called);
    const name = access.name.text;
    const holder = HOLDER_ROWS.find((row) => row.name === name);
    if (q.length === 0 && holder?.module === undefined && holder?.read.kind === "same" && holder.binds.kind === "argument") return;
    const attached = this.atTop(t, receiver, q, chain);
    if (attached === undefined) return;
    if (attached.origin[0] === "value" && RESOURCE_STATE_MEMBERS.has(name)) return;
    if (name === "pipe") return this.applyPipe(call, 0, this.hopped(attached, "pipe", call));
    if (name === "subscribe") return this.subscribeTo(call, attached);
    const [updating] = call.arguments;
    if (name === "update" && updating !== undefined && isFunctionNode(updating) && holdsSignal(this.program, this.unit, access.expression)) return this.bindLambda(updating, 0, this.hopped(attached, "argument", call));
    if (name === "then") {
      const [callback] = call.arguments;
      if (callback !== undefined && isFunctionNode(callback)) this.bindLambda(callback, 0, this.hopped(attached, "await", call));
      else this.frontier(call, "unmodelled-flow", "then handler", attached);
      return;
    }
    if (relation === "exact") this.use(access.name, attached, [], called, attached.guards);
    if (holder?.binds.kind === "receiver" && this.resolveFunction(access)?.kind !== "function") return this.read(call, this.hopped(attached, "assign", call));
    if (relation === "contains" && this.replacementsOf(call) !== undefined) return this.copied(call, call, [this.replacementsOf(call)!], attached);
    const row = METHODS.get(name);
    if (row !== undefined && relation === "contains" && this.applyRow(row, call, attached)) return;
    if (attached.origin.length > 0) this.frontier(access.name, "unmodelled-flow", `method:${name}`, attached);
  }

  /**
   * Follows a call of the callee table on the carried value `attached`. False where the row does not apply to what the
   * value holds: an array method on a value whose change is not under its elements.
   */
  private applyRow(row: MethodRow, call: ts.CallExpression, attached: Trail): boolean {
    if (!isElement(attached.origin[0])) return false;
    const element = this.hopped({ origin: attached.origin.slice(1), hops: attached.hops, guards: translate(attached.guards, [{ from: [ELEMENT], to: [] }]) }, "iterate", call, [{ from: [...(attached.projected ?? []), ELEMENT], to: [] }]);
    const callback = row.callback === undefined ? undefined : call.arguments[row.callback.argument];
    if (row.reads === true && element.origin.length === 0) this.use(call, element, [], { steps: [], end: { kind: "unmodelled", detail: `method:${calleeName(call)}` } }, element.guards);
    const kept = row.keeps === true ? this.keptBy(callback, element) : [];
    if (callback !== undefined && row.callback !== undefined && !this.isTruthTest(callback)) {
      if (isFunctionNode(callback)) this.callbackResults.set(callback, row.result);
      for (const { index, holds } of row.callback.parameters) {
        const held = this.hopped(holds === "element" ? element : attached, "argument", call);
        if (isFunctionNode(callback)) this.bindLambda(callback, index, held);
        else this.passToCallback(unwrapped(callback), index, call, held);
      }
    }
    if (row.result === "none") return true;
    if (this.lostPlace(call, attached)) return true;
    if (row.result === "same") this.read(call, this.hopped(guarded(attached, kept, [ELEMENT]), "pipe", call));
    else if (row.result === "element") this.read(call, guarded(element, kept));
    else if (callback === undefined || !isFunctionNode(callback)) this.frontier(call, "unmodelled-flow", "callback result", attached);
    return true;
  }

  /** Whether the value is one of a combination and the array that holds it no longer says which: the others are not the value, so none is taken for it. */
  private lostPlace(node: ts.Node, t: Trail): boolean {
    if (!isPosition(t.origin[0])) return false;
    this.frontier(node, "unmodelled-flow", "array place", t);
    return true;
  }

  /** What the code does with the expression that evaluates to the value: `t.origin` is where the change sits in it. */
  private sink(top: ts.Expression, t: Trail): void {
    const parent = top.parent;
    const exact = t.origin.length === 0;
    if (ts.isVariableDeclaration(parent) && parent.initializer === top) return this.bind(parent.name, declaredScope(parent), ts.isIdentifier(parent.name) ? this.hopped(t, "assign", parent) : t, parent);
    if (ts.isBinaryExpression(parent)) return this.sinkBinary(top, parent, t);
    if (ts.isConditionalExpression(parent)) return this.read(parent, t);
    if (ts.isAwaitExpression(parent)) return this.read(parent, this.hopped(t, "await", parent));
    if (ts.isReturnStatement(parent)) return this.returned(parent, enclosingFunction(parent), t);
    if (ts.isArrowFunction(parent) && parent.body === top) return this.returned(top, parent, t);
    if (ts.isCallExpression(parent)) return this.argument(top, parent, t);
    if (ts.isPropertyAssignment(parent) && parent.initializer === top) return this.property(parent, parent.name, t);
    if (ts.isShorthandPropertyAssignment(parent)) return this.property(parent, parent.name, t);
    if (ts.isArrayLiteralExpression(parent)) return this.read(parent, this.rewrapped(t, [this.placeIn(parent, top)]));
    if (ts.isSpreadElement(parent)) return this.spread(parent, t);
    if (ts.isSpreadAssignment(parent)) return this.copied(parent, parent.parent, parent.parent.properties.slice(parent.parent.properties.indexOf(parent) + 1), t);
    if (ts.isForOfStatement(parent) && parent.expression === top) return this.iterate(parent, t);
    if (ts.isPropertyDeclaration(parent) && parent.initializer === top && ts.isIdentifier(parent.name)) return this.assignedToMember(parent.name.text, parent.parent, parent, this.hopped(t, "assign", parent));
    const end = exact ? this.operatorEnd(top) : undefined;
    if (end !== undefined) return this.use(parent, t, [], { steps: [], end }, t.guards);
    if (ts.isTemplateSpan(parent)) return;
    if (exact) return this.use(parent, t, [], { steps: [], end: { kind: "unmodelled", detail: ts.SyntaxKind[parent.kind] } }, t.guards);
    this.frontier(parent, "unmodelled-flow", ts.SyntaxKind[parent.kind], t);
  }

  private sinkBinary(top: ts.Expression, parent: ts.BinaryExpression, t: Trail): void {
    const operator = parent.operatorToken.kind;
    const exact = t.origin.length === 0;
    if (operator === ts.SyntaxKind.EqualsToken) return this.assignTo(parent, t);
    if (operator === ts.SyntaxKind.QuestionQuestionToken || operator === ts.SyntaxKind.BarBarToken) {
      if (parent.right === top) return this.read(parent, t);
      const guards = exact ? [...t.guards, this.fallback(operator === ts.SyntaxKind.BarBarToken ? TRUTHY : PRESENT, parent.right, parent)] : t.guards;
      return this.read(parent, this.hopped({ ...t, guards }, "fallback", parent));
    }
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return this.read(parent, t);
    const end = exact ? this.operatorEnd(top) : undefined;
    if (end !== undefined) this.use(parent, t, [], { steps: [], end }, t.guards);
  }

  /**
   * What an operator does with the value `top` evaluates to, whether that value is the changed one or one read from it;
   * `undefined` where the value flows on, is only tested, or is compared with an absence.
   */
  private operatorEnd(top: ts.Expression): UseEnd | undefined {
    const parent = top.parent;
    if (isNumericUnary(parent)) return { kind: "coerce", operator: ts.tokenToString(parent.operator)! };
    if (discardsValue(top)) return undefined;
    if (ts.isTemplateSpan(parent)) return { kind: "coerce", operator: "${}" };
    if (ts.isSwitchStatement(parent)) return { kind: "compare", operator: "===" };
    if ((ts.isForOfStatement(parent) && parent.expression === top) || ts.isSpreadElement(parent)) return ITERATE;
    if (!ts.isBinaryExpression(parent)) return undefined;
    const operator = parent.operatorToken.kind;
    if (FLOWING_OPERATORS.has(operator)) return undefined;
    const equality = [ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(operator);
    const other = parent.left === top ? parent.right : parent.left;
    if (equality && isNullishLiteral(other)) return undefined;
    const text = parent.operatorToken.getText(this.unit.tree);
    if (parent.right === top && MEMBERSHIP_OPERATORS.has(operator)) return { kind: "unmodelled", detail: text };
    if (!COMPARISONS.has(operator)) return { kind: "coerce", operator: text };
    const literal = literalOf(other);
    return { kind: "compare", operator: text, ...(literal === undefined ? {} : { literal }) };
  }

  private assignTo(assignment: ts.BinaryExpression, t: Trail): void {
    const left = unwrapped(assignment.left);
    const held = this.hopped(t, "assign", assignment);
    if (ts.isPropertyAccessExpression(left) && left.expression.kind === ts.SyntaxKind.ThisKeyword) return this.assignedToMember(left.name.text, thisClass(assignment), assignment, held);
    const component = ts.isPropertyAccessExpression(left) ? this.componentAt(left.expression) : undefined;
    if (component !== undefined && ts.isPropertyAccessExpression(left)) return this.assignedToMember(left.name.text, component.cls, assignment, held, component.unit);
    const binding = ts.isIdentifier(left) ? assignedBinding(left) : undefined;
    if (binding !== undefined) return this.track(binding, held, assignment);
    this.frontier(assignment, "unmodelled-flow", "assignment target", t);
  }

  /** The component whose instance an expression denotes: the member a library call hands the instance back as, read from the call or from a constant that holds its result. */
  private componentAt(expression: ts.Expression): ClassRef | undefined {
    const access = unwrapped(expression);
    if (!ts.isPropertyAccessExpression(access)) return undefined;
    const receiver = unwrapped(access.expression);
    const result = ts.isIdentifier(receiver) ? constantValue(receiver) : receiver;
    const created = result !== undefined && ts.isCallExpression(result) ? createdComponent(this.program, this.unit, result) : undefined;
    return created?.row.instance === access.name.text ? created.component : undefined;
  }

  private assignedToMember(member: string, cls: ts.ClassLikeDeclaration | undefined, at: ts.Node, t: Trail, unit = this.unit): void {
    const owner = cls?.name?.text;
    if (cls === undefined || owner === undefined) return this.frontier(at, "unmodelled-flow", "member of an anonymous class", t);
    if (t.origin.some(isPosition)) return this.frontier(at, "unmodelled-flow", "array place", t);
    this.leave(at, memberSite(this.repo, unit, cls, owner, member), t);
  }

  private leave(at: ts.Node, site: CarrierSite, t: Trail): void {
    if (t.guards.some((guard) => protects(guard, t.origin))) return this.frontier(at, "unmodelled-flow", "guard does not cross a boundary", t, "unresolved", this.useAt(at, t, t.origin, { steps: [], end: { kind: "consume", as: "handed-on" } }, t.guards));
    this.next.push({ file: this.unit.file, pos: at.getStart(this.unit.tree), value: { carrier: { site, path: t.origin }, hops: t.hops } });
  }

  private property(assignment: ts.PropertyAssignment | ts.ShorthandPropertyAssignment, name: ts.PropertyName, t: Trail): void {
    if (!ts.isIdentifier(name) && !ts.isStringLiteralLike(name)) return this.frontier(assignment, "dynamic-access", undefined, t);
    const object = assignment.parent;
    if (ts.isObjectLiteralExpression(object)) this.read(object, this.rewrapped(t, [name.text]));
  }

  private spread(spread: ts.SpreadElement, t: Trail): void {
    const holder = spread.parent;
    if (t.origin.length === 0) return this.use(spread, t, [], { steps: [], end: ITERATE }, t.guards);
    if (this.lostPlace(spread, t)) return;
    if (ts.isArrayLiteralExpression(holder) && isElement(t.origin[0])) return this.read(holder, t);
    const index = ts.isCallExpression(holder) ? holder.arguments.indexOf(spread) : -1;
    const target = ts.isCallExpression(holder) && index >= 0 && isElement(t.origin[0]) && !followsSpread(holder, index) ? this.resolveFunction(unwrapped(holder.expression)) : undefined;
    if (target?.kind === "function" && receiptOf(target.named.node, index).rest !== undefined) return this.enter(target, receiptOf(target.named.node, index).rest!, holder, this.hopped(t, "argument", holder));
    this.frontier(spread, "unmodelled-flow", "spread", t);
  }

  /**
   * The properties of the carried object are copied into the object `result` evaluates to, then `later` members and
   * sources replace them in order. Spreading the changed value itself copies nothing of an absent one, which the copy's
   * reads cannot express.
   */
  private copied(at: ts.Node, result: ts.Expression, later: readonly (ts.ObjectLiteralElementLike | ts.Expression)[], t: Trail): void {
    if (t.origin.length === 0) return this.use(at, t, [], { steps: [], end: { kind: "unmodelled", detail: ts.isSpreadAssignment(at) ? "spread" : "Object.assign" } }, t.guards);
    if (isElement(t.origin[0])) return this.frontier(at, "unmodelled-flow", "object copy of an array", t);
    const outcome = survivesLater(later, t.origin[0]!);
    if (outcome === "replaced") return;
    if (outcome !== "kept") return this.frontierAt(outcome.node, "unmodelled-flow", outcome.detail, t.hops);
    this.read(result, this.hopped(t, "map", at));
  }

  /** The value is a source of `Object.assign` at `index`: its properties land on a fresh object literal, which is also the call's result. */
  private assignedFrom(call: ts.CallExpression, index: number, t: Trail): void {
    const target = call.arguments[0];
    if (target === undefined || !ts.isObjectLiteralExpression(unwrapped(target))) return this.frontier(call, "unmodelled-flow", "Object.assign target", t);
    this.copied(call, call, call.arguments.slice(index + 1), t);
  }

  private iterate(loop: ts.ForOfStatement, t: Trail): void {
    if (t.origin.length === 0) return this.use(loop.expression, t, [], { steps: [], end: ITERATE }, t.guards);
    const initializer = loop.initializer;
    if (!isElement(t.origin[0]) || !ts.isVariableDeclarationList(initializer) || initializer.declarations.length !== 1) return this.frontier(loop, "unmodelled-flow", "iteration", t);
    const element: Trail = { origin: t.origin.slice(1), hops: t.hops, guards: translate(t.guards, [{ from: [ELEMENT], to: [] }]) };
    this.bind(initializer.declarations[0]!.name, loop, this.hopped(element, "iterate", loop, [{ from: [ELEMENT], to: [] }]));
  }

  private returned(at: ts.Node, fn: FunctionNode | undefined, t: Trail): void {
    if (fn === undefined) return this.frontier(at, "unmodelled-flow", "return outside a function", t);
    if (this.lambdaResult(fn, at, t)) return;
    const named = namedFunction(fn);
    if (named === undefined) return this.frontier(at, "unmodelled-flow", "anonymous function result", t);
    this.leave(at, { kind: "return", repo: this.repo, file: this.unit.file, symbol: named.name, line: lineOf(this.unit.tree, named.declaration) }, this.hopped(t, "return", at));
  }

  /** Whether `fn` is a callback whose result the flow follows or knowingly drops. */
  private lambdaResult(fn: FunctionNode, at: ts.Node, t: Trail): boolean {
    const row = this.callbackResults.get(fn) ?? this.arrayCallback(fn);
    if (row !== undefined) {
      const flattened = row === "flattened-returns" && isElement(t.origin[0]);
      if ((row !== "returns" && row !== "flattened-returns") || (flattened && this.lostPlace(at, t))) return true;
      this.read(fn.parent as ts.CallExpression, this.hopped(flattened ? t : this.rewrapped(t, [ELEMENT]), "map", at));
      return true;
    }
    const holder = fn.parent;
    if (ts.isCallExpression(holder) && holder.arguments.some((argument) => argument === fn)) {
      const row = this.holderOfCall(holder);
      if (row?.callback === true && row.binds.kind === "argument" && holder.arguments[row.binds.index] === fn) {
        this.read(holder, t);
        return true;
      }
      const callee = holder.expression;
      if (ts.isIdentifier(callee)) {
        const imported = this.unit.imports.get(callee.text);
        if (imported === undefined) return false;
        if (isModule(imported.module, "rxjs") && PROJECTING_OPERATORS.has(imported.imported)) {
          const unread = this.unreadProjection(imported.imported, holder, fn, at, t);
          if (unread !== undefined) {
            this.frontier(fn, "unmodelled-flow", `${unread} projection`, t);
            return true;
          }
          const pipe = holder.parent;
          if (!ts.isCallExpression(pipe) || !isPipe(pipe) || !pipe.arguments.some((argument) => argument === holder)) return false;
          this.applyPipe(pipe, pipe.arguments.indexOf(holder) + 1, t);
          return true;
        }
        return (isModule(imported.module, "rxjs") && KEEPING_OPERATORS.has(imported.imported)) || (isModule(imported.module, "@angular/core") && imported.imported === "effect");
      }
      if (ts.isPropertyAccessExpression(callee)) {
        if (callee.name.text === "then") {
          this.read(holder, this.hopped(t, "await", holder));
          return true;
        }
        if (callee.name.text === "update" && holder.arguments[0] === fn && holdsSignal(this.program, this.unit, callee.expression)) {
          this.holdIn(callee.expression, holder, this.hopped(t, "assign", holder));
          return true;
        }
        return callee.name.text === "subscribe" || callee.name.text === "forEach";
      }
      return false;
    }
    const member = ts.isPropertyAssignment(holder) ? holder : ts.isMethodDeclaration(fn) ? fn : undefined;
    const object = member?.parent;
    if (member === undefined || object === undefined || !ts.isObjectLiteralExpression(object) || !ts.isCallExpression(object.parent) || !ts.isIdentifier(member.name)) return false;
    const call = object.parent;
    if (ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "subscribe") return member.name.text === "next";
    const holderRow = this.holderOfCall(call);
    if (holderRow?.read.kind !== "member" || (member.name.text !== "loader" && member.name.text !== "stream")) return false;
    const prefix = [holderRow.read.name];
    this.read(call, this.hopped(this.rewrapped(t, prefix), "resource", at, [{ from: [], to: prefix }]));
    return true;
  }

  /** What keeps the value `fn` returns from being what the operator emits; undefined when the operator emits it. */
  private unreadProjection(name: string, operator: ts.CallExpression, fn: FunctionNode, at: ts.Node, t: Trail): string | undefined {
    const kind = isAsyncOrGenerator(fn);
    if (projectionOf(operator) !== fn) return name;
    if (!FLATTENING_OPERATORS.has(name) || isGenerator(fn)) return kind;
    if (kind === "async" || (t.origin.length > 0 && !isElement(t.origin[0]))) return undefined;
    const returned = ts.isReturnStatement(at) ? at.expression : (at as ts.Expression);
    return returned !== undefined && isStream(this.program, this.unit, this.requests, returned) ? undefined : name;
  }

  /** What an array method does with what `fn` returns when it is the callback the method's row names, for a value that comes back into it from a call. */
  private arrayCallback(fn: FunctionNode): MethodResult | undefined {
    const call = fn.parent;
    if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return undefined;
    const row = METHODS.get(call.expression.name.text);
    return row?.callback !== undefined && call.arguments[row.callback.argument] === fn && this.resolveFunction(call.expression)?.kind !== "function" ? row.result : undefined;
  }

  /** The object of replacements the `clone` of an Angular request or response takes: the copy holds them instead of the properties of their names. */
  private replacementsOf(call: ts.CallExpression): ts.ObjectLiteralExpression | undefined {
    const callee = unwrapped(call.expression);
    const [first, ...others] = call.arguments;
    const replacements = first === undefined || others.length > 0 ? undefined : unwrapped(first);
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "clone" || replacements === undefined || !ts.isObjectLiteralExpression(replacements)) return undefined;
    return this.isHttpMessage(unwrapped(callee.expression)) ? replacements : undefined;
  }

  /** Whether an expression is a request or a response of Angular's client: built or declared as one, or the name of a followed response. */
  private isHttpMessage(value: ts.Expression): boolean {
    if (ts.isNewExpression(value)) return this.namesHttpMessage(value.expression);
    if (!ts.isIdentifier(value)) return false;
    const binds = assignedBinding(value);
    if (binds?.kind === "name" && binds.binds !== undefined && this.responses.has(binds.binds)) return true;
    const held = constantValue(value);
    if (held !== undefined) return ts.isNewExpression(held) && this.namesHttpMessage(held.expression);
    const type = declaredType(value);
    return type !== undefined && ts.isTypeReferenceNode(type) && this.namesHttpMessage(type.typeName);
  }

  private namesHttpMessage(name: ts.Node): boolean {
    const imported = ts.isIdentifier(name) ? this.unit.imports.get(name.text) : undefined;
    return imported !== undefined && isModule(imported.module, "@angular/common") && HTTP_MESSAGES.has(imported.imported);
  }

  /** The element of a list `element` is: the one at its place when the list is what a call combines and no spread moves it, any one otherwise. */
  private placeIn(list: ts.ArrayLiteralExpression, element: ts.Expression): string {
    const call = list.parent;
    const at = list.elements.indexOf(element);
    const placed = ts.isCallExpression(call) && call.arguments[0] === list && this.importedRow(call)?.combines === true && !list.elements.slice(0, at).some(ts.isSpreadElement);
    return placed ? elementAt(at) : ELEMENT;
  }

  private importedRow(call: ts.CallExpression): FunctionRow | undefined {
    const callee = unwrapped(call.expression);
    const imported = ts.isIdentifier(callee) ? this.unit.imports.get(callee.text) : undefined;
    const row = imported === undefined ? undefined : FUNCTIONS.find((candidate) => candidate.name === imported.imported && isModule(imported.module, candidate.module));
    return row?.combines === true && call.arguments.length !== 1 ? undefined : row;
  }

  private applyPipe(pipe: ts.CallExpression, from: number, t: Trail): void {
    for (const operator of pipe.arguments.slice(from)) {
      const name = this.operatorName(operator);
      if (name === undefined) return this.frontier(operator, "unmodelled-flow", "pipe operator", t);
      if (PROJECTING_OPERATORS.has(name) && ts.isCallExpression(operator)) {
        const projection = projectionOf(operator);
        if (projection !== undefined && isFunctionNode(projection)) this.bindLambda(projection, 0, this.hopped(t, "map", operator));
        else this.frontier(operator, "unmodelled-flow", `${name} projection`, t);
        return;
      }
      if (!KEEPING_OPERATORS.has(name)) return this.frontier(operator, "unmodelled-flow", `operator ${name}`, t);
      if (CALLBACK_OPERATORS.has(name) && ts.isCallExpression(operator)) {
        const [callback] = operator.arguments;
        if (callback === undefined || isNullishLiteral(callback)) continue;
        if (isFunctionNode(callback)) this.bindLambda(callback, 0, t);
        else if (!this.isTruthTest(callback)) this.passTo(unwrapped(callback), 0, operator, this.hopped(t, "argument", operator));
        if (SELECTING_OPERATORS.has(name)) t = guarded(t, this.keptBy(callback, t));
      }
    }
    this.read(pipe, t);
  }

  /**
   * The guards on a value a predicate kept: those that hold where it returns the value it keeps by, and what that value
   * tests; a test not read where no such return over a named parameter is written in place. An async function or a
   * generator returns an object whatever it computes, so it keeps everything.
   */
  private keptBy(callback: ts.Expression | undefined, t: Trail): Guard[] {
    if (callback === undefined) return [];
    const predicate = unwrapped(callback);
    if (this.isTruthTest(predicate)) return [this.tested("condition", [], TRUTHY, true, predicate)];
    if (isFunctionNode(predicate) && isAsyncOrGenerator(predicate) !== undefined) return [];
    const returned = isFunctionNode(predicate) ? keepingReturn(predicate) : undefined;
    const parameter = isFunctionNode(predicate) ? predicate.parameters[0]?.name : undefined;
    if (returned === undefined || parameter === undefined || !ts.isIdentifier(parameter)) return [this.untested("case", t.origin, predicate)];
    const binding = declaredBinding(parameter, predicate);
    return [...(this.dominating(returned, { ...t, binding }) ?? []), ...this.conditionGuards(returned, true, binding)];
  }

  /** The language's `Boolean` as a predicate: it tests the value and reads nothing of it. */
  private isTruthTest(predicate: ts.Expression): boolean {
    const test = unwrapped(predicate);
    return ts.isIdentifier(test) && test.text === "Boolean" && isUndeclaredName(test);
  }

  private operatorName(operator: ts.Expression): string | undefined {
    if (!ts.isCallExpression(operator) || !ts.isIdentifier(operator.expression)) return undefined;
    const imported = this.unit.imports.get(operator.expression.text);
    return imported !== undefined && isModule(imported.module, "rxjs") ? imported.imported : undefined;
  }

  private subscribeTo(call: ts.CallExpression, t: Trail): void {
    const [observer] = call.arguments;
    const held = this.hopped(t, "subscribe", call);
    if (observer === undefined) return;
    const handler = ts.isObjectLiteralExpression(observer) ? nextHandler(observer) : observer;
    if (handler === undefined) return;
    if (isFunctionNode(handler)) return this.bindLambda(handler, 0, held);
    if (ts.isObjectLiteralExpression(observer)) return this.frontier(observer, "unmodelled-flow", "observer", t);
    this.passTo(handler, 0, call, held);
  }

  private bindLambda(fn: FunctionNode, index: number, t: Trail): void {
    const { parameter, rest, hidden } = receiptOf(fn, index);
    if (hidden) this.frontier(fn, "unmodelled-flow", "parameter position", t);
    if (parameter !== undefined) this.bind(parameter.name, fn, t);
    if (rest !== undefined) this.bind(fn.parameters[rest]!.name, fn, this.rewrapped(t, [elementAt(index - rest)]));
  }

  /** The value reaches the parameter at `index` of a callback that is not written inline; a callback that neither declares that parameter nor gathers or reads it never receives it. */
  private passToCallback(callee: ts.Expression, index: number, call: ts.Node, t: Trail): void {
    const target = this.resolveFunction(callee);
    if (target?.kind === "function") {
      const { parameter, rest, hidden } = receiptOf(target.named.node, index);
      if (parameter === undefined && rest === undefined && !hidden) return;
    }
    this.passTo(callee, index, call, t);
  }

  /** The value is an argument of `call` at the top of the chain. */
  private argument(top: ts.Expression, call: ts.CallExpression, t: Trail): void {
    const index = call.arguments.findIndex((argument) => argument === top);
    if (index < 0) return this.frontier(call, "unmodelled-flow", "call position", t);
    if (index === 0 && mutatedTarget(call) === top) return this.frontier(call, "unmodelled-flow", WRITE_TO_MEMBER, t);
    if (index >= 1 && staticObjectMethod(call) === "assign") return this.assignedFrom(call, index, t);
    const callee = unwrapped(call.expression);
    const handsOn = index === 0 ? this.importedRow(call) : undefined;
    if (index === 0 && this.replacementsOf(call) === unwrapped(top)) return this.read(call, this.hopped(t, "map", call));
    if (handsOn !== undefined && (handsOn.combines !== true || t.origin[0] !== ELEMENT)) return this.read(call, handsOn.step === undefined ? t : this.hopped(t, handsOn.step, call));
    const factory = this.holderOfCall(call);
    const holder = factory?.binds.kind === "argument" && factory.binds.index === index ? factory
      : ts.isPropertyAccessExpression(callee)
        ? HOLDER_ROWS.find((row) => row.module === undefined && row.name === callee.name.text && row.binds.kind === "argument" && row.binds.index === index)
        : undefined;
    if (holder !== undefined && this.resolveFunction(callee)?.kind !== "function") {
      if (factory === holder) return this.read(call, this.hopped(t, "assign", call));
      if (ts.isPropertyAccessExpression(callee)) {
        const receiver = unwrapped(callee.expression);
        const held = this.hopped(t, "assign", call);
        const view = holder.read.kind === "controls" ? { ...held, controls: true } : held;
        if (holder.read.kind === "controls") {
          const argument = call.arguments[index]!;
          const property = ts.isObjectLiteralExpression(argument) && t.origin[0] !== undefined ? argument.properties.find((property) => property.name !== undefined && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) && property.name.text === t.origin[0]) : undefined;
          this.consumed(property ?? call, t, { kind: "consume", as: "handed-on" });
        }
        return this.holdIn(receiver, call, view);
      }
    }
    const created = index === 1 ? createdComponent(this.program, this.unit, call) : undefined;
    const [option, member, ...rest] = t.origin;
    if (created !== undefined && option === created.row.properties && member !== undefined) {
      const given = this.hopped(t, "assign", call);
      return this.assignedToMember(member, created.component.cls, call, { ...given, origin: rest, guards: translate(given.guards, [{ from: [option!, member], to: [] }]) }, created.component.unit);
    }
    const sent = this.sentAs(call, top);
    if (sent !== undefined) return this.consumed(call, t, { kind: "consume", as: "handed-on", detail: sent });
    this.passTo(callee, index, call, this.hopped(t, "argument", call));
  }

  /** The value becomes what the holder `receiver` names holds: a member of the class, or a variable. */
  private holdIn(receiver: ts.Expression, call: ts.CallExpression, t: Trail): void {
    const holder = unwrapped(receiver);
    if (ts.isPropertyAccessExpression(holder) && holder.expression.kind === ts.SyntaxKind.ThisKeyword) return this.assignedToMember(holder.name.text, thisClass(call), call, t);
    const binding = ts.isIdentifier(holder) ? assignedBinding(holder) : undefined;
    if (binding !== undefined) return this.track(binding, t, call);
    this.frontier(call, "unmodelled-flow", "holder binding", t);
  }

  /** What a request of the client sends `argument` as; undefined for any other call. */
  private sentAs(call: ts.CallExpression, argument: ts.Expression): string | undefined {
    const request = this.requests?.of(call);
    if (request === undefined || !("kind" in request)) return undefined;
    const body = this.requests?.bodyOf(call)?.expression;
    return body !== undefined && unwrapped(body) === unwrapped(argument) ? "request body" : "request options";
  }

  /** The code takes the whole value, with the changed property in it, where no code of the repository reads it further. */
  private consumed(node: ts.Node, t: Trail, end: UseEnd): void {
    this.use(node, t, t.origin, { steps: [], end }, t.guards);
  }

  /** The value reaches the parameter at `index` of the function `callee` names, or is lost where that cannot be told. */
  private passTo(callee: ts.Expression, index: number, call: ts.Node, t: Trail): void {
    const target = this.resolveFunction(callee);
    if (target?.kind === "function") {
      if (ts.isCallExpression(call) && followsSpread(call, index)) return this.frontier(call, "unmodelled-flow", "parameter position", t);
      const inherited = ts.isPropertyAccessExpression(callee) && unwrapped(callee.expression).kind === ts.SyntaxKind.SuperKeyword;
      for (const run of inherited ? [target] : implementationsOf(this.program, target.file, target.named)) {
        const { parameter, rest, hidden } = receiptOf(run.named.node, index);
        if (hidden || (parameter === undefined && rest === undefined)) this.frontier(call, "unmodelled-flow", "parameter position", t);
        if (rest !== undefined) this.enter(run, rest, call, this.rewrapped(t, [elementAt(index - rest)]));
        else if (parameter !== undefined) this.enter(run, index, call, t);
      }
      return;
    }
    if (this.isConsole(callee)) return this.consumed(call, t, { kind: "consume", as: "shown" });
    const detail = callee.getText(this.unit.tree).slice(0, 80);
    if (t.origin.length === 0) return this.use(call, t, [], { steps: [], end: { kind: "consume", as: "handed-on", detail } }, t.guards);
    this.frontier(call, "unmodelled-sink", ts.isPropertyAccessExpression(callee) ? `holder:${callee.name.text}` : detail, t);
  }

  /** The value is what the parameter at `index` of a function of the repository holds. */
  private enter({ file, named }: { file: string; named: NamedFunction }, index: number, call: ts.Node, t: Trail): void {
    const owner = this.program.index.units.get(file);
    if (owner === undefined) return this.frontier(call, "unmodelled-flow", "callee source", t);
    this.leave(call, { kind: "parameter", repo: this.repo, file, symbol: named.name, line: lineOf(owner.tree, named.declaration), index }, t);
  }

  /** A member of the platform's `console`, not of a name the code declares or imports. */
  private isConsole(callee: ts.Expression): boolean {
    const receiver = ts.isPropertyAccessExpression(callee) ? unwrapped(callee.expression) : undefined;
    return receiver !== undefined && ts.isIdentifier(receiver) && receiver.text === "console" && isUndeclaredName(receiver);
  }

  private bind(name: ts.BindingName, scope: ts.Node, t: Trail, from?: ts.Node): void {
    if (ts.isIdentifier(name)) return this.track(declaredBinding(name, scope), t, from);
    this.destructure(name, scope, t, []);
  }

  /** Follows the reads of `binding`; with `from`, only those the declaration or assignment at `from` can reach. */
  private track(binding: Binding, t: Trail, from?: ts.Node): void {
    const trail: Trail = { origin: t.origin, hops: t.hops, guards: t.guards, binding, ...(t.controls === undefined ? {} : { controls: t.controls }) };
    if (binding.kind === "name" && binding.binds !== undefined && isWholeResponse(t)) this.responses.add(binding.binds);
    const { reads, dynamic } = referencesOf(binding);
    const { reachable, uncertain } = from === undefined ? { reachable: reads, uncertain: undefined } : this.reachedFrom(binding, from, reads, t);
    const moving = reachable.find(movesElements);
    if (moving !== undefined && this.lostPlace(moving, t)) return;
    const altered = reachable.length === 0 ? undefined : this.firstAlteration(binding, from?.end ?? 0, t);
    const since = [uncertain, altered].filter((node) => node !== undefined).sort((a, b) => a.pos - b.pos)[0];
    for (const reference of reachable) this.read(reference, since !== undefined && reference.pos >= since.end ? { ...trail, guards: [...trail.guards, this.untested("reassigned", t.origin, since)] } : trail);
    for (const reference of dynamic) if (from === undefined || reference.pos >= from.end) this.once(reference, "dynamic scope", trail);
  }

  /** The first write to a member of the binding's value, or call that mutates it, after `from`, that can alter what the change sits in. */
  private firstAlteration(binding: Binding, from: number, t: Trail): ts.Node | undefined {
    const writes = writesWithin(searchRoot(binding), binding, from, Infinity).filter((write) => write.path.length > 0 && memberWriteMatters(write.path, t.origin));
    const mutations = mutationsWithin(searchRoot(binding), binding, from, (path) => memberWriteMatters(path, t.origin));
    return [...writes.map(({ node }) => node), ...mutations].sort((a, b) => a.pos - b.pos)[0];
  }

  /** The reads after `assignment` that the binding's value reaches; `uncertain` is the first write that may or may not have replaced it before them. */
  private reachedFrom(binding: Binding, assignment: ts.Node, references: readonly ts.Expression[], t: Trail): { reachable: ts.Expression[]; uncertain?: ts.Node } {
    const loop = enclosingLoop(assignment, binding.scope);
    if (loop !== undefined && references.some((reference) => reference.pos < assignment.pos && reference.pos >= loop.pos)) this.once(assignment, "assignment in a loop", t);
    const reachable = references.filter((reference) => reference.pos >= assignment.end);
    const rewrites = writesWithin(searchRoot(binding), binding, assignment.end, Infinity).filter((write) => write.path.length === 0);
    const definite = rewrites.findIndex((write) => write.dynamic === undefined);
    const dynamic = definite === -1 ? rewrites : rewrites.slice(0, definite);
    for (const write of dynamic) this.once(write.node, "dynamic scope", t);
    const rewrite = rewrites[definite];
    const maybe = dynamic[0]?.node;
    if (rewrite === undefined) return { reachable, ...(maybe === undefined ? {} : { uncertain: maybe }) };
    if (mayNotFollow(assignment, rewrite.node)) {
      this.once(rewrite.node, "conditional reassignment", t);
      return { reachable, uncertain: maybe !== undefined && maybe.pos < rewrite.node.pos ? maybe : rewrite.node };
    }
    return { reachable: reachable.filter((reference) => reference.pos < rewrite.node.end), ...(maybe === undefined ? {} : { uncertain: maybe }) };
  }

  private once(node: ts.Node, detail: string, t: Trail): void {
    const key = `${node.pos}\0${detail}`;
    if (this.reported.has(key)) return;
    this.reported.add(key);
    this.frontier(node, "unmodelled-flow", detail, t);
  }

  private destructure(pattern: ts.BindingPattern, scope: ts.Node, t: Trail, prefix: AccessPath, inherited = patternShape(pattern)): void {
    const shape = relatePaths(prefix, t.origin) === "exact" ? patternShape(pattern) : inherited;
    if (pattern.elements.length === 0 && ["exact", "beyond"].includes(relatePaths(prefix, t.origin))) this.use(pattern, t, prefix, { steps: [], end: { kind: "destructure", shape } }, t.guards);
    for (const element of pattern.elements) {
      if (ts.isOmittedExpression(element)) continue;
      const key = ts.isObjectBindingPattern(pattern) ? (element.propertyName ?? element.name) : undefined;
      const position = isPosition(t.origin[prefix.length]) ? elementAt(pattern.elements.indexOf(element as never)) : ELEMENT;
      const segment = key === undefined ? position : ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined;
      if (element.dotDotDotToken !== undefined) {
        if (relatePaths(prefix, t.origin) !== "beyond") this.frontier(element, "unmodelled-flow", "rest element", t);
        continue;
      }
      if (segment === undefined) {
        this.frontier(element, "dynamic-access", undefined, t);
        continue;
      }
      const path = [...prefix, segment];
      const relation = relatePaths(path, t.origin);
      if (relation === "disjoint") continue;
      if (relation === "beyond") {
        this.use(element, t, path, { steps: [], end: { kind: "destructure", shape } }, t.guards);
        if (!ts.isIdentifier(element.name)) this.destructure(element.name, scope, t, path, shape);
        continue;
      }
      const guards = translate(t.guards, [{ from: path, to: [] }]);
      if (element.initializer !== undefined) guards.push(this.fallback({ kind: "absence", operator: "!==", absence: "undefined" }, element.initializer, element));
      const child: Trail = { origin: t.origin.slice(path.length), hops: t.hops, guards, projected: path };
      this.bind(element.name, scope, this.hopped(child, "assign", element));
    }
  }

  /**
   * The guards that hold on the binding where `node` runs: those of the function around it. Undefined, and reported,
   * when the read is not the followed value's to decide: a write replaced the guarded value before it, or only a guard
   * outside a closure would protect it, which holds where the closure is written, not where it runs.
   */
  private dominating(node: ts.Node, t: Trail): Guard[] | undefined {
    const binding = t.binding;
    if (binding === undefined) return [];
    const found: { guard: Guard; from: number; captured: boolean }[] = [];
    let closure: ts.Node | undefined;
    const add = (guards: Guard[], from: number): void => void guards.forEach((guard) => found.push({ guard, from, captured: closure !== undefined }));
    for (let child: ts.Node = node, parent = node.parent; parent !== undefined && child !== binding.scope; child = parent, parent = parent.parent) {
      if (isFunctionNode(parent)) {
        closure ??= parent;
        continue;
      }
      if (ts.isIfStatement(parent)) {
        if (child === parent.thenStatement) add(this.conditionGuards(parent.expression, true, binding), parent.expression.end);
        else if (child === parent.elseStatement) add(this.conditionGuards(parent.expression, false, binding), parent.expression.end);
      } else if (ts.isConditionalExpression(parent)) {
        if (child === parent.whenTrue) add(this.conditionGuards(parent.condition, true, binding), parent.condition.end);
        else if (child === parent.whenFalse) add(this.conditionGuards(parent.condition, false, binding), parent.condition.end);
      } else if (ts.isBinaryExpression(parent) && parent.right === child) {
        if (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) add(this.conditionGuards(parent.left, true, binding), parent.left.end);
        else if (parent.operatorToken.kind === ts.SyntaxKind.BarBarToken) add(this.conditionGuards(parent.left, false, binding), parent.left.end);
      } else if (ts.isCaseBlock(parent)) {
        add(this.clauseGuards(parent, child as ts.CaseOrDefaultClause, binding), parent.parent.expression.end);
      } else if (ts.isBlock(parent) || ts.isCaseClause(parent) || ts.isDefaultClause(parent)) {
        const before = parent.statements.indexOf(child as ts.Statement);
        for (const statement of parent.statements.slice(0, Math.max(before, 0))) add(this.earlyExit(statement, binding), statement.end);
      }
    }
    const own = found.filter(({ captured }) => !captured);
    const kept = own.filter(({ guard, from }) => !this.overwritten(guard, closure ?? binding.scope, binding, from, node, t));
    if (own.some(({ guard }) => protects(guard, t.origin) && !kept.some((held) => held.guard === guard))) return undefined;
    if (!kept.some(({ guard }) => protects(guard, t.origin)) && found.some(({ guard, captured }) => captured && protects(guard, t.origin))) {
      this.once(node, "guard across closure", t);
      return undefined;
    }
    return kept.map(({ guard }) => guard);
  }

  private overwritten(guard: Guard, limit: ts.Node, binding: Binding, from: number, read: ts.Node, t: Trail): boolean {
    const write = writesWithin(limit, binding, from, read.getStart(this.unit.tree)).find((candidate) => startsWith(guard.covers, candidate.path));
    if (write === undefined) return false;
    this.once(write.node, "write after guard", t);
    return true;
  }

  /** What reaching `clause` says about the switched value. */
  private clauseGuards(block: ts.CaseBlock, clause: ts.CaseOrDefaultClause, binding: Binding): Guard[] {
    const covers = chainPath(block.parent.expression, binding);
    if (covers === undefined) return [];
    const reached = this.clauseTest(block, clause);
    if (reached === "none") return [];
    return reached === "opaque" ? [this.untested("case", covers, clause)] : [this.tested("condition", covers, reached.test, reached.holds, clause)];
  }

  /** What reaching each clause of the switch says about the value, computed for all of its clauses on the first ask. */
  private clauseTest({ clauses }: ts.CaseBlock, clause: ts.CaseOrDefaultClause): ClauseTest {
    if (!this.clauseTests.has(clause)) {
      let start = 0;
      clauses.forEach((candidate, at) => {
        this.clauseTests.set(candidate, reachedBy(clauses, clauses.slice(start, at + 1)));
        if (candidate.statements.length > 0 && exits(candidate.statements.at(-1)!)) start = at + 1;
      });
    }
    return this.clauseTests.get(clause)!;
  }

  private earlyExit(statement: ts.Statement, binding: Binding): Guard[] {
    if (ts.isIfStatement(statement) && statement.elseStatement === undefined && exits(statement.thenStatement)) {
      return this.conditionGuards(statement.expression, false, binding).map((guard) => (guard.kind === "condition" ? { ...guard, kind: "early-exit" as const } : guard));
    }
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return [];
    const target = this.resolveFunction(statement.expression.expression);
    const type = target?.kind === "function" ? target.named.node.type : undefined;
    if (type === undefined || !ts.isTypePredicateNode(type) || type.assertsModifier === undefined) return [];
    return this.predicateGuards(statement.expression, "assertion", binding);
  }

  private predicateGuards(call: ts.CallExpression, kind: "type-guard" | "assertion", binding: Binding): Guard[] {
    return call.arguments.flatMap((argument) => {
      const covers = chainPath(argument, binding);
      return covers === undefined ? [] : [this.untested(kind, covers, call)];
    });
  }

  /** The guards that hold on `binding` where `expression` evaluates to `holds`. */
  private conditionGuards(expression: ts.Expression, holds: boolean, binding: Binding): Guard[] {
    const bare = unwrapped(expression);
    if (ts.isPrefixUnaryExpression(bare) && bare.operator === ts.SyntaxKind.ExclamationToken) return this.conditionGuards(bare.operand, !holds, binding);
    if (ts.isBinaryExpression(bare)) {
      const operator = bare.operatorToken.kind;
      if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return holds ? [...this.conditionGuards(bare.left, true, binding), ...this.conditionGuards(bare.right, true, binding)] : [];
      if (operator === ts.SyntaxKind.BarBarToken) return holds ? [] : [...this.conditionGuards(bare.left, false, binding), ...this.conditionGuards(bare.right, false, binding)];
      if (operator === ts.SyntaxKind.InstanceOfKeyword) {
        const covers = chainPath(bare.left, binding);
        return holds && covers !== undefined ? [this.untested("instanceof", covers, bare)] : [];
      }
      return this.equalityGuards(bare, holds, binding);
    }
    if (ts.isCallExpression(bare) && bare.arguments.length > 0) {
      const covers = this.isArrayCheck(bare) ? chainPath(bare.arguments[0]!, binding) : undefined;
      if (covers !== undefined) return [this.tested("condition", covers, { kind: "array" }, holds, bare)];
      const target = holds ? this.resolveFunction(bare.expression) : undefined;
      const type = target?.kind === "function" ? target.named.node.type : undefined;
      return type !== undefined && ts.isTypePredicateNode(type) && type.assertsModifier === undefined ? this.predicateGuards(bare, "type-guard", binding) : [];
    }
    const covers = chainPath(bare, binding);
    return covers === undefined ? [] : [this.tested("condition", covers, TRUTHY, holds, bare)];
  }

  /** An equality of a covered path with `null`, `undefined`, a literal the code writes, or a `typeof` name, whichever side it sits on. */
  private equalityGuards(comparison: ts.BinaryExpression, holds: boolean, binding: Binding): Guard[] {
    const operator = EQUALITY.get(comparison.operatorToken.kind);
    if (operator === undefined) return [];
    for (const [tested, other] of [[comparison.left, comparison.right], [comparison.right, comparison.left]] as const) {
      const operand = unwrapped(tested);
      const value = unwrapped(other);
      if (ts.isTypeOfExpression(operand)) {
        const covers = chainPath(operand.expression, binding);
        const type = literalOf(value);
        if (covers !== undefined && typeof type === "string") return [this.tested("condition", covers, { kind: "typeof", operator, type }, holds, comparison)];
        continue;
      }
      const covers = chainPath(operand, binding);
      if (covers === undefined) continue;
      if (isNullishLiteral(value)) return [this.tested("condition", covers, { kind: "absence", operator, absence: value.kind === ts.SyntaxKind.NullKeyword ? "null" : "undefined" }, holds, comparison)];
      const literal = literalOf(value);
      if (literal !== undefined) return [this.tested("condition", covers, { kind: "literal", operator, literal }, holds, comparison)];
    }
    return [];
  }

  /** `Array.isArray(...)` where `Array` is the global, not a name the code declares or imports. */
  private isArrayCheck(call: ts.CallExpression): boolean {
    const callee = unwrapped(call.expression);
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "isArray" || call.arguments.length !== 1) return false;
    const receiver = unwrapped(callee.expression);
    return ts.isIdentifier(receiver) && receiver.text === "Array" && isUndeclaredName(receiver) && !this.unit.imports.has("Array");
  }

  private resolveFunction(callee: ts.Expression): Resolved | undefined {
    return resolveFunction(this.program, this.unit, callee);
  }

  private classNamed(name: string): ts.ClassLikeDeclaration | undefined {
    let found: ts.ClassLikeDeclaration | undefined;
    const visit = (node: ts.Node): void => {
      if (found === undefined && ts.isClassLike(node) && node.name?.text === name) found = node;
      if (found === undefined) node.forEachChild(visit);
    };
    visit(this.unit.tree);
    return found;
  }

  private functionAt(symbol: string, line: number): NamedFunction | undefined {
    let found: NamedFunction | undefined;
    const visit = (node: ts.Node): void => {
      if (found !== undefined) return;
      if (isFunctionNode(node)) {
        const named = namedFunction(node);
        if (named !== undefined && named.name === symbol && lineOf(this.unit.tree, named.declaration) === line) found = named;
      }
      node.forEachChild(visit);
    };
    visit(this.unit.tree);
    return found;
  }

  private calls(): ts.CallExpression[] {
    const found: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) found.push(node);
      node.forEachChild(visit);
    };
    visit(this.unit.tree);
    return found;
  }

  private startLine(node: ts.Node): number {
    return lineOf(this.unit.tree, node);
  }

  private endLine(node: ts.Node): number {
    return this.unit.tree.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  }

  private columns(call: ts.CallExpression): number[] {
    const start = this.unit.tree.getLineAndCharacterOfPosition(call.getStart(this.unit.tree)).character;
    const callee = ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression;
    const name = this.unit.tree.getLineAndCharacterOfPosition(callee.getStart(this.unit.tree)).character;
    return [start, start + 1, name, name + 1];
  }
}

const COMPARISONS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
]);

/** What reaching a switch clause says about the switched value: a test that must hold, nothing, or labels that are not literals. */
type ClauseTest = { test: Predicate; holds: boolean } | "none" | "opaque";

/**
 * The clauses that fall through into the last of `group` are those after the last one that exits: without `default` among
 * them the value equals one of their labels, with it the value equals none of the labels outside them. A label that is no
 * literal leaves the test opaque.
 */
function reachedBy(clauses: readonly ts.CaseOrDefaultClause[], group: readonly ts.CaseOrDefaultClause[]): ClauseTest {
  const withDefault = group.some(ts.isDefaultClause);
  const labelled = (withDefault ? clauses.filter((candidate) => !group.includes(candidate)) : group).filter(ts.isCaseClause).map((label) => unwrapped(label.expression));
  const literals: Literal[] = [];
  const absences: Absence[] = [];
  for (const label of labelled) {
    const literal = literalOf(label);
    if (literal !== undefined) literals.push(literal);
    else if (isNullishLiteral(label)) absences.push(label.kind === ts.SyntaxKind.NullKeyword ? "null" : "undefined");
    else return "opaque";
  }
  return literals.length + absences.length === 0 ? "none" : { test: { kind: "one-of", literals, absences }, holds: !withDefault };
}

/** `in` and `instanceof` throw on a right operand that is no object or no function; what they do with the value there is not modelled. */
const ITERATE: UseEnd = { kind: "iterate", tolerates: [] };

const FLOWING_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken]);

const MEMBERSHIP_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([ts.SyntaxKind.InKeyword, ts.SyntaxKind.InstanceOfKeyword]);

const WRITE_TO_MEMBER = "write to a member";

/** What Angular's client sends and answers with, whose `clone` copies it with replacements. */
const HTTP_MESSAGES: ReadonlySet<string> = new Set(["HttpRequest", "HttpResponse"]);

/** Whether the value is a whole response, as the client answers it when asked for it: nothing was read off it since. */
function isWholeResponse({ origin, hops, projected = [] }: Trail): boolean {
  const last = hops.findLast(({ rewrite }) => rewrite !== undefined);
  return projected.length === 0 && origin[0] === "body" && last?.step === "response-body" && last.rewrite?.[0]?.to[0] === "body";
}

/** Whether the options of an `httpResource` may state the function that reads the body before the resource holds what it returns. */
function mayParse(options: ts.Expression | undefined): boolean {
  if (options === undefined) return false;
  const written = objectOf(options);
  return written === undefined || memberOf(written, "parse") !== undefined;
}

/** The function an operator projects with, in a call that gives it nothing else. */
function projectionOf(operator: ts.CallExpression): ts.Expression | undefined {
  return operator.arguments.length === 1 ? operator.arguments[0] : undefined;
}

/** Whether a spread before the argument at `index` leaves its position untold. */
const followsSpread = (call: ts.CallExpression, index: number): boolean => call.arguments.slice(0, index).some(ts.isSpreadElement);

/** Whether a read of an array calls a method that moves its elements in place. */
function movesElements(read: ts.Expression): boolean {
  let top: ts.Node = read;
  while (isTransparent(top.parent) || ts.isNonNullExpression(top.parent)) top = top.parent;
  const access = top.parent;
  return ts.isPropertyAccessExpression(access) && access.expression === top && ts.isCallExpression(access.parent) && access.parent.expression === access && METHODS.get(access.name.text)?.moves === true;
}

/** Whether a class names a base the snapshot does not resolve, so what it inherits is unknown. */
const baseUnresolved = (program: Program, ref: ClassRef): boolean => ref.cls.heritageClauses?.some((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword) === true && baseOf(program, ref) === undefined;

/** What happens to a property copied before `later` members and sources: replaced by one of its name, kept, or lost at a member or source the reader cannot read. */
type Survival = "kept" | "replaced" | { node: ts.Node; detail: string };

function survivesLater(later: readonly (ts.ObjectLiteralElementLike | ts.Expression)[], key: string): Survival {
  for (const item of later) {
    const bare = ts.isSpreadAssignment(item) ? unwrapped(item.expression) : ts.isObjectLiteralExpression(item) ? item : undefined;
    if (bare !== undefined && ts.isObjectLiteralExpression(bare)) {
      const inner = survivesLater(bare.properties, key);
      if (inner !== "kept") return inner;
    } else if (ts.isSpreadAssignment(item)) {
      return { node: item, detail: "later spread" };
    } else if (ts.isPropertyAssignment(item) || ts.isShorthandPropertyAssignment(item) || ts.isMethodDeclaration(item) || ts.isAccessor(item)) {
      const label = ts.isComputedPropertyName(item.name) ? item.name.expression : item.name;
      const literal = ts.isStringLiteralLike(label) || ts.isNumericLiteral(label);
      if (!literal && (ts.isComputedPropertyName(item.name) || !ts.isIdentifier(label))) return { node: item, detail: "computed member" };
      if ((label as ts.Identifier | ts.StringLiteral | ts.NumericLiteral).text === key) return "replaced";
    } else {
      return { node: item, detail: "later source" };
    }
  }
  return "kept";
}

/** The members the language's arrays and objects hold themselves: a write to one of them can replace a built-in method. */
const BUILT_IN_MEMBERS: ReadonlySet<string> = new Set([...Object.getOwnPropertyNames(Array.prototype), ...Object.getOwnPropertyNames(Object.prototype)]);

/** Whether a write at `written` of the carried value can alter the changed path, or the container of one, or patch a built-in method. */
const memberWriteMatters = (written: AccessPath, changed: AccessPath): boolean => relatePaths(written, changed) !== "disjoint" || BUILT_IN_MEMBERS.has(written.at(-1)!);

/** Two trails reach a place apart when the guards that hold on them differ; the place where a guard was written does not tell them apart. */
const guardState = (guards: readonly Guard[]): string => JSON.stringify(guards.map(({ evidence: _, ...guard }) => guard));

const reachesChange = (q: AccessPath, t: Trail): boolean => ["exact", "beyond"].includes(relatePaths(q, t.origin));

const patternShape = (pattern: ts.BindingPattern): "object" | "array" => (ts.isObjectBindingPattern(pattern) ? "object" : "array");

/** Whether a segment is an element whose place is known. */
const isPosition = (segment: string | undefined): boolean => isElement(segment) && segment !== ELEMENT;

/** The value with guards that hold on the part of it at `prefix`. */
const guarded = (t: Trail, guards: readonly Guard[], prefix: AccessPath = []): Trail => ({ ...t, guards: [...t.guards, ...guards.map((guard) => ({ ...guard, covers: [...prefix, ...guard.covers] }))] });

const callStep = (call: ts.CallExpression): AccessStep => ({ kind: "call", optional: call.questionDotToken !== undefined });

function accessStep(access: ts.PropertyAccessExpression | ts.ElementAccessExpression): AccessStep {
  const optional = access.questionDotToken !== undefined;
  if (ts.isPropertyAccessExpression(access)) return { kind: "member", name: access.name.text, optional };
  const key = access.argumentExpression;
  if (ts.isStringLiteralLike(key)) return { kind: "keyed", key: key.text, optional };
  if (ts.isNumericLiteral(key)) return { kind: "keyed", key: Number(key.text), optional };
  return { kind: "keyed", optional };
}

function placeOf(call: ts.CallExpression): { path: string; line: number; column: number } {
  const tree = call.getSourceFile();
  return { path: tree.fileName, line: lineOf(tree, call), column: tree.getLineAndCharacterOfPosition(call.getStart(tree)).character + 1 };
}

/** The function a wrapper's call enters: the one around the call it forwards to that has the name the call writes. */
function enteredCall({ call, forwarded }: WrapperCall): EnteredCall | undefined {
  const name = calleeName(call);
  for (let fn = enclosingFunction(forwarded); fn !== undefined; fn = enclosingFunction(fn)) {
    const named = namedFunction(fn);
    if (named?.name === name) return { at: placeOf(call), callee: { file: fn.getSourceFile().fileName, symbol: named!.name, line: lineOf(fn.getSourceFile(), named!.declaration) } };
  }
  return undefined;
}

function isPipe(call: ts.CallExpression): boolean {
  return ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "pipe";
}

function nextHandler(observer: ts.ObjectLiteralExpression): ts.Expression | undefined {
  for (const property of observer.properties) {
    if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === "next") return property.initializer;
    if (ts.isMethodDeclaration(property) && ts.isIdentifier(property.name) && property.name.text === "next") return property as unknown as ts.Expression;
  }
  return undefined;
}

export function memberSite(repo: string, unit: Unit, cls: ts.ClassLikeDeclaration, owner: string, member: string): CarrierSite {
  const declaration = memberDeclaration(cls, member);
  return { kind: "member", repo, file: unit.file, owner, member, ...(declaration === undefined ? {} : { line: lineOf(unit.tree, declaration) }) };
}
