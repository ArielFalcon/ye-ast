# ADR-0166: A Java override is proven through the type arguments its hierarchy states

- Status: Accepted, 2026-12-22, lead decision under the owner's standing instruction of 2026-11-13
- Decision source: Owner, 2026-12-22: "Si encuentras errores de planteamiento en el trabajo definido corrigelo" (if you
  find errors of approach in the defined work, correct them). Owner's standing instruction, 2026-11-13: "No te detengas
  más a preguntarme, escoge tú la opción recomendada" (stop asking me, choose the recommended option yourself).
- Related: [RFC-0043](../rfc/0043-one-typed-expression-reading-settles-java-receivers-and-arguments.md) (overload
  selection); [ADR-0044](0044-java-virtual-dispatch-has-one-owner.md),
  [ADR-0116](0116-a-java-derivation-is-kept-by-the-questions-it-asked-of-a-per-file-index-of-declared-names.md)
- Amends: [ADR-0134](0134-a-java-overload-is-selected-by-the-applicability-the-language-defines-and-kept-as-candidates-where-it-is-not-decidable.md)
  decision 2, only for a parameter that is a type variable of a class: it is undecided where the receiver does not state
  what the variable stands for, and that type otherwise.
  [ADR-0029](0029-lexical-bindings-from-the-typescript-binder.md) decisions 10 and 12, only where they leave the binding
  of a type variable by an implementation unread: the identity of a name keeps its owner, `JavaProject.typeIdentity`.

**In short:** `class ProductServiceImpl extends BaseServiceImpl<Long, Product>` states that `update(E)` is
`update(Product)` in that class, so its own `update(Product)` overrides the inherited one. One module replaces the type
variables of a supertype by the arguments the `extends` and `implements` clauses state, and every reading that asks
whether two methods are one member asks it.

## Context

The readings compared two signatures only when neither held a type variable. A generic base class is the usual shape of
a service or a repository layer, and there the comparison never applied:

| Reading | What it answered for `update(Product)` over `update(E)` |
|---|---|
| Call-site flow (`stagedSelections`) | both bodies, so one publish site disagreed with itself about its event |
| `implementedDeclarations` | `unknown` |
| `dispatchTargets` | "dispatch not proven" |
| Overload selection | undecided, so the receiver stayed unproven |

The language decides the case from text the repository holds: the members of a parameterized type are those of its
declaration with the arguments substituted (JLS 4.5.2, 8.4.8), and a method overrides another when it has its signature,
or the erasure of its signature (JLS 8.4.2, 8.4.8.1).

| Option | Verdict |
|---|---|
| Substitute the arguments the hierarchy states, in one module | Chosen |
| Prefer the nearest declaration of the name and arity | Rejected: `save(Invoice)` beside an inherited `save(Order)` is an overload, and both run |
| Compare declared erasures only | Rejected: it does not prove `update(Product)` over `update(E)`, whose erasure is the bound |

## Decision

1. **One owner.** `src/core/adapters/spring/java-inherited-members.ts` answers what a class type variable stands for in a
   type below the one that declares it, the parameter types a method has as a member of a type, and whether one method
   overrides another as members of a type. No other module of the Java adapters substitutes a repository type's variables
   to compare signatures.
2. **What is substituted.** Each clause between the two types binds the parent's type parameters by position. An argument
   that is a type variable of the type writing the clause is what the clause below bound it to, so renamed, reordered and
   forwarded variables follow the chain. Array dimensions add up.
3. **What proves an override.** As members of the concrete type, the two methods have equal parameter types; or the
   overriding one has the erasure of the inherited one, where a type variable erases to its leftmost bound. Type
   variables of two methods correspond by position when both declare as many and none has a bound (JLS 8.4.4).
4. **What disproves it.** Another count of parameters, a private or a static method, or a position whose two settled
   types cannot be one: different names, or different dimensions.
5. **What stays undecided.** A type variable that nothing states is left as declared, so only its erasure can prove the
   override: under a raw supertype and every generic type above it (JLS 4.8), under a wildcard, and where the strict
   reading does not settle the clause or the argument. Two different type variables, one simple name two files read from
   different unresolved contexts, and a package-access method inherited from another package are undecided too. An
   undecided pair keeps both candidates. The name and the arity alone never remove one.
6. **Consumers.** The call-site flow drops a body that a nearer class overrides. `implementedDeclarations` names the
   generic declaration, and answers `unknown` only when a method of the name above is undecided. The dispatch closure
   accepts the body, read from the concrete class that states the arguments, which may be below the one that declares it.
7. **Overload selection.** A parameter that is a class type variable has the type the receiver states for it: the
   argument of a clause of its hierarchy, or the receiver's own type argument. It stays undecided for a raw receiver, a
   wildcard, and an argument that is itself a type variable of the call's scope, whose bound is not the parameter's type.
8. **The type of a member.** A field, a return type and a generated accessor whose written type is a class type variable,
   or an array of one, has the type the receiver states for it, from the same owner: `item` of `Box<T>` is a `Dog` in
   `DogBox extends Box<Dog>`. Where nothing states it, the bound answers with the mark `atMost`: the static type may be
   any type below the bound, so as an argument it proves that a parameter above the bound applies, and neither identity
   with a parameter nor that a parameter below the bound does not apply.

## Consequences

- The stored slots `java-implemented-declarations` and `java-receiver-sites` take a new version.
- A generic service interface called with its entity binds its method, and dispatch reaches the one body.
- A method with no method of its name above it, in a hierarchy read in full, implements nothing: an established empty
  list, whatever its own parameter types are.
- The owner keeps its answers for its own life and not per project, so a derivation kept by the questions it asked
  (ADR-0116) records every one of them.

## Not decided here

- Overload selection for a receiver that a type variable types (`<T extends OrderPort>`) substitutes nothing. Trace reads
  a method selected through a bound as unproven and drops its declaration (`executed` in `trace-walk.ts`), so selecting
  it would replace one named candidate by every method of the name. It follows when trace keeps the declaration.
- A member type that holds a class type variable inside its type arguments (`List<E> list()`) keeps the variable's bound
  there: only the variable itself and an array of it are substituted.
- The reading that asks whether an interface is functional keeps treating two methods it cannot tell apart as one.
- Route inheritance compares signatures by simple name across hierarchies with gaps (`counterpart`), and the data-effect
  reading substitutes the entity of a Spring Data repository itself. Both keep their own rule.
