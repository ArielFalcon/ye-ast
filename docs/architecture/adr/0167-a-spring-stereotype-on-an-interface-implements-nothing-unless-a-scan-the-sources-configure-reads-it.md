# ADR-0167: A Spring stereotype on an interface implements nothing, unless a scan the sources configure reads it

- Status: Accepted, 2026-12-22, lead decision under the owner's standing instruction
- Decision source: Owner, 2026-12-22: "Sigue con todo el proceso de mejora incluyendo la optimización de lo que encuentres deficiente" (go on with the whole improvement process, including optimizing whatever you find deficient).
- Related: [ADR-0013](0013-coverage-grows-only-with-evidence.md), [ADR-0044](0044-one-implementation-closure-with-scoped-vetoes.md) decision 5
- Amends: [RFC-0013](../rfc/0013-trace-and-patterns.md) R7

**In short:** `@Service`, `@Component`, `@Repository` or `@Configuration` of Spring on an interface no longer hides its implementation from a trace. The veto stays where the sources configure a scan that may implement the interface.

## Context

R7 refuses to name the body of a call when its interface carries any annotation but the language's own, since a generator or a proxy may implement it. A repository that writes `@Service` on an ordinary interface with one implementation therefore got a `generated implementation` cut for every method of it. Measured on the corpus: 9 trace cuts, on two interfaces (`JwtService`, `UserRepository`), each with one implementing class. R7 had left stereotypes out for want of measured gain; this is the measurement.

Spring's component scan registers concrete classes, and abstract ones only for `@Lookup` methods, which carry an annotation of their own (`ClassPathScanningCandidateComponentProvider.isCandidateComponent`). A stereotype becomes a generator only when something else reads it. What can, and what the reading does with it:

| Door | Reading |
|---|---|
| `@MapperScan(annotationClass = S.class)`, or a `@MapperScan` whose packages hold the interface | Read. The veto stays unless every package is a literal name that leaves the interface out, or the marker is a type the interface does not carry |
| `@MapperScan` without packages, with `basePackageClasses`, a placeholder or a pattern; `@MapperScans`; a `MapperScan` of another library | Not evaluated: the veto stays |
| `MapperScannerConfigurer`, `ClassPathMapperScanner`, `MapperFactoryBean`, a class using `ClassPathScanningCandidateComponentProvider` or `ClassPathBeanDefinitionScanner`, the `mybatis-spring` XML namespace | Seen by name in a Java source or in XML under a module's main sources and resources: every stereotype keeps its veto |
| XML configuration under `src/main/webapp` | Not read: its presence keeps every stereotype's veto |
| A proxy made by `java.lang.reflect.Proxy` and its siblings | Seen by R7's own veto, which is repository-wide |
| Spring Data (`@RepositoryDefinition`, `Repository`), Feign, HTTP exchanges, messaging gateways | They implement only an interface that carries their own annotation or supertype, on the type or its methods: each keeps its own veto |
| A bytecode library that builds the proxy (`ProxyFactory`, CGLIB, Byte Buddy), or a scanner inside a dependency | Not seen, as for an interface with no annotation: the stereotype adds no signal of it |

## Decision

1. An annotation on an interface that resolves by qualified name to one of the stereotypes component scanning registers (`SCANNED_STEREOTYPES`) is no `generated implementation` veto, unless a door of the table may read it. A repository's own annotation of the same simple name, an unsettled name, an annotation on a method and an annotation on a class keep R7's rule.
2. Every other veto keeps its effect: an advice, a function value, a supertype outside the repository, an unplaced class.
3. The call-site flow reads the same rule, so it marks a selection proven exactly where a trace follows it.

## Consequences

- Expected families to move: trace cuts (`dispatch` down) and trace steps (the implementations and what they call).
- The XML under a module's main sources and resources reaches the Java language pack as context.

## Not decided here

- An unannotated interface below a `@MapperScan` package that a class of the repository also implements: R7 names the class, as before.
