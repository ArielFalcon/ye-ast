# ADR-0176: `callers` of a field, a property or an enum constant answers who reads it and who writes it

- Status: Accepted, 2026-12-22, owner; amends decision 6 of
  [ADR-0083](0083-the-reads-of-a-java-constant-are-read-from-the-sources.md), extends
  [ADR-0175](0175-the-declarations-a-source-writes-are-completed-once-for-every-family.md), amended by
  [ADR-0177](0177-the-members-a-snapshot-names-are-bound-in-the-pass-that-binds-its-calls.md)
- Decision source: the owner, 2026-12-22: "las mejoras y correcciones hechas no deben ser parches puntuales, sino la
  corrección robusta del problema raíz" and "Sigue con todo el proceso de mejora", ordering the program whose census
  found that 29.8 % of the `callers` questions were refused for this reason, in all eight repositories.
- Related: [RFC-0010](../rfc/0010-impact-queries.md), [ADR-0067](0067-record-and-lombok-members-and-mybatis-statements-are-settled-from-the-snapshot.md)

**In short:** a request may name a field, a property, an interface member or an enum constant. Its language pack reads from
the sources every place that uses it, bound as the compiler binds it. A place on a receiver the sources do not type is a
cut. A change still seeds its type, and no walk opens the members it passes.

## Context

`callers` refused such a name with "no symbol at the revision", though `outline` lists it. The kinds a change seeds
(`SEEDABLE_KINDS`) also decided what a request may name: a changed field is a part of its type, so the two questions had
one answer. The index has no edge for most reads of a member, so admitting the kinds alone would answer `complete` with
nobody.

## Decision

1. **What a request may name is wider than what a change seeds.** A name selects the declarations a change could seed and,
   where it names none, the members that hold a value. A method and a field of one name answer for the method; a line range
   that lies in the field's own lines answers for the field.
2. **One reader per language owns the uses of a member** (`ImportOrigins.memberUses`), asked only for the members a request
   names. For such a member nothing else is a dependence: not the index's edges, not its importers, not its type. The
   candidates are the sources that spell the name, and each place is bound:
   - **Java**, as a variable is (JLS 6.4.1, 6.5.6, 15.11): through the types around it, the declared type of its receiver,
     `this`, `T.this` and `super`, a static import, or the selector of a `switch`. A call of an accessor or a builder's
     setter that a record or Lombok generates is a use of its field (ADR-0067). A file that cannot reach the member by its
     access is not read. A receiver of a library type rules the member out (ADR-0089).
   - **TypeScript**, by the compiler's own symbols, in the one pass of ADR-0177, with the options of the
     configuration that owns each: a read, a destructuring, an assignment, an indexed type, an object literal whose context
     gives it the type. A read through a type the member's class extends or implements is a use of the member, and a
     property below that redeclares it is a use of the one above. A field of `this` the compiler cannot type is read by the
     class it is injected with.
   - **An Angular template**: what it names is bound as its component's class would bind it (ADR-0177), never as a variable
     of the template.
3. **An unproven receiver is a cut, never a caller.** All such places are one `hidden-caller` cut at the member. The name
   of a private member is read in its own file only.
4. **A use says whether it writes.** `via.writes` holds the lines of `via.lines` that give the member its value.
5. **What the index holds as a method keeps its calls.** The binder of the calls still owns them and their cuts, and
   ADR-0108 the writes that may replace what they run. A property whose initializer is or calls a function gains its other
   uses, and a method the calls its component's own template makes. A type that both holds a member and uses it is shown by
   the use.

## Alternatives considered

- **Add the kinds to `SEEDABLE_KINDS`.** Dropped: `impact` would seed the field instead of its type, and the walk, with no
  edges into it, would lose the dependents it lists today.
- **Read the uses of every member a walk reaches.** Dropped: a method stands for its type already, and each answer would
  pay for readings no question asked.
- **List a place that matches by name as an unproven caller.** Dropped: `id` and `name` are spelled in most files.
- **The compiler's language service (`findReferences`).** Dropped: it omits a place it cannot type without saying so.

## Consequences

- Without its installed packages a TypeScript source types what a library returns as `any`, so a property read on it is a
  cut and the answer is `partial`; a declared `node_modules` types it (ADR-0177).
- Not read, as for a method: reflection, a name in a query or a serializer, and a value read through a TypeScript type of
  the same shape that neither extends nor implements the member's.
