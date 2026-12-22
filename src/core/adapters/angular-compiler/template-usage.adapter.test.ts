import { test } from "node:test";
import assert from "node:assert/strict";
import type { Relation, SymbolRef } from "../../domain/relations/relation.ts";
import type { Finding } from "../../domain/shared/fact.ts";
import type { ScopeMember, TemplateUnit } from "../../ports/template-usage.port.ts";
import { parsedTemplate } from "./template-binding.ts";
import { unreadNames } from "./template-names.ts";
import { createTemplateUsageReader } from "./template-usage.adapter.ts";

const HOST: SymbolRef = { path: "src/app/host.ts", symbol: "Host", line: 3 };

function ref(symbol: string): SymbolRef {
  return { path: `src/app/${symbol.toLowerCase()}.ts`, symbol, line: 7 };
}

const component = (symbol: string, selector: string): ScopeMember => ({ kind: "component", ref: ref(symbol), selector });
const directive = (symbol: string, selector: string): ScopeMember => ({ kind: "directive", ref: ref(symbol), selector });
const pipe = (symbol: string, name: string): ScopeMember => ({ kind: "pipe", ref: ref(symbol), name });

function read(text: string, scope: ScopeMember[], firstLine = 1): readonly Finding<Relation>[] {
  const unit: TemplateUnit = { component: HOST, path: "src/app/host.html", text, firstLine, scope };
  return createTemplateUsageReader().read([unit]).relations;
}

/** `<kind> <to>@<line>` for each relation and `<reason>@<line>` for each unknown item. */
function summary(findings: readonly Finding<Relation>[]): string[] {
  return findings.map((finding) => (finding.status === "complete" ? `${finding.value.kind} ${finding.value.to.symbol}@${finding.evidence[0]?.line}` : `${finding.reason}@${finding.evidence[0]?.line}`));
}

test("a component or a directive is used by an element its selector matches: by tag, attribute, class, and not by a :not it satisfies", () => {
  const findings = read(
    '<app-card></app-card>\n<p appHi></p>\n<span class="badge"></span>\n<i class="plain"></i>\n<b class="badge z"></b>',
    [component("Card", "app-card"), directive("Hi", "[appHi]"), directive("Badge", "span.badge, b.badge:not(.z)"), directive("Plain", "i:not(.plain)")],
  );

  assert.deepEqual(summary(findings), ["uses-component Card@1", "uses-directive Hi@2", "uses-directive Badge@3"]);
});

test("a structural directive is matched through the desugared template of *ngIf, and an element inside @if, @for, @switch and @defer is matched too", () => {
  const findings = read(
    '<div *appIf="x"></div>\n@if (a) { <app-a></app-a> }\n@for (i of l; track i) { <app-b></app-b> }\n@switch (s) { @case (1) { <app-c></app-c> } }\n@defer { <app-d></app-d> }',
    [directive("If", "[appIf]"), component("A", "app-a"), component("B", "app-b"), component("C", "app-c"), component("D", "app-d")],
  );

  assert.deepEqual(summary(findings), ["uses-directive If@1", "uses-component A@2", "uses-component B@3", "uses-component C@4", "uses-component D@5"]);
});

test("a pipe is used by the name a binding, an interpolation or an @let calls, at the line of the node that holds the call; one in scope and not called is not used", () => {
  const findings = read(
    '<p>{{ a | money }}</p>\n<p [title]="b | upper"></p>\n@let c = d | lower;\n',
    [pipe("Money", "money"), pipe("Upper", "upper"), pipe("Lower", "lower"), pipe("Unused", "unused")],
  );

  assert.deepEqual(summary(findings), ["uses-pipe Money@1", "uses-pipe Upper@2", "uses-pipe Lower@3"]);
});

test("a component of the scope the template does not use is no relation", () => {
  assert.deepEqual(read("<app-a></app-a>", [component("A", "app-a"), component("B", "app-b"), directive("C", "[c]"), pipe("P", "p")]).length, 1);
});

test("a relation is kept once, at its first use, and the line is relative to the line the text starts on", () => {
  const findings = read("<p></p>\n<app-a></app-a>\n<app-a></app-a>", [component("A", "app-a")], 40);

  assert.deepEqual(summary(findings), ["uses-component A@41"]);
  assert.equal(findings[0]?.evidence[0]?.path, "src/app/host.html");
});

test("an element two components match is unknown with unresolved, names neither component and keeps the directives that matched; a pipe name two pipes in scope share is unknown too", () => {
  const findings = read("<app-a x></app-a>\n<p>{{ v | dup }}</p>\n<p>{{ v | one }}</p>", [component("A", "app-a"), component("B", "[x]"), directive("D", "app-a"), pipe("P1", "dup"), pipe("P2", "dup"), pipe("One", "one")]);

  assert.deepEqual(summary(findings), ["uses-directive D@1", "unresolved@1", "unresolved@2", "uses-pipe One@3"]);
});

test("a template that does not parse is one unknown item with source-unreadable at the line of the error and no relation", () => {
  const findings = read("<app-a></app-a>\n<div><span></div>", [component("A", "app-a")]);

  assert.deepEqual(summary(findings), ["source-unreadable@2"]);
});

test("a selector the compiler rejects is unknown with no-extractor at its class, and the other members still match", () => {
  const findings = read("<app-a></app-a>", [directive("Bad", "a:not(b:not(c))"), component("A", "app-a")]);

  assert.deepEqual(summary(findings), ["no-extractor@7", "uses-component A@1"]);
  assert.equal(findings[0]?.evidence[0]?.path, "src/app/bad.ts");
});

test("the same units give the same findings in the same order", () => {
  const scope = [component("A", "app-a"), directive("D", "[d]"), pipe("P", "p")];
  const text = '<app-a d></app-a>\n{{ x | p }}';

  assert.deepEqual(read(text, scope), read(text, scope));
  assert.deepEqual(read(text, scope), read(text, [...scope].reverse()));
});

test("the handlers a template binds to events are the component's own methods its event bindings call, in text order, never a template local's or a field's member", () => {
  const text = [
    '<button (click)="save(); this.reset()">x</button>',
    "<p>{{ total() }}</p>",
    '<ng-template let-item let-act><a (click)="item.open(); act(); pick(item)">y</a></ng-template>',
    '<input #box (keyup)="box.focus(); store.load()">',
    '@defer { <i></i> } @loading { <b (click)="wait()"></b> } @placeholder { <s (click)="hold()"></s> }',
  ].join("\n");
  const effects = createTemplateUsageReader().effects({ path: "src/app/host.html", text, firstLine: 4 });
  assert.deepEqual(effects.handlers.map(({ file, line, column, member }) => `${file}:${line}:${column} ${member}`), [
    "src/app/host.html:4:18 save",
    "src/app/host.html:4:26 reset",
    "src/app/host.html:6:63 pick",
    "src/app/host.html:8:43 wait",
    "src/app/host.html:8:85 hold",
  ]);
});

test("every other call an event binding makes is listed with its spelling, so none is dropped: a field's method, a template local's, the event's", () => {
  const text = ['<ng-template let-act><b (click)="store.save(); act(); save()"></b></ng-template>', '<i (keyup)="$event.stopPropagation()"></i>', "<p>{{ store.total() }}</p>", '@defer { } @loading { <a (click)="x.wait()"></a> } @placeholder { <b (click)="x.hold()"></b> }'].join("\n");
  const effects = createTemplateUsageReader().effects({ path: "src/app/host.html", text, firstLine: 1 });
  assert.deepEqual(effects.eventCalls.map(({ line, column, name }) => `${line}:${column} ${name}`), ["1:34 store.save", "1:48 act", "2:13 $event.stopPropagation", "4:35 x.wait", "4:79 x.hold"]);
  assert.deepEqual(effects.handlers.map(({ member }) => member), ["save"]);
});

test("a call states what its callee is read from: the component's members, written as the class would, a name only the template holds, or a form the class cannot write", () => {
  const read = (expression: string, open = "", close = ""): unknown => {
    const { renderCalls, eventCalls } = createTemplateUsageReader().effects({ path: "src/app/host.html", text: `${open}{{ ${expression} }}${close}`, firstLine: 1 });
    return [...renderCalls ?? [], ...eventCalls].find(({ name }) => /(\bget|\(\))$/.test(name))?.callee;
  };
  const written: Record<string, string> = {
    "form.get('a')": "this.form.get",
    "this.form?.controls['a']!.get('b')": "this.form?.controls[\"a\"]!.get",
    "form.at(0, !open, a === 1 ? b : null)?.[key].get('b')": "this.form.at(0, (!this.open), ((this.a === 1) ? this.b : null))?.[this.key].get",
    "(form ?? other).get?.('a')": "((this.form ?? this.other)).get",
    "save()()": "this.save()",
    "5 .get()": "(5).get",
  };
  for (const [expression, callee] of Object.entries(written)) assert.deepEqual(read(expression), { written: callee }, expression);
  assert.equal(read("item.get()", "@for (item of items; track item) {", "}"), "template-local");
  assert.equal(read("$index.get()", "@for (item of items; track item) {", "}"), "template-local");
  assert.deepEqual(read("this.item.get()", "@for (item of items; track item) {", "}"), { written: "this.item.get" });
  assert.equal(read("box.get()", "<i #box></i>"), "template-local");
  assert.equal(read("form.at(row).get()", "<ng-template let-row>", "</ng-template>"), "template-local");
  assert.equal(read("rows.map((row) => row.get())"), "template-local");
  assert.deepEqual(read("rows.map((row) => 1).concat(row.get())"), { written: "this.row.get" });
  assert.equal(read("(form | async).get()"), "template-form");
  assert.equal(read("form.at({ a: 1 }).get()"), "template-form");
});

test("a member a template names is written as its class would read it, on the value a loop's item, a @let or an alias stands for; one no class could write states nothing", () => {
  const read = (text: string): (string | undefined)[] => (createTemplateUsageReader().effects({ path: "src/app/host.html", text, firstLine: 1 }).properties ?? []).flatMap(({ name, written }) => (name === "at" ? [written] : []));
  const shapes: readonly [string, string | undefined][] = [
    ["{{ at }}", "this.at"],
    ["{{ pet?.at }}", "this.pet?.at"],
    ["{{ pet['at'] }}", "this.pet[\"at\"]"],
    ["@for (pet of owner.pets; track $index) { {{ pet.at }} }", "[...(this.owner.pets)!][0]!.at"],
    ["<p *ngFor=\"let pet of pets; let i = index\">{{ pet.at }}</p>", "[...(this.pets)!][0]!.at"],
    ["<p *ngFor=\"let pet of pets; let i = index\">{{ i.at }}</p>", undefined],
    ["@let first = pets()[0]; {{ first.at }}", "this.pets()[0].at"],
    ["@if (owner.pet; as pet) { {{ pet.at }} }", "this.owner.pet.at"],
    ["<p *ngIf=\"owner.pet as pet\">{{ pet.at }}</p>", "this.owner.pet.at"],
    ["<p *ngIf=\"owner$ | async as owner\">{{ owner.at }}</p>", undefined],
    ["<input type=\"text\" #pet />{{ pet.at }}", "globalThis.document.createElement(\"input\").at"],
    ["<input appPet #pet />{{ pet.at }}", undefined],
    ["<app-pet #pet />{{ pet.at }}", undefined],
    ["<form #pet=\"ngForm\"></form>{{ pet.at }}", undefined],
  ];
  for (const [text, written] of shapes) assert.deepEqual(read(text), [written], text);
});

test("a host binding's names stand where its expression has them, and every word of one that does not parse may be a name", () => {
  const names = (text: string) => createTemplateUsageReader().hostProperties("a.ts", [{ name: "(click)", text, line: 7, column: 20 }]).map(({ name, line, column, own }) => `${name}@${line}:${column}${own ? "" : "?"}`);
  assert.deepEqual(names("pick(rank)"), ["pick@7:20", "rank@7:25"]);
  assert.deepEqual(names("pick(rank"), ["pick@7:20?", "rank@7:25?"]);
});

test("every word an expression writes is a name no walk placed, unless it is a text, a key, a pipe, a parameter or a word of the syntax", () => {
  const text = "text {{ a.b | pipe:c }} word\n<p [x]=\"{ key: 'str', 'quoted-key': !d, ...e }\" title=\"static\" (y)=\"rows.map((row) => typeof row === `${f} tail`)\"></p>\n@for (g of h; track g) {} @switch (i) { @case (true) {} } @let j = this.k;";
  const { nodes } = parsedTemplate(text, "a.html");
  const words = unreadNames(nodes, text, new Set([text.indexOf("a.b")]));
  assert.deepEqual(words.map(({ name }) => name).toSorted(), ["b", "c", "d", "e", "f", "g", "h", "i", "k", "map", "row", "rows"]);
});

test("a call is read wherever a template holds an expression, what a loop tracks by and a trigger waits for included", () => {
  const text = "@for (a of one(); track two(a)) {} @empty { {{ three() }} } @defer (when four(); prefetch when five()) {} @switch (six()) { @case (seven()) {} } @if (eight()) {} @let b = nine();";
  const { renderHandlers } = createTemplateUsageReader().effects({ path: "src/app/host.html", text, firstLine: 1 });
  assert.deepEqual(renderHandlers?.map(({ member }) => member), ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]);
});

test("a call written after white space stands where the source has it, by the spelling the source gives it", () => {
  const { renderHandlers, renderCalls } = createTemplateUsageReader().effects({ path: "src/app/host.html", text: "<p>\n\n    {{ total() }} {{ store.count() }}\n</p>", firstLine: 1 });
  assert.deepEqual([...renderHandlers ?? [], ...renderCalls ?? []].map((call) => `${call.line}:${call.column} ${"member" in call ? call.member : call.name}`), ["3:8 total", "3:22 store.count"]);
});

test("a member a template gives an object is a supply, unless its value cannot be a function", () => {
  const text = "<a [run]=\"{ go: act, 'to': pick(), at: 1, not: !act, same: act === pick }\" (click)=\"held.go = act; held.at = 1; held[key] = act; go = act\"></a>\n<b [run]=\"{ go }\"></b>";
  const effects = createTemplateUsageReader().effects({ path: "src/app/host.html", text, firstLine: 3 });
  assert.deepEqual(effects.supplies?.map(({ line, member }) => `${line} ${member}`), ["3 go", "3 to", "3 go", "4 go"]);
});

test("the declarations a template uses are listed in the order they first appear in its text, whatever their kind", () => {
  const scope = [directive("Mark", "[mark]"), pipe("Fmt", "fmt"), component("Child", "child-x")];
  const deferred = { ...HOST, symbol: "Deferred" };
  const twice = { ...HOST, symbol: "Twice" };
  const usage = createTemplateUsageReader().read([
    { component: HOST, path: "src/app/host.html", text: "<div *mark>{{ value | fmt }}</div><child-x />", firstLine: 1, scope },
    { component: deferred, path: "src/app/deferred.html", text: "@defer { <child-x /> } @loading { {{ value | fmt }}<i mark></i> } @placeholder { <b mark></b> }", firstLine: 1, scope },
    { component: twice, path: "src/app/twice.html", text: "@defer { } @loading { <i mark></i><child-x /> } @placeholder { <b mark></b> }", firstLine: 1, scope },
  ]);
  assert.deepEqual(usage.uses.map(({ component, uses }) => ({ component, uses })), [
    { component: HOST, uses: [ref("Mark"), ref("Fmt"), ref("Child")] },
    { component: deferred, uses: [ref("Child"), ref("Fmt"), ref("Mark")] },
    { component: twice, uses: [ref("Mark"), ref("Child")] },
  ]);
});

test("every call an event binding makes, whatever its shape, is an own-method handler or an event call; none is dropped", () => {
  const shapes: readonly [string, readonly string[]][] = [
    ["save()", ["handler save"]],
    ["this.save()", ["handler save"]],
    ["save?.()", ["handler save"]],
    ["store.save()", ["call store.save"]],
    ["store.save?.()", ["call store.save"]],
    ["store?.save()", ["call store?.save"]],
    ["store['save']()", ["call store['save']"]],
    ["items.forEach(i => save(i))", ["call items.forEach", "handler save"]],
    ["$any(store).save()", ["call $any(store).save", "handler $any"]],
    ["save(load())", ["handler load", "handler save"]],
    ["make()()", ["call make()", "handler make"]],
    ["tag`x`", ["handler tag"]],
    ["store.tag`x`", ["call store.tag"]],
    ["$event()", ["call $event"]],
  ];
  for (const [handler, expected] of shapes) {
    const effects = createTemplateUsageReader().effects({ path: "src/app/host.html", text: `<button (click)="${handler.replaceAll('"', "&quot;")}"></button>`, firstLine: 1 });
    const found = [...effects.handlers.map(({ member }) => `handler ${member}`), ...effects.eventCalls.map(({ name }) => `call ${name}`)].sort();
    assert.deepEqual([effects.unreadable, found], [undefined, [...expected].sort()], handler);
  }
});
