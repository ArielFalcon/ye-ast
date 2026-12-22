# ADR-0168: A mapper method its statement supplies is no unknown implementation, where nothing the repository writes runs with it

- Status: Accepted, 2026-12-22, lead decision under the owner's standing instruction
- Decision source: Owner, 2026-12-22: "Sigue con todo el proceso de mejora incluyendo la optimización de lo que encuentres deficiente" (go on with the whole improvement process, including optimizing whatever you find deficient).
- Related: [ADR-0013](0013-coverage-grows-only-with-evidence.md), [ADR-0044](0044-one-implementation-closure-with-scoped-vetoes.md), [ADR-0070](0070-a-spring-data-repository-call-is-a-proxy-supplied-member-and-a-vocabulary-name-an-on-demand-import-leaves-unsettled-is-read-from-its-package.md) decision 4
- Amends: [ADR-0067](0067-record-and-lombok-members-and-mybatis-statements-are-settled-from-the-snapshot.md) decision 5, [RFC-0013](../rfc/0013-trace-and-patterns.md) R7

**In short:** a call of a MyBatis mapper method whose one statement the snapshot holds no longer carries a `generated implementation` cut, when the sources prove that nothing the repository writes runs with the statement and the trace shows the call's data effect. In every other case the cut stays.

## Context

ADR-0067 places a mapper call as a data effect, and R7 still reported the mapper's method as an implementation nobody knows: 20 cuts of the corpus. The proxy MyBatis makes runs the statement, but it may also run code of the repository, which a trace without the cut would hide:

| What may run with a statement | When it does |
|---|---|
| Interceptors, object factories, language drivers, caches, customizers | Around any statement, once the sources register them |
| A type handler | For a parameter, a column or a property of a type it is registered for |
| Accessors and any member of a class the statement reads, `hashCode` and `equals` included | A property path of the statement, an expression of a dynamic tag, a result gathered in a set |
| Constructors, setters and initializers of a result class | Each row |
| Another statement, at once or through a lazy loader | A result map that names one (`select=`) |
| A provider class | `@SelectProvider` and its siblings |

In the evaluated backend 9 of the 20 methods run such code: they bind or read a Joda `DateTime`, which a type handler of the repository converts, or read a cursor whose getters the repository writes. Dropping all 20 would have made those answers false.

| Option | Verdict |
|---|---|
| Drop the cut of every method with one statement | Rejected: false for 9 of 20 |
| Keep every cut while the repository declares any type handler | Rejected: it discards 10 proofs the sources give |
| Prove it per statement, from the types of the method's values | Taken |

## Decision

1. `ImportOrigins.dispatchTargets` answers `supplied` for a method of an interface that is a mapper (ADR-0067 decision 5) when all of these hold:
   - Exactly one statement of the snapshot is the method's, by annotation or by namespace and id. MyBatis refuses to start with two of one id, so an unread document cannot redefine it.
   - The mapper and the method carry no annotation but the language's, `@Mapper`, one SQL annotation and Spring's stereotypes. A provider, a mapped result, a cache or a transaction annotation keeps the cut.
   - No repository type lies below the mapper, and every other veto of R7 passes: an advice, a function value that may implement a mapper of one method, an unplaced class.
   - The main sources name nothing of MyBatis, or of a library that extends it, but its mapper annotations, `@MapperScan` and its type handler types. Code that configures MyBatis may register anything, a lambda included.
   - The statement and the result maps it reaches name no type handler, no other statement, no language and no parameter map; every result map and fragment is in the snapshot; and no expression calls.
   - Every value is settled: `void`, a primitive or its box, `String`, a decimal, date, time or UUID class of the platform, an array, `Collection`, `List`, `Set` or `Optional` of those with its type argument, or a repository class of decision 2. A collection is settled only while no collection class of the repository writes a method.
   - No type handler of the repository is registered for one of those types. The types of a handler are those `@MappedTypes` lists, else its written type argument; a handler of a type the sources do not settle, or of an open platform type such as `Object`, counts for every statement.
2. A repository class is settled when it, every type above it and every class below it write no instance member of at most one parameter, no instance initializer, no initializer that calls, and no constructor (or one that `@NoArgsConstructor` of Lombok replaces and no result map picks by arguments), and when the types of its fields are settled in turn. Its superclasses are repository classes; an enum and a record are not settled.
3. A trace drops the cut only where it shows what the call does. A declaration answered `supplied` keeps the `generated implementation` cut unless every occurrence that reaches it is a call whose data effect the caller's step carries, at the call's line and column. A root at the mapper's method, a method reference and a receiver the effect reader does not bind keep it.

## Consequences

- Expected families to move: trace cuts (`dispatch` down). Of the 20 cuts of the corpus, 10 go, 9 stay, and one changes its reason to `dispatch not proven`: a mapper with one method, which a function value the sources do not settle may implement.
- A plain Java bean with written accessors keeps its cut. Its getters are code of the repository that runs, and no step shows them.
- Hypothesis, accepted, as for any call into a library: below the statement, the JDBC driver and the data source run nothing the trace owes.

## Not decided here

- Showing the type handler, the accessors or the constructor as steps instead of a cut. The cut that stays names the mapper's annotation as its cause, not the code that may run.
- MyBatis-Plus base mappers and dynamic providers, as in ADR-0067.
