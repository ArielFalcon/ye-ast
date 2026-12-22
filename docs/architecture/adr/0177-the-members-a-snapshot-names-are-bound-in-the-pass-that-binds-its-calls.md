# ADR-0177: the members a snapshot names are bound in the pass that binds its calls

- Status: Accepted, 2026-12-22, owner; amends decisions 2, 3 and 5 of
  [ADR-0176](0176-a-member-that-holds-a-value-is-asked-by-its-uses.md), extends decision 8 of
  [ADR-0037](0037-host-declared-build-outputs.md) and
  [ADR-0173](0173-a-template-call-is-typed-as-the-same-call-written-in-its-component.md)
- Decision source: the owner, 2026-12-22: "las mejoras y correcciones hechas no deben ser parches puntuales, sino la
  corrección robusta del problema raíz" and "Sigue con todo el proceso de mejora".
- Related: [RFC-0010](../rfc/0010-impact-queries.md)

**In short:** one pass over a snapshot's TypeScript programs binds its calls, the members it declares and every place that
names one. A question about a member is a lookup in what that pass kept. The pass takes the declared `node_modules` where
the calls do, and a template's reads are typed as its calls are.

## Context

The reader of a member's uses opened its own compiler programs for each question, over the files that spell the name and no
installed package. A library's value was `any`, so a member read on it was a cut even where the host declared the packages
that type it, and the questions of the frontends took 0.4 to 0.9 s. A project whose program never loaded the member's file
was left out in silence.

## Decision

1. **The owner of the typed bindings binds the members too.** `TypeBindings` gives, beside the calls, every member the
   sources declare and every place that names one (`MemberPlaces`), as plain data under the same key: the content of the
   sources, the templates and the declared outputs. The programs live for that pass only. A language pack whose binding is
   the checker's answers `ImportOrigins.memberUses` from it.
2. **With a declared `node_modules`, the pass is the one of the calls**, under its one check of the lockfile (ADR-0037
   decision 5) and of the declared paths (ADR-0172 decision 8). Where that declaration is not used, or none is given, or the
   tree is live, the members are bound by the sources alone and the calls stay as they are.
3. **A place is bound where it stands, not where the member is.** Its receiver's type names the declarations it reads, in
   whatever project it is. A place whose receiver nothing types is open to every member of its name, also in a project that
   never loads the member's file: such a value may come from anywhere. An object nothing gives a type is open to the
   members of the interfaces and type literals it would fit.
4. **A member a template names is typed as its class would read it**, after the template's calls and by the same text. A
   name the template holds stands for its value: the item of a loop, what an `@let` states, what a condition is read `as`,
   and the element a reference names when no component can stand at it. A read no class could write (a pipe's result,
   `$event`, a reference to a component) is typed by nothing.
5. **One rule for a name written on a value nothing types**, in a class, a template of its own file or inline, or a
   binding of the host element: it is one place of the one `hidden-caller` cut at the member. It holds for a method too,
   at every method a walk of `callers` or `impact` passes, where a call is written: a read that calls nothing is no sign
   of a method. The call binder still owns the calls a class writes.
6. **A template that binds an input or an output of a component or a directive uses that member**, by its name or its
   alias, and gives it a value where it binds an input. An attribute that names neither uses nothing.
7. **A template call that only the type of its receiver names is a `typed` dependence**, and `proven` where the relations
   prove it. A member some code may replace is still called there.
8. **A key that may name the member is a cut**: a computed key, for the members of the receiver's type its own type
   allows, and a string given to a parameter declared as `keyof` a type.

What each other place that spells a member's name gives:

| Place | Answer |
|---|---|
| `value["name"]`, in a class or a template | as `value.name` |
| `value[key]` on a typed value | a cut at each member `key` may name (8); none for a number |
| `value[key]` on a value nothing types | nothing: no name is written |
| `pick(value, "name")` with a `keyof` parameter | a cut (8) |
| `form.get("name")`, `params.get("id")`: a string parameter | nothing: the string is a key of the library's object |
| `JSON.parse(text).name`, a value read from a `.json` file | a cut: the value is `any` |
| `@let`, `@for`, `*ngFor`, `@if … as`, `*ngIf … as` | typed by the value it stands for (4) |
| the keys of an object nothing types | a cut at the members of the types it would fit (3) |
| the keys of an object a template writes | nothing |
| a `@HostListener` or a `@HostBinding` | nothing: it decorates the member and names no other |

## Alternatives considered

- **A program per question, over the declared packages.** Dropped: creating the programs is most of the cost of an answer
  (0.8 to 2.2 s with the packages), and each question would pay it.
- **Keep the programs between questions.** Dropped: they hold 0.2 to 0.5 GB for one frontend, against the few hundred
  kilobytes of the places.
- **Prove that a file which cannot import the member's cannot name it.** Dropped: it holds for a typed receiver, which the
  checker already binds elsewhere, and for no other.

## Consequences

- The first question about a member at a snapshot pays the pass; the ones after it read what was kept. An edit of a live
  tree is a new snapshot.
- `callers` and `impact` of a method reach every component whose template calls it on a value of its class, where they
  named none. A component that runs a method of its own holds it already
  ([ADR-0017](0017-owner-of-a-member-expands-only-whole-type-edges.md)): only an answer about that method shows the
  template's lines.
- Installed packages make an answer more complete, never different in kind: without them the same places are cuts.
