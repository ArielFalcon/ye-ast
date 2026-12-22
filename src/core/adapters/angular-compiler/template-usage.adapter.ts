import {
  type ArrowFunction,
  type AST,
  ASTWithSource,
  DomElementSchemaRegistry,
  Binary,
  Call,
  Conditional,
  ImplicitReceiver,
  KeyedRead,
  type LiteralMap,
  LiteralPrimitive,
  NonNullAssert,
  ParenthesizedExpression,
  PrefixNot,
  SafeCall,
  SafeKeyedRead,
  SafePropertyRead,
  TaggedTemplateLiteral,
  TypeofExpression,
  Unary,
  ParsedEventType,
  ParseErrorLevel,
  PropertyRead,
  R3TargetBinder,
  SelectorMatcher,
  ThisReceiver,
  type BindingPipe,
  type BoundTarget,
  type DirectiveMeta,
  type TmplAstBoundEvent,
  TmplAstElement,
  TmplAstForLoopBlock,
  TmplAstIfBlockBranch,
  TmplAstLetDeclaration,
  TmplAstReference,
  TmplAstTemplate,
  TmplAstVariable,
} from "@angular/compiler";
import type { HostBinding } from "../../domain/relations/angular-class.ts";
import { relation, type Relation, type RelationKind, type SymbolRef } from "../../domain/relations/relation.ts";
import { sortFindings } from "../../domain/entrypoints/finding-order.ts";
import type { Evidence, Finding, UnknownReason } from "../../domain/shared/fact.ts";
import type { ScopeMember, TemplateEffects, TemplateBindingUse, TemplateEventCall, TemplateHandlerCall, TemplateMemberCall, TemplateOrigin, TemplatePropertyUse, TemplateSupply, TemplateUnit, TemplateUsage, TemplateUsageReader, TemplateWrite } from "../../ports/template-usage.port.ts";
import { bindTemplate, parsedTemplate, TemplateVisitor } from "./template-binding.ts";
import { unreadNames, WORD } from "./template-names.ts";

/**
 * Templates parsed with ye-ast's own `@angular/compiler` (never the analysed repository's copy, which would run its
 * code). The compiler's selector matcher and target binder decide which directives match an element, `*ngIf`
 * desugaring and the control-flow blocks included; nothing is type-checked.
 */
export function createTemplateUsageReader(): TemplateUsageReader {
  return { read, effects, hostProperties };
}

function hostProperties(path: string, bindings: readonly HostBinding[]): TemplatePropertyUse[] {
  return bindings.flatMap(({ name, text, line, column }): TemplatePropertyUse[] => {
    const opened = `<i ${name}="`;
    const { properties = [], unreadable } = effects({ path, text: `${opened}${text.replaceAll('"', "'")}"></i>`, firstLine: 1 });
    /** Every word of an expression that does not parse may name a member. */
    if (unreadable === true) return [...text.matchAll(WORD)].map(({ 0: word, index }) => ({ line, column: column + index, name: word, own: false }));
    return properties.map((use) => ({ ...use, line: line + use.line - 1, column: use.line === 1 ? use.column - opened.length + column - 1 : use.column }));
  });
}

function read(units: readonly TemplateUnit[]): TemplateUsage {
  const read = units.map(usagesOf);
  return { relations: sortFindings(read.flatMap(({ findings }) => findings)), uses: units.map(({ component }, index) => ({ component, uses: read[index]!.uses, bindings: read[index]!.bindings })) };
}

const byPlace = (a: { line: number; column: number }, b: { line: number; column: number }): number => a.line - b.line || a.column - b.column;

const COMPARISONS: ReadonlySet<string> = new Set(["==", "===", "!=", "!=="]);
const DOM = new DomElementSchemaRegistry();
/** Whether no component can stand at the element: the DOM knows it and every attribute it writes. */
function isPlainElement({ name, attributes, inputs }: TmplAstElement): boolean {
  return DOM.hasElement(name, []) && [...attributes, ...inputs].every((attribute) => DOM.hasProperty(name, DOM.getMappedPropName(attribute.name), []));
}

type MemberRead = PropertyRead | SafePropertyRead | KeyedRead | SafeKeyedRead;
const isMemberRead = (ast: AST): ast is MemberRead => ast instanceof PropertyRead || ast instanceof SafePropertyRead || ast instanceof KeyedRead || ast instanceof SafeKeyedRead;
/** The name a read of a member writes, after a dot or as a string key, and where; none for a key only running it gives. */
function nameIn(read: MemberRead): { name: string; offset: number } | undefined {
  if (read instanceof PropertyRead || read instanceof SafePropertyRead) return { name: read.name, offset: read.nameSpan.start };
  return read.key instanceof LiteralPrimitive && typeof read.key.value === "string" ? { name: read.key.value, offset: read.key.sourceSpan.start } : undefined;
}
/** Inside an event binding Angular resolves this name to the event, never to a component member. */
const EVENT_VALUE = "$event";

function effects(template: Pick<TemplateUnit, "path" | "text" | "firstLine">): TemplateEffects {
  const parsed = parsedTemplate(template.text, template.path);
  if ((parsed.errors ?? []).some((error) => error.level === ParseErrorLevel.ERROR)) return { calls: [], handlers: [], eventCalls: [], writes: [], passed: [], unreadable: true };
  const bound = new R3TargetBinder(new SelectorMatcher<DirectiveMeta[]>()).bind({ template: parsed.nodes });
  const peel = (ast: AST): AST => (ast instanceof ParenthesizedExpression || ast instanceof NonNullAssert ? peel(ast.expression) : ast);
  /** A name the template holds itself; the binder places all but `$event` and the parameters of the arrow functions around the read. */
  const isLocal = (read: PropertyRead): boolean => bound.getExpressionTarget(read) !== null || (inEvent && read.name === EVENT_VALUE) || parameters.includes(read.name);
  const ownField = (ast: AST): PropertyRead | undefined => {
    const read = peel(ast);
    if (!(read instanceof PropertyRead)) return undefined;
    return read.receiver instanceof ThisReceiver || (read.receiver instanceof ImplicitReceiver && !isLocal(read)) ? read : undefined;
  };
  const originOf = (ast: AST, localOf: (read: PropertyRead) => TemplateOrigin = () => "template-local"): TemplateOrigin => {
    const written = (parts: readonly AST[], write: (...texts: string[]) => string): TemplateOrigin => {
      const origins = parts.map((part) => originOf(part, localOf));
      const texts = origins.flatMap((origin) => (typeof origin === "string" ? [] : [origin.written]));
      return texts.length === parts.length ? { written: write(...texts) } : origins.includes("template-local") ? "template-local" : "template-form";
    };
    if (ast instanceof PropertyRead) {
      if (ast.receiver instanceof ThisReceiver) return { written: `this.${ast.name}` };
      if (ast.receiver instanceof ImplicitReceiver) return isLocal(ast) ? localOf(ast) : { written: `this.${ast.name}` };
      return written([ast.receiver], (receiver) => `${ast.receiver instanceof LiteralPrimitive ? `(${receiver})` : receiver}.${ast.name}`);
    }
    if (ast instanceof SafePropertyRead) return written([ast.receiver], (receiver) => `${ast.receiver instanceof LiteralPrimitive ? `(${receiver})` : receiver}?.${ast.name}`);
    if (ast instanceof KeyedRead) return written([ast.receiver, ast.key], (receiver, key) => `${receiver}[${key}]`);
    if (ast instanceof SafeKeyedRead) return written([ast.receiver, ast.key], (receiver, key) => `${receiver}?.[${key}]`);
    if (ast instanceof Call) return written([ast.receiver, ...ast.args], (callee, ...args) => `${callee}(${args.join(", ")})`);
    if (ast instanceof SafeCall) return written([ast.receiver, ...ast.args], (callee, ...args) => `${callee}?.(${args.join(", ")})`);
    if (ast instanceof NonNullAssert) return written([ast.expression], (expression) => `${expression}!`);
    if (ast instanceof ParenthesizedExpression) return written([ast.expression], (expression) => `(${expression})`);
    if (ast instanceof PrefixNot) return written([ast.expression], (expression) => `(!${expression})`);
    if (ast instanceof Conditional) return written([ast.condition, ast.trueExp, ast.falseExp], (condition, yes, no) => `(${condition} ? ${yes} : ${no})`);
    if (ast instanceof LiteralPrimitive) return { written: ast.value === undefined ? "undefined" : JSON.stringify(ast.value) };
    if (ast instanceof Binary && !(ast instanceof Unary) && !Binary.isAssignmentOperation(ast.operation)) return written([ast.left, ast.right], (left, right) => `(${left} ${ast.operation} ${right})`);
    return "template-form";
  };
  /**
   * What a name the template holds stands for, as its class would write a value of that type: the item of a loop, what an
   * `@let` states, what a condition is read `as`, and the element a reference names.
   */
  const heldBy = (read: PropertyRead): TemplateOrigin => {
    const target = bound.getExpressionTarget(read);
    const of = (value: AST): TemplateOrigin => originOf(value instanceof ASTWithSource ? value.ast : value, heldBy);
    const itemOf = (values: AST): TemplateOrigin => {
      const origin = of(values);
      return typeof origin === "string" ? origin : { written: `[...(${origin.written})!][0]!` };
    };
    if (target instanceof TmplAstLetDeclaration) return of(target.value);
    if (target instanceof TmplAstReference) {
      const element = target.value === "" ? bound.getReferenceTarget(target) : null;
      return element instanceof TmplAstElement && isPlainElement(element) ? { written: `globalThis.document.createElement(${JSON.stringify(element.name)})` } : "template-local";
    }
    if (!(target instanceof TmplAstVariable)) return "template-local";
    const holder = bound.getDefinitionNodeOfSymbol(target);
    if (holder instanceof TmplAstForLoopBlock && holder.item === target) return itemOf(holder.expression);
    if (holder instanceof TmplAstIfBlockBranch && holder.expression !== null) return of(holder.expression);
    if (!(holder instanceof TmplAstTemplate)) return "template-local";
    const given = (input: string): AST | undefined => holder.templateAttrs.flatMap(({ name, value }) => (name === input && typeof value !== "string" ? [value] : []))[0];
    const [values, condition] = [given("ngForOf"), given("ngIf")];
    if (values !== undefined && target.value === "$implicit") return itemOf(values);
    return condition !== undefined && (target.value === "ngIf" || target.value === "$implicit") ? of(condition) : "template-local";
  };
  const lineStarts = [0, ...[...template.text.matchAll(/\n/g)].map((match) => match.index + 1)];
  const lineOf = (offset: number): number => lineStarts.findLastIndex((start) => start <= offset);
  const calls: TemplateMemberCall[] = [];
  const handlers: TemplateHandlerCall[] = [];
  const renderHandlers: TemplateHandlerCall[] = [];
  const renderCalls: TemplateEventCall[] = [];
  const eventCalls: TemplateEventCall[] = [];
  let inEvent = false;
  /** The parameters of the arrow functions the walk is in. */
  let parameters: readonly string[] = [];
  const supplies: TemplateSupply[] = [];
  /** `value` as what a template gives `member` of some object, unless it is no function whatever its type. */
  const supply = (member: string, value: AST, offset: number): void => {
    const given = peel(value);
    if (!(given instanceof LiteralPrimitive || given instanceof PrefixNot || (given instanceof Binary && COMPARISONS.has(given.operation)))) supplies.push({ file: template.path, line: placeOf(offset).line, member });
  };
  const writes: TemplateWrite[] = [];
  const reads: PropertyRead[] = [];
  const properties = new Map<number, TemplatePropertyUse>();
  /** Where each name the walk placed stands, a template's own names included. */
  const named = new Set<number>();
  /** A two-way binding states its place twice, as what it reads and as what it writes. */
  const nameProperty = (read: MemberRead, as?: "called" | "writes"): void => {
    named.add(nameIn(read)?.offset ?? -1);
    const own = read instanceof PropertyRead && ownField(read) === read;
    if (!own && read instanceof PropertyRead && (read.receiver instanceof ImplicitReceiver || read.receiver instanceof ThisReceiver)) return;
    const written = nameIn(read);
    if (written === undefined) return;
    const { line, column } = placeOf(written.offset);
    const origin = originOf(read, heldBy);
    properties.set(written.offset, { ...properties.get(written.offset), line, column, name: written.name, own, ...(typeof origin === "string" ? {} : origin), ...(as === undefined ? {} : { [as]: true as const }) });
  };
  const nameWritten = (target: AST): void => {
    const written = peel(target);
    if (isMemberRead(written)) nameProperty(written, "writes");
  };
  const used = new Set<AST>();
  const use = (ast: AST): void => {
    const own = ownField(ast);
    if (own !== undefined) used.add(own);
  };
  const placeOf = (offset: number): { file: string; line: number; column: number } => {
    const index = lineOf(offset);
    return { file: template.path, line: template.firstLine + index, column: offset - lineStarts[index]! + 1 };
  };
  /** Every template call: an own method, or a site that needs an origin proof. */
  const recordCall = (call: AST, callee: AST): void => {
    const own = ownField(callee);
    const named = peel(callee);
    if (isMemberRead(named)) nameProperty(named, "called");
    if (own !== undefined) (inEvent ? handlers : renderHandlers).push({ ...placeOf(call.sourceSpan.start), member: own.name });
    else (inEvent ? eventCalls : renderCalls).push({ ...placeOf(call.sourceSpan.start), name: template.text.slice(callee.sourceSpan.start, callee.sourceSpan.end), callee: originOf(callee) });
  };
  const visitor = new (class extends TemplateVisitor {
    override visitBoundEvent(event: TmplAstBoundEvent): void {
      inEvent = true;
      if (event.type === ParsedEventType.TwoWay) nameWritten(event.handler instanceof ASTWithSource ? event.handler.ast : event.handler);
      try {
        super.visitBoundEvent(event);
      } finally {
        inEvent = false;
      }
    }

    override visitPropertyRead(read: PropertyRead, context?: unknown): void {
      if (ownField(read) === read) reads.push(read);
      nameProperty(read);
      use(read.receiver);
      super.visitPropertyRead(read, context);
    }

    override visitSafePropertyRead(read: SafePropertyRead, context?: unknown): void {
      nameProperty(read);
      use(read.receiver);
      super.visitSafePropertyRead(read, context);
    }

    override visitKeyedRead(read: KeyedRead, context?: unknown): void {
      nameProperty(read);
      use(read.receiver);
      super.visitKeyedRead(read, context);
    }

    override visitSafeKeyedRead(read: SafeKeyedRead, context?: unknown): void {
      nameProperty(read);
      use(read.receiver);
      super.visitSafeKeyedRead(read, context);
    }

    override visitCall(call: Call, context?: unknown): void {
      const callee = peel(call.receiver);
      const field = callee instanceof PropertyRead ? ownField(callee.receiver) : undefined;
      if (callee instanceof PropertyRead && field !== undefined) calls.push({ ...placeOf(call.sourceSpan.start), field: field.name, member: callee.name });
      recordCall(call, call.receiver);
      super.visitCall(call, context);
    }

    override visitSafeCall(call: SafeCall, context?: unknown): void {
      recordCall(call, call.receiver);
      super.visitSafeCall(call, context);
    }

    override visitTaggedTemplateLiteral(tagged: TaggedTemplateLiteral, context?: unknown): void {
      recordCall(tagged, tagged.tag);
      super.visitTaggedTemplateLiteral(tagged, context);
    }

    override visitArrowFunction(arrow: ArrowFunction, context?: unknown): void {
      const outer = parameters;
      parameters = [...outer, ...arrow.parameters.map(({ name }) => name)];
      super.visitArrowFunction(arrow, context);
      parameters = outer;
    }

    override visitLiteralMap(map: LiteralMap, context?: unknown): void {
      for (const [index, key] of map.keys.entries()) if (key.kind === "property") supply(key.key, map.values[index]!, key.sourceSpan.start);
      super.visitLiteralMap(map, context);
    }

    override visitPrefixNot(not: PrefixNot, context?: unknown): void {
      use(not.expression);
      super.visitPrefixNot(not, context);
    }

    override visitTypeofExpression(typeOf: TypeofExpression, context?: unknown): void {
      use(typeOf.expression);
      super.visitTypeofExpression(typeOf, context);
    }

    override visitBinary(binary: Binary, context?: unknown): void {
      if (COMPARISONS.has(binary.operation)) {
        use(binary.left);
        use(binary.right);
      }
      if (Binary.isAssignmentOperation(binary.operation)) {
        const left = peel(binary.left);
        nameWritten(left);
        const line = template.firstLine + lineOf(binary.sourceSpan.start);
        const own = ownField(left);
        if (own !== undefined) {
          used.add(own);
          writes.push({ line, target: { component: true }, member: own.name });
        } else if (left instanceof PropertyRead || left instanceof KeyedRead) {
          const field = ownField(left.receiver);
          const key = left instanceof PropertyRead ? left.name : peel(left.key) instanceof LiteralPrimitive && typeof (peel(left.key) as LiteralPrimitive).value === "string" ? (peel(left.key) as LiteralPrimitive).value as string : undefined;
          writes.push({ line, target: field === undefined ? { unplaced: true } : { field: field.name }, ...(key === undefined ? {} : { member: key }) });
          if (key !== undefined) supply(key, binary.right, binary.sourceSpan.start);
        } else writes.push({ line, target: { unplaced: true } });
      }
      super.visitBinary(binary, context);
    }
  })();
  for (const node of parsed.nodes) visitor.visit(node);
  for (const { name, offset } of unreadNames(parsed.nodes, template.text, named)) {
    const { line, column } = placeOf(offset);
    properties.set(offset, { line, column, name, own: false });
  }
  return {
    calls: calls.sort((a, b) => a.line - b.line || a.column - b.column),
    handlers: handlers.sort(byPlace),
    eventCalls: eventCalls.sort(byPlace),
    renderHandlers: renderHandlers.sort(byPlace),
    renderCalls: renderCalls.sort(byPlace),
    writes,
    ...(properties.size === 0 ? {} : { properties: [...properties.values()].sort(byPlace) }),
    passed: [...new Set(reads.filter((read) => !used.has(read)).map((read) => read.name))].sort(),
    supplies,
  };
}

/** The relations of one unit, and the declarations it uses in the order they first appear in its text. */
function usagesOf(unit: TemplateUnit): { findings: Finding<Relation>[]; uses: SymbolRef[]; bindings: TemplateBindingUse[] } {
  const at = (line: number): Evidence => ({ path: unit.path, line: unit.firstLine + line });
  const template = bindTemplate(unit);
  if ("errorLine" in template) return { findings: [unknown("source-unreadable", at(template.errorLine))], uses: [], bindings: [] };

  const findings: Finding<Relation>[] = template.unreadable.map((ref) => unknown("no-extractor", { path: ref.path, line: ref.line }));
  const { members } = template;
  const pipes = new Map<string, SymbolRef[]>();
  for (const member of unit.scope) if (member.kind === "pipe") pipes.set(member.name, [...(pipes.get(member.name) ?? []), member.ref]);

  const found = new Map<string, Finding<Relation>>();
  const firstOffset = new Map<string, { to: SymbolRef; offset: number }>();
  const use = (kind: RelationKind, to: SymbolRef, line: number, offset: number): void => {
    const key = `${kind}\0${to.path}\0${to.symbol}`;
    const existing = found.get(key);
    if (existing === undefined || (existing.evidence[0]?.line ?? 0) > unit.firstLine + line) found.set(key, { status: "complete", value: relation(kind, unit.component, to), evidence: [at(line)] });
    const first = firstOffset.get(key);
    if (first === undefined || first.offset > offset) firstOffset.set(key, { to, offset });
  };
  const bindings: TemplateBindingUse[] = [];
  const visitor = new UsageVisitor(template.bound, {
    binding: (meta, name, writes, { line, col }) => {
      const member = members.get(meta.ref.key);
      if (member !== undefined) bindings.push({ line: unit.firstLine + line, column: col + 1, name, on: member.ref, ...(writes ? { writes: true as const } : {}) });
    },
    directive: (meta, line, offset) => {
      const member = members.get(meta.ref.key);
      if (member !== undefined) use(meta.isComponent ? "uses-component" : "uses-directive", member.ref, line, offset);
    },
    clash: (line) => findings.push(unknown("unresolved", at(line))),
    pipe: (name, line, offset) => {
      const named = pipes.get(name) ?? [];
      const [only] = named;
      if (named.length > 1) findings.push(unknown("unresolved", at(line)));
      else if (only !== undefined) use("uses-pipe", only, line, offset);
    },
  });
  for (const node of template.nodes) visitor.visit(node);
  return { findings: [...findings, ...found.values()], uses: [...firstOffset.values()].sort((a, b) => a.offset - b.offset).map(({ to }) => to), bindings };
}

/** `offset` is the place in the template text, which orders uses on one line. */
interface UsageSink {
  directive(meta: DirectiveMeta, line: number, offset: number): void;
  binding(meta: DirectiveMeta, name: string, writes: boolean, at: { line: number; col: number }): void;
  clash(line: number): void;
  pipe(name: string, line: number, offset: number): void;
}

/** Walks every node and expression of a template, with the line of the template node the walk is in. */
class UsageVisitor extends TemplateVisitor {
  private line = 0;

  constructor(
    private readonly bound: BoundTarget<DirectiveMeta>,
    private readonly sink: UsageSink,
  ) {
    super();
  }

  override visit(node: Parameters<TemplateVisitor["visit"]>[0]): void {
    const span = (node as { sourceSpan?: { start: unknown } }).sourceSpan;
    const outer = this.line;
    if (span !== undefined && typeof span.start === "object") this.line = (span as { start: { line: number } }).start.line;
    super.visit(node);
    this.line = outer;
  }

  override visitElement(element: TmplAstElement): void {
    this.match(element);
    super.visitElement(element);
  }

  override visitTemplate(template: TmplAstTemplate): void {
    this.match(template);
    super.visitTemplate(template);
  }

  override visitPipe(pipe: BindingPipe, context?: unknown): void {
    this.sink.pipe(pipe.name, this.line, pipe.sourceSpan.start);
    super.visitPipe(pipe, context);
  }

  private match(node: TmplAstElement | TmplAstTemplate): void {
    const matched = this.bound.getDirectivesOfNode(node) ?? [];
    const components = matched.filter((meta) => meta.isComponent);
    if (components.length > 1) this.sink.clash(node.sourceSpan.start.line);
    const given = [...node.attributes, ...node.inputs, ...(node instanceof TmplAstTemplate ? node.templateAttrs : [])];
    for (const meta of matched) {
      if (meta.isComponent && components.length !== 1) continue;
      this.sink.directive(meta, node.sourceSpan.start.line, node.sourceSpan.start.offset);
      for (const { name, keySpan, sourceSpan } of given) this.sink.binding(meta, name, true, (keySpan ?? sourceSpan).start);
      for (const { name, keySpan } of node.outputs) this.sink.binding(meta, name, false, keySpan.start);
    }
  }
}

function unknown(reason: UnknownReason, at: Evidence): Finding<never> {
  return { status: "unknown", reason, evidence: [at] };
}
