# ADR-0168: A constructor is depended on by whoever runs it, also where the index ends the construction at the class

- Status: Accepted, 2026-12-22, owner; amends decision 1 of [ADR-0017](0017-owner-of-a-member-expands-only-whole-type-edges.md)
- Decision source: the owner, 2026-12-22: "las mejoras y correcciones hechas no deben ser parches puntuales, sino la
  corrección robusta del problema raíz" and "Sigue con todo el proceso de mejora", ordering the program whose census
  found this omission.
- Related: [ADR-0041](0041-one-call-reconciliation-for-every-family.md),
  [ADR-0082](0082-a-use-in-a-files-top-level-statements-names-the-file-as-its-dependent.md),
  [ADR-0084](0084-a-calls-argument-count-excludes-the-homonyms-that-cannot-take-it.md),
  [RFC-0010](../rfc/0010-impact-queries.md)

**In short:** from a reached constructor the walk follows every place that runs it: a construction of its class, a
constructor of a subclass that chains to it, a construction of a subclass that writes no constructor, a constant of its
enum. Arguments that do not tell several constructors apart make a cut, never a caller of each.

## Context

The index ends an `instantiates` edge at the class, and holds nothing for a constructor call the language supplies. A
walk that starts at the constructor, or reaches it from code it runs, found no edge, and ADR-0017 stops the class it
enters at the same depth from following whoever constructs it. That record assumes that "whoever uses a member is still
reached through its own call edge"; for a constructor there is no such edge. On eight sample repositories, 0 of 255
construction sites a compiler binds were listed, and 44 of 58 answers were `complete`.

## Decision

1. A construction of a class is a caller of the constructor its arguments select. A TypeScript class has one
   constructor, whatever signatures it writes. A Java construction selects among the constructors the class writes by the
   number of arguments each accepts (ADR-0084).
2. A construction that several constructors accept runs one of them. It is a caller when every one of them is reached,
   since the dependence holds whichever runs, and otherwise a `hidden-caller` cut at the construction. A construction no
   written constructor accepts runs one that no source writes, or does not compile: a cut too, never silence.
3. A constructor of a subclass that writes no chaining call runs the constructor of no arguments of its superclass (JLS
   8.8.7), as the language pack places it (`implicitChains`); where the pack settles none, a constructor that may accept
   no arguments has a cut there. A TypeScript constructor runs its superclass's where it, or a function it holds, writes
   `super(...)`.
4. A class that writes no constructor passes the construction on: to the constructor of no arguments in Java (JLS 8.8.9),
   with the same arguments in TypeScript (ECMA-262 15.7.14). Whoever constructs it is a caller of the constructor that
   runs, through any number of such classes.
5. The constants of an enum are its constructions (JLS 8.9.1), each a caller of the constructor its number of arguments
   selects, and lead nowhere.
6. A construction in a file's top-level statements is the file's (ADR-0082).
7. A constructor overrides no other, whatever it is named (JLS 8.8, ECMA-262 15.7.14): the bridge between a member and the
   one of its name above or below never joins two of them, nor a Java private or static method or a `#name`. The language
   pack answers it with the contracts a method implements (`implementedDeclarations`).
8. An edge the index synthesizes and the policy ignores constructs nothing. Every family reads a store's edges through
   one reader that applies the policy (`graph-edges.ts`); a test holds it.
9. ADR-0017 stands for the class: entered because it declares a constructor, it still follows only its whole-type rows. A
   method of the class reaches no construction, unless a constructor calls it.

## Consequences

- `callers` and `impact` of a constructor, and of whatever a constructor calls, list the constructions. They grow by true
  dependents.
- An edge into the constructor is known as the edge into the class is: `resolved` where the index placed it, `typed`
  where the type checker did, `proven` where ye-ast bound it.
- The bodies of a class's field initializers run in a construction too. No port tells an instance field from a static
  one, so whoever constructs the class is not joined through them.

## Not decided here

- Selection by the types of the arguments. The Java receiver reading has it for `super(...)` and `this(...)`; giving it to
  `new X(...)` turns cuts of decision 2 into callers.
