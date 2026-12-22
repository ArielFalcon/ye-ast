# ADR-0167: `importers` reads the edges by the shared policy and adds what the sources write

- Status: Accepted, 2026-12-22, owner.
- Decision source: Owner, 2026-12-22: "las mejoras y correcciones hechas no deben ser parches puntuales, sino la corrección
  robusta del problema raíz" (improvements and corrections must not be spot patches but the robust correction of the root
  problem) and "Sigue con todo el proceso de mejora" (continue with the whole improvement process).
- Related: [ADR-0014](0014-angular-and-spring-from-own-extractors.md) decision 1,
  [ADR-0036](0036-dependence-is-the-compile-time-binding.md), [ADR-0041](0041-one-call-reconciliation-for-every-family.md) U5,
  [RFC-0010](../rfc/0010-impact-queries.md).
- Amends RFC-0010 ("the policy table does not apply" to `users`), RFC-0020 (an unsupported reference with a literal
  specifier) and RFC-0044 rule Q (`LOADER_WRITTEN`).

## Context

`importers` answered from the index's edges and the module statements. `callers` and `impact` read the same edges through
one policy (`edge-policy.ts`) and add what ye-ast reads of the sources itself (`RelationExtraction`). `importers` did
neither, so it stated as uses the edges the policy discards, and omitted the uses only the sources state. In eight sample
repositories, 18 of 320 answers listed a false user: an interface as a user of its implementation, or a component whose
element stands in an HTML comment. 25 omitted a Java file that uses the asked one, nearly all because it writes the type
without an import (its own package, a class literal in an annotation, a type-parameter bound) or because the index holds
no node of the type (a record). A lazy page imported through a barrel had no importer: 4 answers of one repository.

One reference module traversal did not follow marked every TypeScript answer of three repositories `partial`, though its
specifier was a literal: `import("i18n/en.json")`, whose bound dropped `.json` and so held the directory `i18n/en/`;
`require("../services/x.json")`, unfollowed because another file writes the ambient `declare const require: any` of the
Angular CLI; `require("pkg")` of a configuration file.

## Decision

1. **One reading of an edge.** An edge the policy ignores (`isIgnoredEdge`) and a `navigates` edge make no user. An edge
   whose derivation the policy calls a name match (`followedEdge`) makes an unresolved namer, never a user.
2. **The relations of the sources are uses.** An injection or a template use makes its class's file a user, at the place
   that writes it. `advised-by` makes none: the pointcut selects a method that writes nothing of the aspect.
3. **An unread template keeps the index's guess as a guess.** Where the relations leave a component's own file with an
   unread relation, its synthesized template edges make a namer instead of nothing.
4. **A type name the sources write is a use, imported or not.** Every type name of a Java source the type placer binds
   (`javaTypeReferences`, `resolveTypeName`) makes its file a user of the declaring file: an annotation and its arguments,
   a bound, a type argument, `throws`, `permits`, an array, a record component, an annotation of a parameter or of a
   package. Text in a comment is none. An annotation of a package is a relation whose source is the package's name.
5. **A name in a type's header is read in the scope around the type.** The scope of an inherited member is the body of the
   class, and a record's component list (JLS 6.3), so a supertype outside the sources leaves no name of the `extends`,
   `implements` and `permits` clauses, the type parameters or the annotations of the type open.
6. **A name the sources leave open is a namer of what it may be.** An unplaced name whose candidates include a declaration of
   the file makes an unresolved namer; one without candidates names nothing of the repository.
7. **An unread Java source hides only what is written.** While a source does not parse, the relations place nothing. A
   hidden use then stands in a source that writes the name of a type of the asked file, so the answer is cut at each such
   source that is no user, and at none otherwise. A JVM source no pack reads keeps its own cut.
8. **TypeScript statements without an import clause are module statements.** `/// <reference path>` and the augmentation of a
   module (`declare module "./x"` in a module file) are type-only dependencies on the file they name.
9. **A runtime or type reference is followed to what it takes, as a static import is.** The module reader states the
   exports the code takes by name from a dynamic import or an import type (a member of the awaited module, a destructuring,
   a variable or a `then` parameter that holds it, the type's qualifier) and follows each through re-exports to the file
   that declares it (`ModuleDependency.takes`). That file lists the reference as it lists one of its own module.
10. **A module handed on whole proves no use behind it.** Where the code passes the module on or reads a computed member, it
    makes an unresolved namer of every file the module re-exports, and still an importer of the module it names. A module
    only loaded takes nothing.
11. **A literal specifier reaches only what it names.** A reference that is not followed is cut for the one file its literal
    may name (`stem`), and for none where no listed path can be it or it names a package; only a computed specifier reaches
    every file. In `importers`, one that leads to a file is an unresolved namer of it. A mapping of a complete configuration
    bounds a specifier as its text does when it leads to one place; one that leads to several keeps every file in reach.
12. **A `.json` specifier names that file.** Its extension is part of the name: no resolution adds one or replaces it.
13. **Only a source that writes the global replaces the loader.** An assignment of `require` or of a member of that name, a
    property or a string of that name and a top-level declaration of a script do; an ambient declaration, a type member, a
    parameter and a declaration in a module's scope do not. `createRequire(import.meta.url)`, or over `__filename`, is the
    loader of its file. Over another place it is not, and what its literals name stays unknown.

## Consequences

- A test that only requests a route of a controller by its URL is a namer of the controller's file, not a user.
- `callers` and `impact` read the same relations, so decision 5 also proves dependents they cut before.
- A file that binds a `require` of its own is cut for what its literals name from that file, though the function may read
  them from another place; the engine does not see that case unless the file calls `createRequire`.
- `outline` lists the statements of decision 8 among a file's imports.
- `callers`, `impact` and `importers` agree on what an edge is; a correction of the policy reaches the three.
