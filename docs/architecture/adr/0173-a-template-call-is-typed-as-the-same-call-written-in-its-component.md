# ADR-0173: A template call is typed as the same call written in its component

- Status: Accepted, 2026-12-22, owner
- Decision source: Owner, 2026-12-22: "las mejoras y correcciones hechas no deben ser parches puntuales, sino la corrección robusta del problema raíz" (improvements and corrections must not be local patches, but the robust correction of the root problem) and "Sigue con todo el proceso de mejora" (go on with the whole improvement process).
- Extends: [ADR-0172](0172-a-trace-asks-the-type-checker-what-a-call-can-run-and-a-declared-type-alone-proves-none-of-it.md) to the calls of a component's template, which it left undecided.
- Related: [RFC-0013](../rfc/0013-trace-and-patterns.md) R9, [ADR-0037](0037-host-declared-build-outputs.md)

**In short:** the template reader states what each call's callee is read from. A callee read from the component's members
alone is typed as the class would write it, and the page trace settles it by the rule of every other call. A callee that
needs a name only the template holds is a cut that says so.

## Context

A page trace planned the calls of a template that name a method of the component, and the calls the relations prove
through a field. Any other call (`form.get('name')`, `flag.update(..)`, `rows().length`, an inherited method) was a cut:
the reader gave the spelling of the callee, and a spelling does not say whether `form` is the component's member or a
`let`, so no type could be asked. Three calls were lost without a cut:

- a call of a field, which runs the value the field holds, counted as settled because the field's initializer is a step;
- a call in what a loop tracks by, which the compiler's own walk of a template leaves out;
- a call after collapsed white space was placed, and spelled, at another place of the text.

## Decision

1. A template call states its `callee` as one of three (`TemplateOrigin`): `written`, the callee as the class would write
   it, with `this` before each member; `template-local`, when it reads a name the template holds (a `let`, the item,
   alias or context variable of a block, a reference, a parameter of an arrow function, `$event`), in its receiver or in
   an argument that decides the receiver's type; `template-form`, when it holds a form the class has no equal of, as a
   pipe. The compiler's binder decides what a name is.
2. A `written` callee is typed in the module of its class, by a function added after the source's last line whose `this`
   is the component with its type parameters. The function adds no member to the class and moves no place, so no other
   answer changes. A source with a syntax error, and a class that is not a named declaration of its module, are not typed.
   A callee whose own text does not parse back to the one expression it states is left untyped alone.
   Angular's type-check block is not rebuilt: a `template-local` call stays unknown.
3. The bindings stand at the call's place in the template, and the page plan is settled by `runs` (ADR-0172 decision 8):
   the one declaration is a step `via: "template"`, library code an external call of the page, listed once per spelling.
   Anything else is a `page-unplanned` cut, with the sub-reason `template-local` where that is the cause.
4. A call of an own method is the member's step, as before. A call of a field asks for the value the field holds, and is a
   cut when nothing proves it. A field that holds a library's value made of a function of the repository is a step where
   that function runs (ADR-0171 decision 5).
5. A template also gives values to objects: a member of a literal it writes, and one it assigns. Each supplies its member
   to any type (ADR-0172 decision 5) unless its value is a literal, a negation or a comparison.
6. Every expression of a template is read, at the place its source has it.

## Consequences

- Without a declared install a call of a field is a cut where it was silent, so a page that calls signals and declares
  none states more cuts than before.
- The derivation of the typed bindings takes the templates of the relations: `callers`, `impact`, `outline` and `trace`
  share one kept answer, whose key now covers the templates.

## Not decided here

- The type of a template local: a `let` takes the context type its directive declares, a reference the element's or the
  directive's, an item the element type of what the loop reads.
  [ADR-0177](0177-the-members-a-snapshot-names-are-bound-in-the-pass-that-binds-its-calls.md) decides it for the members a
  template names, not for its calls in a trace.
- A model member that holds an object with library methods (a `Date`) which a library makes callable, as a form's field.
