import type { HostBinding } from "../domain/relations/angular-class.ts";
import type { Relation, SymbolRef } from "../domain/relations/relation.ts";
import type { Finding } from "../domain/shared/fact.ts";

/** What a template can use: a component or directive by its selector, a pipe by its name. */
export type ScopeMember = { kind: "component" | "directive"; ref: SymbolRef; selector: string } | { kind: "pipe"; ref: SymbolRef; name: string };

export interface TemplateUnit {
  component: SymbolRef;
  /** The file the template text is in, which is the evidence path. */
  path: string;
  text: string;
  /** The line of the file the first line of the text sits on. */
  firstLine: number;
  /** Where the text starts in its file, for the sites that name a place in the file: the start of its first line; absent for a file of its own. */
  offset?: number;
  scope: readonly ScopeMember[];
}

/** A template call `field.member(...)` whose `field` the compiler binds to the component, not to a template local. */
export interface TemplateMemberCall {
  file: string;
  line: number;
  column: number;
  field: string;
  member: string;
}

/**
 * A write a template makes: to a member of the component itself (its own field), to a member of the object one of its
 * fields holds, or to a member of an object the template does not place; `member` is absent when the key is computed.
 */
export interface TemplateWrite {
  line: number;
  target: { component: true } | { field: string } | { unplaced: true };
  member?: string;
}

/** A call an event binding makes to a method of the component itself: `(click)="save()"` or `this.save()`. */
export interface TemplateHandlerCall {
  file: string;
  line: number;
  column: number;
  member: string;
}

/**
 * What a template expression is read from: the component's members alone, so its class could write it as `written`; a
 * name only the template holds (a `let`, a block's item, alias or `$index`, a reference, an arrow function's parameter,
 * `$event`); or a form the class has no equal of, as a pipe.
 */
export type TemplateOrigin = { written: string } | "template-local" | "template-form";

/** Any other call a template makes, by the spelling of what it calls (`store.save`, `$event.stopPropagation`), and what that is read from. */
export interface TemplateEventCall {
  file: string;
  line: number;
  column: number;
  name: string;
  callee: TemplateOrigin;
}

/** A member a template gives an object, in a literal it writes or by an assignment, with a value that may be a function. */
export interface TemplateSupply {
  file: string;
  line: number;
  member: string;
}

/**
 * A property a template reads or writes, where its name stands: a member of the component itself (`own`), or one of
 * another value. A template variable is neither. `written`: the reading as the component's class would write it, absent
 * where the class could not (`TemplateOrigin`).
 */
export interface TemplatePropertyUse {
  line: number;
  column: number;
  name: string;
  own: boolean;
  written?: string;
  called?: true;
  writes?: true;
}

/** An attribute, a property binding or an event binding of an element, on one class whose component or directive the element matches; `writes` when it gives a value. */
export interface TemplateBindingUse {
  line: number;
  column: number;
  name: string;
  on: SymbolRef;
  writes?: true;
}

/** What each unit's template uses, and in which order: the declarations, in the order they first appear in its text. */
export interface TemplateUsage {
  relations: readonly Finding<Relation>[];
  uses: readonly { component: SymbolRef; uses: readonly SymbolRef[]; bindings: readonly TemplateBindingUse[] }[];
}

/** What one template does through the component's own fields: its member calls, its writes, and the fields it passes on. */
export interface TemplateEffects {
  /** Own methods and other calls outside event bindings, in template text order. */
  renderHandlers?: readonly TemplateHandlerCall[];
  renderCalls?: readonly TemplateEventCall[];
  calls: readonly TemplateMemberCall[];
  /** The component's own methods its event bindings call, in text order. */
  handlers: readonly TemplateHandlerCall[];
  /** Every other call its event bindings make, in text order. */
  eventCalls: readonly TemplateEventCall[];
  writes: readonly TemplateWrite[];
  /** Every property the template names, called ones included, in text order; absent when it names none. */
  properties?: readonly TemplatePropertyUse[];
  /** The fields whose value the template hands to something other than a member access, call or test of it. */
  passed: readonly string[];
  supplies?: readonly TemplateSupply[];
  unreadable?: true;
}

export interface TemplateUsageReader {
  /**
   * The components, directives and pipes of each unit's scope that its template uses. A template that does not parse,
   * an element two components match and a pipe name two pipes in scope share are unknown items, never edges.
   */
  read(units: readonly TemplateUnit[]): TemplateUsage;
  /** What one template does through the component's own fields; calls in text order. */
  effects(template: Pick<TemplateUnit, "path" | "text" | "firstLine">): TemplateEffects;
  /** The properties the bindings of a class to its host element name, as a template of its own would. */
  hostProperties(path: string, bindings: readonly HostBinding[]): readonly TemplatePropertyUse[];
}
