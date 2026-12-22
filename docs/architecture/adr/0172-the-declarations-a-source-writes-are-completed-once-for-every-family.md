# ADR-0172: The declarations a source writes are completed once, at the reading, for every family

- Status: Accepted, 2026-12-22, owner; extends [ADR-0049](0049-every-written-callable-is-a-declaration.md) and
  [ADR-0080](0080-the-type-hierarchy-is-completed-once-for-every-family.md), amends decision 6 of
  [ADR-0083](0083-the-reads-of-a-java-constant-are-read-from-the-sources.md)
- Decision source: the owner, 2026-12-22: "las mejoras y correcciones hechas no deben ser parches puntuales, sino la
  corrección robusta del problema raíz" and "Sigue con todo el proceso de mejora", ordering the program whose census
  found these gaps.
- Related: [RFC-0010](../rfc/0010-impact-queries.md), [RFC-0017](../rfc/0017-answer-size-and-outline.md),
  [RFC-0027](../rfc/0027-declaration-model.md)

**In short:** the index has no node for some types and members a source writes. When a reading is opened, the syntax
states them, and every family reads one index that holds them, with what their bodies write and what names them.

## Context

RFC-0027's declaration model joins the index with the syntax, and the families read it. Its syntax side stated callables
only, so a type or a member that holds a value existed only when the index had a node for it. Compared with every
declaration `javac` and TypeScript see in the sources of eight repositories, the index has none for: a Java record, its
components, its constants and its compact constructor; the constants of an interface; the elements of an annotation type;
a TypeScript parameter property.

What such a declaration writes, the index hangs on the file's package, and what names a record, on one of its
constructors. So `outline` omitted the declarations while `complete`; `callers` refused them; `callers` of a method only a
record's compact constructor or constant calls answered `complete` with nobody; and `new Visits(list)` read as a call of
the constructor with no argument.

## Decision

1. **The syntax states every type and every member of a type** (`DeclaredDeclaration.typeOrMember`), in the index's
   kinds: a record is a `class` (JLS 8.10), an annotation type an `interface` whose elements are methods (JLS 9.6), a
   component a `field`, a field of an interface a `constant` (JLS 9.3), a parameter property a `property`. A member of an
   object literal is none of them and stays a declaration of the model alone (ADR-0049).
2. **`BaseReadings` completes the index with those it has no node for**, before the hierarchy (ADR-0080) and before any
   stage. Each is placed under the declaration whose syntax holds it. What the index hangs on the file, the package or a
   type around it for want of it follows the source: a member written inside it, a use its body writes, and a reference
   that ends at the constructor of a type the index lacks. An initializer owns its calls and not the types it is
   declared with. A parameter property spans its name and its type: its default runs in the constructor.
3. **A name the index left unresolved because it lacked the type** is bound by the language's scoping (`rootBindings`)
   and becomes the edge the index would hold; one the scoping does not settle stays unresolved.
4. **A completed type has the supertypes it writes**, placed as ADR-0080 places the others.
5. **What can be asked is read.** A constant of an interface is read as a constant of a class is (ADR-0083). An
   annotation that states an element is a use of the element by the annotated declaration, `value` for a lone argument;
   where several types carry the annotation's name, a cut toward each.
6. **No family knows of a gap in the index.** The marker that cut every answer about a file with a record, and the rules
   that read a record's constructors as functions of no container, are removed. `outline` completes the files it lists;
   the other families, every source, kept under the index as the stages that read it are (ADR-0143).

## Alternatives considered

- **Add them to the declaration model alone.** Dropped: the walks, the binder, the hierarchy and the relations read the
  index, so each would need a second population, and a call inside a record would still belong to the package.
- **Complete only records.** Dropped: it is the case that was reported. The comparison found four more, one of them, the
  constants of an interface, unreported.

## Consequences

- One owner for "what a file declares": the reading. A consumer that reads the index's own reader after a reading is
  opened is a defect.
- A declaration the compilers see and an outline omits now has a stated cause: a file the index does not hold, or a
  member generated code supplies.
