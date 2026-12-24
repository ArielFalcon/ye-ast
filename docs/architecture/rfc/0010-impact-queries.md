# RFC-0010: Impact queries

- Status: Draft, 2026-11-01; revised the same day after an independent review, whose eight recommendations the owner
  accepted ("Si")
- Related: [ADR-0006](../adr/0006-qayaba-graph-state-per-run.md), [ADR-0010](../adr/0010-trust-modes.md),
  [ADR-0011](../adr/0011-query-protocol-in-the-mvp.md),
  [ADR-0014](../adr/0014-angular-and-spring-from-own-extractors.md), [ADR-0015](../adr/0015-index-reuse-by-content.md),
  [RFC-0001](0001-architecture-and-layers.md), [RFC-0002](0002-facts-contract.md),
  [RFC-0003](0003-codegraph-integration.md), [RFC-0005](0005-transports.md), [RFC-0006](0006-configuration.md),
  [RFC-0009](0009-extraction-from-qayaba.md)

**In short:** `ImpactQueries` answers, inside one repository, what depends on a change, a symbol or a file: the
symbols that reach it, the entrypoints they serve, the entrypoints the change adds, removes or alters, and how complete
that answer is. A change is two revisions read against their merge base; the walk is inbound, follows an explicit edge
policy, has no default bound, and turns every bound and every blind spot into a cut. Impact across repositories is a
composition in `TopologyQueries` with its own RFC.

## Why

RFC-0001 names the port (`ImpactQueries`: "impact walk, callers, importers with completeness"), RFC-0005 lists
"impact with completeness" and "change scope" among the MCP tools, and ADR-0011 names `impact.callers` as an example
method; no document defined the request, the fact or its completeness. qayaba's consumers of the walk are its
structural signal, blast-radius signal and change scope (qayaba@cfc69e3b
`engine/src/contexts/change-analysis/infrastructure/adapters/`).

## Operations

| Operation | Request | Answer |
|---|---|---|
| `impact.ofChange` | `repo`, `base`, `head` revisions | `Fact<ImpactValue>` seeded from the change |
| `impact.callers` | `repo`, `revision`, symbols (`file`, `symbol`) or line ranges (`file`, `start`, `end`) | `Fact<ImpactValue>` seeded from them |
| `impact.importers` | `repo`, `revision`, files | `Fact<ImportersValue>`: per file, importers, users, and files naming it in an unresolved reference |

Each `ofChange` and `callers` request may carry a `budget`; every request an `AbortSignal`. The CLI prints the fact like
`ye-ast map`, with its exit codes (RFC-0005); `--revision` and `--head` default to `HEAD`, `--repo-id` to the directory
name:

```
ye-ast impact <repo> --base <rev> [--head <rev>] [budget]
ye-ast callers <repo> [--revision <rev>] [budget] <file>:<symbol> | <file>:<start>-<end> ...
ye-ast importers <repo> [--revision <rev>] <file> ...
budget: [--depth <n>] [--hub-fan-in <n>] [--expansions <n>]
```

A budget flag takes a positive integer and has no default. `<start>-<end>` are 1-based, inclusive, `start <= end`;
what follows the last colon and starts with a digit is a range, since no declaration name does. A malformed argument is
a usage error. The protocol and the MCP expose the same names when built (ADR-0011 decision 5). A live working tree
replaces `head` or `revision` under `trusted` only ([Live head](#live-head-slice-3)).

## The change

- The change is `merge-base(base, head)..head`; the fact records the merge base's sha. A `base` branch that moved on
  therefore adds nothing that `head` did not change.
- ye-ast reads it with plumbing and every option pinned, under the export's hardened environment plus an empty user and
  system configuration (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`), so neither the machine nor the
  repository changes the hunks: `git diff-tree -r -p --no-ext-diff --no-textconv --no-renames --text --unified=0
  --no-color --src-prefix=a/ --dst-prefix=b/ <merge-base> <head>`. `--text` defeats a `.gitattributes` that marks a
  source `-diff` or `binary`; an in-scope file git still reports as binary is seeded whole.
- The diff parser's core moves from qayaba (RFC-0009 "Change structure"); `changedElements` stays in qayaba.

### Seeds

| Touched line | Seed |
|---|---|
| inside a symbol | the innermost symbol whose span holds it |
| inside a file's symbols but in none (top-level statements, a package declaration) | the file's top-level symbols |
| a hunk made only of import declarations | the declarations whose own lines write a name the file's imports bind differently at the head than at the base, innermost first, basis `lines` ([ADR-0097](../adr/0097-an-import-change-seeds-the-declarations-that-use-the-names-it-binds.md)); the file's top-level symbols when the names cannot be bounded: an import that binds no listable name (side effect, wildcard, re-export), no name changed, no declaration writing one, a use in a top-level statement, imports whose order has meaning moved, a side the tokens stage did not read |
| in a file with touched lines and no symbol at all | none; a `no-extractor` cut at the file |
| inside a type or a member the index has no node for (a Java record, a constant of an interface, an element of an annotation type) | that declaration, as any other: the reading completes the index with what the sources declare ([ADR-0175](../adr/0175-the-declarations-a-source-writes-are-completed-once-for-every-family.md)) |
| in `templateUrl` or `styleUrl(s)` of a component | that component, read from decorator metadata ([ADR-0014](../adr/0014-angular-and-spring-from-own-extractors.md) decision 2) |
| removed with its symbol | none at `head`: its former callers changed too in a consistent commit and are seeds themselves; a caller left behind shows as an unresolved reference naming it. The same holds for a declaration removed from a symbol that survives (a method of a class): the holder seeds, and every name the removed lines declared, in any hunk, that no added line of the file declares again (a rename loses its name, an edited signature keeps it) also leads an `unresolved-link` cut at the references that still name it |
| in a hunk whose tokens did not change | no seed; one `settled` entry |

### Settled hunks

A changed hunk is compared by tokens (ADR-0043 decision 1): the tokens of its base lines and of its head lines, a token that spans
the hunk's edge counting whole, and a file's import declarations compared as a multiset where the language's profile states
their order carries no meaning. Equal tokens mean the hunk seeds nothing, drops the names its removed lines declared, and is
reported as one `settled` entry — `{basis: "hunk", file, base?, head?, reason: "no-token-change" | "import-order"}` — sorted by
file and position. A file no pack tokenizes, a side that does not parse, a deleted or added file and a binary file keep the line
rules and report nothing. A change whose every hunk settles answers `complete` with no seeds and the settled entries as its
evidence (ADR-0043 decision 5).

`Seed.basis` is `lines`, `top-level` or `resource`, or `requested` for a symbol `impact.callers` was asked for by name.
A requested line range seeds through the rows above, as the added lines of a file, except that a line of the range no
token holds (blank, a comment, a JSDoc) selects nothing, wherever it lies: a range across the gap between two
declarations seeds those two, not the file's top-level symbols. The trivia set comes from the B11 tokens stage of the
read ([ADR-0043](../adr/0043-a-change-seeds-only-where-its-tokens-differ.md) decision 6), not from a per-family reader.
A range whose every line holds no token is not a fault: it selects no declaration and answers `ok` with one `settled`
entry (`{basis: "range", file, start, end, reason: "no-token", candidates}`), the file's candidate declarations as the
fault lists them, and `complete` when every requested range settles and nothing else is requested. Only a range wholly
past the end of its file keeps the `unknown-symbol` fault below. A requested symbol seeds every
seedable node of its file whose dotted path in the file's `contains` tree ends with it at whole names (a bare name at
any depth, `A.m` only an `m` that `A` contains directly), so overloads all seed; where it names no seedable node, it
seeds the fields, properties and enum constants it names, and so does a requested range that lies in such a member's own
lines, on which no seedable declaration starts ([ADR-0176](../adr/0176-a-member-that-holds-a-value-is-asked-by-its-uses.md)); a symbol that is both requested
and inside a requested range is one seed, `requested`.

A deleted component resource is also read through the merge base's decorator metadata. An owner that survives at the
same file and declaration name seeds at its **head** location, even when it now names another resource. A lost owner is
accounted for only when the selected change includes its declaration removal; that removal follows the unresolved-name
rule above, not a fabricated head seed. Every former owner must be accounted for. A same-named component at another path
does not establish identity, and an orphan resource or an owner excluded by `changed` keeps the template's `no-extractor`
cut. The base metadata is read only when the selected change deletes a non-source file.

Removed-declaration cuts list unresolved **candidates**, not proven broken dependencies, and only references of a runtime that may reach the removed declaration's file. They reuse the same exact
external, ambient and reached-settlement proofs as the ordinary walk. A bare import proven to bind another repository
file cannot be attributed to the removed homonym. An unknown binding remains a candidate; a proof for one rooted name or
settled reference never suppresses another reference on the same line. Proofs identify the full graph occurrence
(file, raw line and column, source ID, full name and kind), with unique syntax and graph matches. A bare call proven
to bind a supported simple parameter of the nearest arrow function, function expression, function declaration, method or
constructor excludes a removed homonym in another file only; it does not resolve the callback
target or add a call edge. Missing or ambiguous coordinates leave the candidate. A type settlement retires a cut only
when its uniquely joined target was expanded and its joined source reached by the walk.

### Entrypoints of the change

ye-ast's own extractors run at the merge base as well as at `head`; they need no index. Entrypoints the change adds,
removes or alters (a different name, handler or base path) are reported at depth 0, keyed by kind, name and handler.
A removed route is the change that breaks its consumers.

## The walk

Inbound over `head`'s index; a node is expanded once, so the walk ends on any graph.

### Edge policy

The walk follows an edge only when a row allows it. The table is not part of the producer version: every family of one
build stamps the same producer ([ADR-0024](../adr/0024-one-producer-version-for-every-family.md)), and a future store
of traversal facts records the policy in its own validity key.

| Edge into a reached node | Followed | Why |
|---|---|---|
| `calls`, `instantiates` from a function, method, class or the initializer of a class field | yes | behaviour depends on the target |
| a type of a nominal language ← a place that writes its simple name as the first name of a chain (`X.m()`, `X.VALUE.name()`, `X::m`), read from the sources and bound by the file's scoping ([ADR-0169](../adr/0169-a-qualified-name-is-a-use-of-the-type-it-names.md)) | yes, `reference`, `proven`, from the innermost declaration that writes it, when the type is a seed or is reached whole; a place where the scoping leaves several types is a `hidden-caller` cut | the index ends such a use at the member, or records nothing when no source declares the member |
| a constructor ← a construction of its class (the `instantiates` edge the index ends at the class, or one ye-ast recovered) whose number of arguments that constructor alone accepts, a constructor of a subclass that chains to it, written or not, a construction of a subclass that writes no constructor, or a constant of its enum ([ADR-0168](../adr/0168-a-constructor-is-depended-on-by-whoever-runs-it.md)) | yes, known as the edge into the class is; `proven` for a chaining call; a construction several constructors accept, or none, is a `hidden-caller` cut | the index states no edge into a constructor |
| an unresolved `this.<member>` or `this.<member>.<rest>` inside the class that declares the member | yes | the class's own code uses the member |
| `references` into a function, method, value or class | yes | the source uses it |
| `references` into an interface or type alias (a DTO) | yes; a TypeScript type written as a property's type, which the index places at the property, from the interface, class or type alias that declares the property, read from the sources | a type change breaks its users; qayaba does not follow these. The type that holds the property is reached by its own reference, so its users follow, not only its subtypes (ADR-0017) |
| `references` into a constant, read by a language pack from the sources (`Type.C`, `pkg.Type.C`, a static import, an inherited name, `value.C` on a settled receiver; [ADR-0083](../adr/0083-the-reads-of-a-java-constant-are-read-from-the-sources.md)) | yes, `proven` at confidence 1, from the declaration that holds code and writes the read (a method, a field's initializer, the type for a static initializer), else the innermost one the index places around the read | the index keeps a cross-file read of a Java constant as a reference to its type and loses the member; the type reached through the constant still follows only the row below |
| `references` into an element of an annotation type, read by a language pack from an annotation that states it, `value` for a lone argument ([ADR-0175](../adr/0175-the-declarations-a-source-writes-are-completed-once-for-every-family.md)) | yes, `proven`, from the annotated declaration; a `hidden-caller` cut toward each candidate where several types carry the name | the index records nothing for the arguments of an annotation |
| a field, a property or an enum constant a request names ← every place that reads or writes it, read by its language pack from the sources and the templates of its component ([ADR-0176](../adr/0176-a-member-that-holds-a-value-is-asked-by-its-uses.md)) | yes, `reference`, `proven`, from the innermost declaration that writes it, with `via.writes` for the lines that give it a value; a place on a receiver nothing types is a `hidden-caller` cut, and a declared `node_modules` types it as it does a call ([ADR-0177](../adr/0177-the-members-a-snapshot-names-are-bound-in-the-pass-that-binds-its-calls.md)); its type does not follow | the index records few reads of a member. A member a change touches or a walk reaches stands for its type and opens nothing |
| a method ← a call its component's own template makes | yes, when a request names the method: `call`, `proven`, at the template's lines, on the class that holds it | the index does not read templates |
| a method ← a call a template makes on a value of its class ([ADR-0177](../adr/0177-the-members-a-snapshot-names-are-bound-in-the-pass-that-binds-its-calls.md)) | yes, for every method the walk of `callers` or `impact` passes: `call`, `typed`, or `proven` where the relations prove it, at the template's lines, from the component; a call on a value nothing types is a `hidden-caller` cut | a template runs the method as the class would |
| `extends`, `implements` into a class or interface | yes | a subtype depends on its supertype |
| interface method → implementation method of the same name, derived by ye-ast from `implements`/`extends` | yes, both ways | dispatch at run time; codegraph's `interface-impl` bridges are not used, since they stop silently after 40 per class-supertype pair (`bundle:resolution/callback-synthesizer.js:24,1131`) |
| a reached method → its type, at the same depth | yes; from that type only `extends`/`implements` and `uses-component`/`uses-directive`/`uses-pipe` | routes, components and class-level listeners name the class, not the method; [ADR-0017](../adr/0017-owner-of-a-member-expands-only-whole-type-edges.md) keeps the class and stops it expanding into whoever injects or imports it; the type of a method reached by dispatch up from an implementation follows no subtype ([ADR-0092](../adr/0092-a-type-reached-by-dispatch-up-from-an-implementation-follows-no-subtype.md)) |
| `imports` into a file node | no; `imports` into a symbol: yes when the importing file's top-level code uses it | a file node leads nowhere |
| a TypeScript use, read from the sources, written in a statement outside every declaration of its file (`bootstrap(AppModule)`; [ADR-0082](../adr/0082-a-use-in-a-files-top-level-statements-names-the-file-as-its-dependent.md)) | to the file, `reference`, `proven`, at the lines of the use; an export statement that only re-exposes the name (`export { X }`, `export default X`) is none | the file's top-level code is what writes the use. A file whose places that write the name are all settled has no top-level declaration standing in for its code; one with a place whose binding is unknown keeps the row above. The file leads nowhere: it reaches no entrypoint, counts no fan-in and holds no cut of the declarations it contains |
| an injectable class with no caller → its importers' top-level code | yes | injection without a static call (qayaba `codegraph-store-reader.mjs:248`) |
| `injects`, `uses-component`, `uses-directive`, `uses-pipe` between two classes or components, read by ye-ast from the Angular sources ([RFC-0007](0007-extension-model.md) rows A2 and A4) | yes, confidence 1 | the source injects or renders the target; the relation is read from the code, not guessed |
| `navigates` | no | a router link is navigation, not dependence; a call the index resolved into one (`this.router.navigate(...)`) is read as the unresolved reference it was, so its name can still be a cut |
| codegraph's heuristic `angular-template` and `angular-event` edges | no | ADR-0014 decision 1; rows A4 and A2 bring ye-ast's own |
| any edge from a test file | no | tests are not callers; the declared scope says so |
| an edge whose name, read at its position as a plain chain (`X`, `ts.X`, `pkg.a.X`) ending in the target's name, is rooted at a package import or a name only the language's libraries declare | no | codegraph matches `ts.X`, `new pkg.X()`, a call of a name imported from `node:fs` and a value imported from a package to a repository declaration of the same last name; the file's own import proves the name is not that declaration. A root that is unbound, shadowed, bound to the repository, or a chain through a call keeps the edge, with no cut: nothing contradicts it. Only the edges a walk reads are checked, and the walk runs again when one is dropped |
| `calls`, `instantiates` of a TypeScript source the type checker binds over a host-declared build output, at a `sha` snapshot ([ADR-0037](../adr/0037-host-declared-build-outputs.md) decision 10) | yes, `typed` at confidence 1 when it binds the edge's own target; moved, `typed`, to another repository declaration it binds; no dependence when it binds a library's or the language's own declaration | the checker reads the declarations the host's install produced, so its binding is the one the compiler makes; a call it leaves unbound is settled by the next row |
| `calls`, `instantiates` of a TypeScript source into a member of a class or interface, made on a value receiver (a parameter, a variable, `this.f`, a call result or another expression; [ADR-0029](../adr/0029-lexical-bindings-from-the-typescript-binder.md) decision 11) | yes, `proven` at confidence 1 at the declaration the base binding binds the call to ([ADR-0041](../adr/0041-one-call-reconciliation-for-every-family.md) U3b): the member a member proof names, or the method the class the proof names (a field's or an `inject()` local's origin, the receiver's one store or declared annotation) declares nearest, its own or a type's above it, where that type is a class, a component or an interface (every kind `isOwnerKind` admits); a structural language's type whose overload set has one body binds that body, and no signature is selected from arguments without a declared build output (RFC-0024, Resolved question 1); an edge the index matched to a homonym or to a method of a class above that one moves there; `proven` where that type declares several members of the name and binds none of them; otherwise a `name-match` at 0.3 | codegraph matches such a call by name (`this.route.snapshot.paramMap.get` to the only `get` of the repository), and its own labels do not tell a typed resolution from a guess. The proofs are the member proof at the call and, for an immediate receiver (`this.f.m`, `v.m`), a field's or an `inject()` local's origin, or the receiver's one store or declared annotation: dependence is the binding the language makes at compile time ([ADR-0036](../adr/0036-dependence-is-the-compile-time-binding.md)) |
| an edge whose name is a root spelled alone (`x`) that an import binds, when the module statements and the graph's `imports` edge at the binding join it to another declaration than the edge's target | to the joined declaration instead | codegraph links a use of an imported constant to a same-named function elsewhere; the binding proves which declaration the name is. A binding the join does not prove, or a longer chain (`x.m`, whose member the binding does not name), keeps the edge as the graph wrote it, with no cut. The walk also reads, for each symbol it reaches, the edges of the files that import it whose bare name the join binds to it |
| an edge whose name is a root spelled alone (`X`) whose binding names its declaration and the file that declares it (a Java type by its scoping), when the edge reaches another file | to that declaration when the graph places it at that containment path, otherwise no | codegraph gives a Java record no node and matches a use of it to the constructor of a homonym record in another package; the scoping proves which type the name is. An edge into the declaring file keeps its target |
| a Java `references` edge into a declaration its place cannot name ([ADR-0180](../adr/0180-a-reference-reaches-only-what-its-place-may-name.md)): a package segment or a type into a method, a configuration key into a method | to the declaration the root proves (a constructor's type), otherwise no, with no cut | codegraph matches a reference by its spelling; Java names a method only in a call or a method reference, so the place itself proves the name is another thing |
| an edge whose name is a root spelled alone (`x`) in a value position that a simple parameter of the nearest function, method or constructor binds, with no class, namespace or rebinding of the name between them | no | codegraph links a call of a parameter to a repository declaration of the same name; the parameter's value is whatever the callers pass, so the edge names no declaration. A local variable, a destructured binding, a type position or a use inside a class keeps the edge: its value may come from the declaration |
| a call the source writes that the index records nothing of (a recovered call, [ADR-0041](../adr/0041-one-call-reconciliation-for-every-family.md) decision 8), into a reached declaration it is looked up by: its own name, an import alias in the importing file, a class's name for `new`, Java `super` in a direct subclass's file and `this` in the class's own file | yes, `proven` at the call's line when the base binding reaches the declaration (for `new C()`, the class `C`); Java chaining by the constructor `receiverMethods` names at the call's arity | codegraph records no call of some initializers (a `signalStore(...)` whose methods hold a member call broken across lines) and none of Java constructor chaining |
| an unresolved `this.f.m` in the class that declares the field `f`, or `l.m` in the declaration that takes an `inject()` local `l` at a site the extractor certifies, into what the base binding binds it to | yes, `proven`, at the declaration the class the field's or the local's origin holds declares nearest, or each one that class declares of the name | the index types neither a field nor a local; the call stays an unresolved reference, so its cut is unchanged (ADR-0041 open question 7) |
| a Java `calls` edge whose place the receiver reading settles to another method than the edge's target | to that method instead, `proven` | codegraph matches a Java call by name; the declared receiver's type names the one method the language binds (ADR-0044 decision 1), and the same base binding settles the edge, so a nominal receiver's dependence is that type's declaration (RFC-0024 U2) |
| a Java `calls` edge whose place the receiver reading settles to no method ([ADR-0170](../adr/0170-an-index-call-edge-is-resolved-only-where-something-besides-its-name-ties-it-to-its-target.md)) | yes, `resolved`, when the reading's candidates or the type the sources state for the receiver hold the target; `name-match` when nothing but the name ties them; no when the receiver's type is proven and the call can run no member of the type that holds the target, every type above and below it read, and when the receiver's type lies outside the repository, with a `name-only` cut where the target may run under it | the index matches a call by its name; `vets.findAll()`, inherited from a library, is no call of another class's `findAll` |
| containment | no | structure, not dependence |

Edges ye-ast derives (interface bridges, Java declaration-to-type references, and the Angular injection and template relations of rows A2 and A4) enter through one port of
inbound edges that codegraph's edges also feed, so a new row never changes the walk.

Exact member evidence uses the same `MemberUseOrigin` value for a direct fixed field, a supported constant local,
and an inline Angular `inject(Class).method()` call. The TypeScript adapter owns syntax, import/token binding and
source-visible stability checks. The application uniquely joins owner, receiver, own concrete method and full
occurrence to the graph. The domain excludes only the corresponding candidate; the actual method must be expanded
before its occurrence can settle. The per-query index stores one actual target per occurrence and a set of expanded
anchors, rather than one proof per homonym/site combination.

A component's template call `field.member(...)` is the same value with `template` set
([ADR-0025](../adr/0025-template-member-calls-join-as-component-calls.md)). The template reader names the call only when
Angular's binder binds `field` to the component, not to a template local (`@let`, `@for`, `#ref`, `let-`); the
TypeScript adapter proves it like a class's own `this.field.member()` call, and also requires an `inject()` origin. The
template's own writes (`field = x`, `field.member = x`, `field[key] = x`, at any depth) and the fields it hands to
anything but a member access, call or test of them are risks of its component, placed like the class's own; a template
that does not parse makes every field of its component unsafe. The application joins it without a graph
reference: the component is the caller, at the relation confidence, and `via.resource` names the template file when it
is not the component's own. It settles no reference, because a template holds none.

When the native member channel is present, including an empty array, it alone authorizes member settlements.
Existing field-origin edges remain potential impact paths, but cannot settle a reference or exclude another target.
Local origins may also carry source-certified direct call sites for an unambiguous constant binding within its owner
and block. These sites add potential callers without settling references or excluding candidates, even when exact
member proof is unavailable. Older injected readers that omit the channel retain the legacy behavior. These optional
metadata values do not change the graph schema; the public fact gains only the optional `via.substitutes` of a qualified
proof and the optional `via.resource` of a template proof.

New proofs require a fully staged, unfiltered source selection and successful parsing. Proofs sit only in sources of
the Angular project's own manifest; every other TypeScript source (another project, a nested non-Angular package, a
file no manifest holds) contributes its writes and providers as evidence. Test files are no evidence, by the same
predicate that keeps them out of the walk. Each risk keeps what it can reach, and a proof consults only the risks that
reach its receiver and member:

- A write, `++`/`--`, `delete`, destructuring target or reflective mutation (`Object.assign`, `Object.defineProperty`,
  `Reflect.set`, …) reaches the members of the object it is made on: `this` names the enclosing class, `this.f` the class
  the field's fixed origin holds, `X.prototype` the class `X` names. A fresh object or array literal, a platform
  collection (`new Uint8Array(n)`, `Array.from(…)`; never a `Proxy`), a platform global (`window`, `document`) and a
  platform class prototype (`Element.prototype`) reach no class of the repository. A write whose key the syntax shows is
  a number (a numeric literal, arithmetic, `Math.*()`, or a local typed or initialized so) replaces no method.
- An object the syntax does not place (a parameter, a call result, a local that is not a fresh value) reaches the named
  member on every class, or, when no member is named, every class its file names by import or declaration, and every
  class whose instance some source passes on: a field read, an `inject()` result, a typed constructor parameter, or a
  readable field read through another object, used as anything but a member access, call or test of it.
- A provider reaches only the class it provides. A `useClass` or `useExisting` that names a repository class admits the
  proof with `ImpactedSymbol.via.substitutes`, which names the substitute and the provider's site and which excludes no
  other target; any other substitution refuses the provided class. A token the reader cannot tell apart from a class, and
  a provider object it cannot read, reach every class their file names.
- A member a subclass declares or assigns makes that member unsafe on every class above it, followed through its own
  hierarchy. When a base on that chain cannot be placed, the member name is unsafe on every class. When a constructor
  above a class may return another object, that class proves none of its members.
- A file an `angular.json` `fileReplacements` entry replaces may be another file in some build, so every class it exports,
  through its re-exports too, proves none of its members.
- A field is judged by what its uses do: a write, `++`/`--`, `delete` or a redeclaration makes it unsafe; a read, a
  value passed on or an optional call leaves it as its declaration fixed it. A call `this.f.m()` is a use of the owner in
  an instance method, constructor or accessor, in a closure an instance field initializer creates (`computed`,
  `effect`, …), and directly in an instance field initializer that follows the declaration of `f`; a static member, a
  static block or a decorator does not run on the instance.

Only a mutation API used as a value, an unreadable source or an unreadable `angular.json` has no bound; then nothing is
proven. Shadowing, escape of
the receiver's own instance and unsupported syntax still withhold proof per receiver.
A constructor with an explicit value-return cannot establish exclusive instance identity; returns in nested
functions do not invalidate the enclosing constructor. Potential local call sites require lexical binding evidence
independently of project-wide member stability and refuse dynamic binding constructs such as direct eval/with.
The checks do not simulate runtime DI configuration. Missing evidence remains a cut.

### Confidence and fan-in

Each reached symbol carries the widest-path confidence: the strongest weakest edge over all paths, with a heuristic
edge without a score and a name match counted 0.3 ([RFC-0003](0003-codegraph-integration.md) stage 2; without a depth
bound this is a plain max-min search). `via.derivation` says who established the dependence that reached the symbol:
ye-ast's own source proof (`proven`), the index through a binding or a structure ye-ast accepts (`resolved`), or the
index by a name alone (`name-match`), which may be no dependence at all. Each carries its `fanIn`, so a renderer can rank or collapse hubs without the fact cutting
them.

### Entrypoint join

One owner function joins a graph node to ye-ast's facts, used by entrypoints, derived edges, call sites and seeds: same
file, the fact's line inside the node's span, same simple name. codegraph's qualified names (`pkg::Owner::method`) and
overloads never decide it. A reached handler or component names its entrypoint; a reached handler of an entrypoint the
extractor reported `unknown` is reported by its location. A reached guard names every UI route that declares it (its
own `canMatch`, `canActivate` or `canLoad`, which the route extractor already carries to the routes beneath): a guard
records no line, and as a top-level declaration it is unique by name in its file, so it joins by file and name.
For a request through a wrapper, the request site is the first call supplying a path parameter, so `impact` and `trace`
name that caller's line.

### Bounds

No bound has a default. Each is an optional `budget` field; each yields the cut [RFC-0002](0002-facts-contract.md)
names: `depth` (cut `depth`, at the open frontier), `hubFanIn` (cut `hub`, at the hubs), `expansions` (cut
`caller-budget`, at the open frontier). qayaba's measured values (RFC-0003 "Walk policy") are qayaba's own budget
during parity. A rendering budget cuts what is shown, never the fact.

## The fact

```ts
interface ImpactValue {
  mergeBase?: string;                       // ofChange only
  seeds: Seed[];
  changedEntrypoints?: ChangedEntrypoint[]; // ofChange only
  changedContracts?: ChangedContract[];     // ofChange only, when not empty
  changedPaths?: ChangedPath[];             // ofChange only
  testDependents?: "excluded";              // when the answer walked for dependents
  symbols: ImpactedSymbol[];
  entrypoints: ReachedEntrypoint[];
}

interface Seed { file: string; symbol: string; line: number; endLine?: number; signature?: string; basis: "lines" | "top-level" | "resource" | "requested" }

interface ChangedEntrypoint { change: "added" | "removed" | "altered"; kind: Entrypoint["kind"]; name: string; handler: Handler }

interface ChangedContract {
  change: "added" | "removed" | "altered"; method: HttpMethod; path: string; operationId?: string;
  document: string; line: number; parts?: ("request" | "response")[]; // parts: altered only
}

interface ImpactedSymbol {
  file: string; symbol: string; kind: string; line: number; endLine?: number; signature?: string;
  depth: number; confidence: number; fanIn: number;
  /** The dependence on the surest path; lines are its places inside this symbol's file. `asked`: it is a use of what was asked (ADR-0179). */
  via?: Dependence & { asked?: true };
  /** The other places where this symbol uses what was asked (ADR-0178). */
  also?: readonly (Dependence & { confidence: number })[];
}

interface Dependence {
  file: string; symbol: string; lines?: readonly number[];
  basis: "call" | "reference" | "contains" | "dispatch" | "relation" | "import"; derivation?: "proven" | "typed" | "resolved" | "name-match";
}

interface ReachedEntrypoint {
  kind: Entrypoint["kind"]; name?: string; handler: Handler;
  depth: number; confidence: number; seeds: number[];
}
```

`changedPaths` is the change the answer read: one row per changed path of the selection, sorted by path, with what the
answer did with it: `walked` (its declarations, resources or modules started the walk), `settled` (every hunk changed no
token), `test`, `outside-scope` (code in a language no extractor reads), or `not-read` (documentation, data, or a deleted
file that declared no name). A deleted path carries `deleted`, and a walked one the names its removed lines declared and
no added line declares again (`removed`), the names a removal cuts the answer for. A path that is not a row was not part
of the change the answer read. `testDependents: "excluded"` states the rule every walk applies: a JVM or TypeScript test
file is never a dependent, so none is listed; `importers` lists the files that name a file, tests included.

`changedContracts` are the operations of the contract documents (RFC-0007 row S5) the change added, removed or altered,
told apart by document, verb and path. An operation is altered when the data of its request or response differs between
the merge base and the head, `parts` naming which; it is reported only when the change touched its document or a file
its references reach. It says the operation's wire contract changed, not which consumer reads the changed data: calling
an operation never proves reading a field. A touched reference the snapshot cannot follow is an `unresolved-link` cut at
`<document>:<operation line> <ref>`, and a touched document the parser rejects a `no-extractor` cut at it. An altered
or removed operation carries `handlers`: the handlers of the routes of its verb, overriding its `operationId`, whose evidence holds its place, at head for an
altered one and at the merge base for a removed one (the routes its contract join made); a workspace answer seeds its
consumers from them (RFC-0011). Schema 0.14.0 adds the field, 0.15.0 `handlers`.

`endLine` is the declaration's last line and is present only when the declaration spans more than one line, the
convention `Evidence` already follows. An entry of `kind` `file` is a file whose top-level statements use the symbol it
was reached through (ADR-0082): `symbol` is the name the index gives the file's node, `line` and `endLine` the file's span,
and it is not a declaration a `callers` target can name. `via.lines` are the places inside the reached symbol's own file where it
depends on the symbol that reached it with that basis and derivation, in line order: a symbol that calls another three
times is three places to change. A symbol that uses a declaration of the question in any other place states it in `also`, so
between the two **every** use of what was asked is listed ([ADR-0178](../adr/0178-a-dependent-states-every-place-it-uses-what-was-asked.md)).
`via.asked` is present when `via` itself is such a use, of a seed or of a method dispatch stands for it: a symbol with neither
`via.asked` nor `also` depends on what was asked only through others or through its type
([ADR-0179](../adr/0179-a-walk-answers-with-the-direct-uses-first-and-counts-what-depends-on-them-in-both-modes.md)).
`signature` is the declaration's header on one line, on a seed, on a reached symbol and on the handler of an entrypoint
the change reaches, adds or alters (ADR-0164, RFC-0041 §3.10); absent when no reader produced one, and on the handler
of a removed entrypoint.
`via.basis` says what the dependence is — `call` when a call or an instantiation is among the merged edges, `reference`
when it only names the symbol, and `contains`, `dispatch`, `relation` or `import` for the structural dependences the walk
follows — so a place with no line is never silent.

`ImportersValue` (`impact.importers`), per requested file in path order, each list sorted and repo-relative, the file
itself never listed:

```ts
interface ImportersValue { files: ImportedFile[] }

interface ImportedFile {
  file: string;
  importers: string[];        // files with an `imports` edge into the file or a symbol it declares, tests included
  users: string[];            // files that use them, tests included: an edge the edge policy reads as a use, or a relation read from the sources (ADR-0167)
  places?: { readonly file: string; readonly line: number }[]; // distinct recorded relationship places, sorted by file then line; absent when none
  unresolvedNamers: string[]; // files of a runtime that may reach the file (never Java for TypeScript nor the reverse) with an unresolved reference naming the file's stem or a symbol it declares, or whose only edges into it are name matches (ADR-0036)
}
```

`importers` and `users` are reported information, not walk edges, so tests count and every edge kind that writes a use
does (an `imports` edge, a decorator), whatever the kinds of its ends. What an edge is and what it reaches is read by the
policy of the walk ([ADR-0167](../adr/0167-importers-reads-the-edges-by-the-shared-policy-and-adds-what-the-sources-write.md)):
the edges codegraph synthesizes for a template or an interface bridge and `navigates` make no user, a heuristic edge no
proof settles is a name match, and an edge whose name is rooted outside the repository, or that an import moves to a
declaration of another file, makes no user of the file the graph matched (`EdgeTargets`). The injections and template uses
of rows A2 and A4 make users, at the place that writes them: a template's own file for a template use. So does every
type name a Java source writes, with or without an import, and a name the sources leave open makes a namer of the files
that declare one of its candidates. A name matches when the reference's name or its tail is a declared name, or the reference's name holds the file's
stem. The snapshot, `inputs.content` and `inputs.config` are `head`'s sha, the in-scope files of the revision and the
requested targets (sorted) with the budget.

`ReachedEntrypoint.seeds` indexes the top-level `seeds` array; `ImpactedSymbol` carries none, because nothing consumes
it and it outweighed the rest of the answer. Order: symbols by depth, file, line, symbol; entrypoints by kind,
name, handler; seeds by file, line, symbol. `name` is absent for a reached entrypoint the extractor reported `unknown`.
A reached `ui-route` also carries `declaredAt`: the place its route entry was read at (the first evidence of its complete finding). Other kinds carry no `declaredAt`.
The snapshot is `head`'s sha; `inputs.content` covers both trees' in-scope files and `inputs.config` the budget.

### Completeness

`complete` only when the frontier emptied and nothing that could add a caller was unseen. Otherwise `partial`, one cut
per cause:

| Cause | Cut |
|---|---|
| a budget stopped the walk | `depth`, `hub` or `caller-budget` |
| a non-test unresolved reference whose name tail and kind match a walked symbol of a file its own runtime may reach (a Java reference never names a TypeScript declaration nor the reverse; a file no language predicate classifies, a configuration file among them, stays reachable), or a file that loads modules by a computed name | `unresolved-link`, at those references (a loader: its file, then the call); the count per symbol is kept. A load whose specifier a TypeScript reader read as a string literal names its module like a static import and raises no cut; a place the reader saw some load compute keeps it, and a language with no reader keeps it as before |
| a recovered call nothing binds that is attributed to a walked declaration: a bare call naming it in its own file, or a member call whose receiver a proof types with several candidates at that type (Java chaining overloads at one arity); a member call on a receiver no proof types is never a cut | `unresolved-link`, at the declaration, followed by each call's `file:line callee` |
| an Angular injection or template use the relation reader named but could not place (`unknown`), in a file the walk reached or in a template a reached component names | `unresolved-link`, at that file, led by it and followed by each `file:line reason` |
| a Java type target (a `class`, `interface` or `enum` declaration; an annotation type arrives as `interface`, a record as `class`) whose language pack declares the type references absent (`relations`): no stage reads what names the type, so its dependents are unknown rather than none | `unresolved-link`, reason `relation-unread`, sub-reason `capability-absent`, at the declaration (`file::name`), reached by its `callers-of` anchor (RFC-0027 U0). A method or a TypeScript type is never cut by this row |
| a changed file with no symbol; a staged file the index did not hold or could not parse (`IndexSummary.filesNotIndexed`, limited to the paths the head export wrote) | `no-extractor` |
| a changed `.html`/`.htm` that no component names through `templateUrl` | `no-extractor`, at that file |
| a changed or walked file outside the declared scope, or left out of the export | `no-extractor` or `not-exported` |

`unknown` when no answer is possible: the index cannot be built or opened (`index-unavailable`) or the diff cannot be
read (`source-unreadable`); an unresolvable revision is a typed fault, as for `map`. A symbol `impact.callers` was asked
for that names no node at the revision, or a line range wholly past the end of its file, is the typed fault
`unknown-symbol`, listing every such entry (`{file, symbol}` or `{file, start, end}`) with the dotted containment
paths of the declarations of its file a request may name (sorted, once each, empty when the file declares none or is not indexed), so the caller sees
what it could have asked for; the CLI exits as
for an unresolvable revision. A range whose lines hold no token does not fault: it answers `ok` with a `settled` entry
(`no-token`), as [Seeds](#seeds) states. A requested line range in a file that is not a covered source (a test, an uncovered
language, a template no component names) is a `no-extractor` cut at that file, never an empty answer.

RFC-0027 U2 resolves declaration paths and range candidates from BaseReading's shared declaration model, including
B1 declarations missing from the index. A syntax-only selected root is retained and yields a `no-symbols` cut until
its traversal stage is supported (U4/U5); it never becomes a complete empty result. Indexed roots keep their existing
identities and binding chain.

`impact.importers` is `complete` unless a cut applies: a requested file outside the declared scope or that the index
holds no node of (`no-extractor`, with no entry for it), a file that loads modules by a computed name outside the tests
(`unresolved-link`, and a load the reader read with a string-literal specifier is no cut, as for impact), a literal
specifier no resolution settles that may name the file ([ADR-0167](../adr/0167-importers-reads-the-edges-by-the-shared-policy-and-adds-what-the-sources-write.md) decision 11), a staged file
the index did not hold (`no-extractor`), an export cut, or, while a Java source does not parse, a source that writes the
name of a type of the asked file and is no user of it (`relation-unread`). `unresolvedNamers` are reported in
the value, not cut. Not yet read by `users`: references from files outside the declared scope. An Angular impact whose relations
were all read carries no cut for them. Measured on one Angular store, about 15 % of the project's method names
collide with an unresolved reference outside test files, so `unresolved-link` cuts will be frequent; they stay, since dropping them gives false `complete` facts, and receiver scoping waits for measurements.

## Reuse and freshness

| What | Keyed by | Served from cache |
|---|---|---|
| the index | the staged content digest plus engine versions ([ADR-0015](../adr/0015-index-reuse-by-content.md)) | always; immutable |
| per-index tables: entrypoint join, unresolved references by name tail, fan-in, derived bridges | the index key plus the map's inputs | always; immutable |
| a fact at a sha | its `inputs` | yes, unless a deadline cut it; never an `unknown(index-unavailable)` |
| a fact on a live tree | `stateId` | never; the mirror is refreshed on every query ([Live head](#live-head-slice-3)); its inputs record the index origin. What it reads from the capture is retained by the capture's listing ([ADR-0030](../adr/0030-live-captures-use-the-snapshot-data-cache.md)) |
| a moved `base` | resolved to a sha on every call | the `head` index is reused; only the seeds are recomputed |

No closure or reverse adjacency is precomputed: codegraph indexes edges by target and kind, and a walk is cheap
(about 10 ms unbounded on 18,004 nodes); the build is the cost, which the content key removes.

## Placement

| Piece | Where |
|---|---|
| diff parser core, seeds, `BlastRadius` | `core/domain/change/` |
| edge policy, walk, cuts, entrypoint join | `core/application/impact/` and `core/domain/impact/` (the policy table and the join are pure) |
| inbound edges port; codegraph's feed | `core/ports/`; the codegraph adapter |
| derived interface bridges | `core/application/impact/`, over `implements`/`extends` edges and symbol names |
| `git diff-tree` | `core/adapters/git/` behind `Vcs` |
| content-keyed store | the per-user index cache behind the `IndexCache` port ([ADR-0015](../adr/0015-index-reuse-by-content.md)); `SnapshotAdmin` later |
| `ye-ast impact` | `cli`, wired in `composition` |

## Live head (slice 3)

A `live` snapshot is the working tree of a `trusted` repository. One rule governs it: a live fact describes bytes
ye-ast copied and hashed, and the graph it reads is the graph of those same bytes. The engine never walks the
repository.

**Request.** The four read operations (`entrypoints.map`, `impact.ofChange`, `impact.callers`,
`impact.importers`) take an explicit `live` selector instead of a revision. For `ofChange`, `live` replaces `head`;
`base` stays required. The CLI flag is `--live`; passing it together with `--head` or `--revision` is a usage error.
The MCP tools take a boolean `live` with the same exclusion. A revision named `live` is never special, because it
can be a branch name. Under `untrusted`, `live` is refused before anything is read with a typed fault,
`live-requires-trusted`, that names `ye-ast init --trust trusted`: the CLI exits 1, as for any typed fault
(RFC-0005), and the MCP tool answers `isError`. The fixed layer stays at a sha. `ye-ast serve` keeps refusing
`trusted` in this slice: its host builds every snapshot, and `SnapshotAdmin` does not exist yet (RFC-0005 "First
index"). A repository whose object format is not SHA-1 is refused with a typed fault in this slice, since the blob
ids below are computed in process.

**The live listing and `stateId`.**

- **The paths.** git enumerates them with `ls-files -z --cached --others --exclude-standard`, so the repository's
  `.gitignore` files apply (ADR-0010 decision 3). Its local `info/exclude` applies too, by this design's choice: it
  is the user's own declaration and already holds ye-ast's folders.
  - git runs with the user's configuration, like `resolveCommit` (which keeps `safe.directory`), plus
    `-c core.excludesFile=/dev/null -c core.attributesFile=/dev/null -c core.fsmonitor=false` and
    `GIT_OPTIONAL_LOCKS=0`. An empty configuration would not be enough: both files have built-in defaults under
    `$XDG_CONFIG_HOME/git/`. With these settings no global ignore narrows the listing, ye-ast never writes the
    user's index, and git starts no program named in configuration.
  - The declared scope filters the listing, as it filters an export. `declaredScope` gains `ignored: "git"` on
    live facts: completeness is relative to what git ignores, since an ignored in-scope file is neither listed nor
    cut (RFC-0002 rule 4). It is a minor schema change.
- **The content.** ye-ast reads it itself; git never does, because `diff-files` and `status` re-hash files through
  clean filters defined in configuration.
  - Each listed path is checked with `lstat`.
  - A regular file keeps its recorded blob id when its size, nanosecond mtime, nanosecond ctime and inode match the
    mirror's manifest.
    Otherwise it is copied into the mirror and its git blob id is computed in process over the copied bytes, so the
    listing and the mirror agree by construction.
  - A symbolic link, a submodule, an unsafe path or a collision is a skipped entry with the export's own reason
    (`symlink`, `submodule`, `unsafe-path`, `collision`; `vcs.port.ts:11-14`), which the map reports as a
    `not-exported` cut, exactly as at a sha. ADR-0010 decision 3 permits following links inside the root; this
    slice follows none, so both snapshot kinds read one rule.
  - A special file is a skipped entry too. A tracked path missing on disk is a deletion.
- **`stateId`.** It is the digest of `contentFingerprint` over the live listing, the function a sha's
  `inputs.content` uses (RFC-0002 rule 5).
  - On a clean tree without conversion attributes, `stateId` equals HEAD's content digest, and the live `value`
    equals the sha `value` byte for byte. That equality is an acceptance test.
  - A fact over a change digests both sides, as `ofChange` already does (`impact-queries.ts:144`): the merge base's
    content and the `stateId`.
  - An edit that keeps a file's size and nanosecond mtime is seen by ye-ast, since the kernel moves the file's ctime
    on every write and no user tool can set it back (`cp -p`, `rsync -t`, `tar x` and `utimes` set mtime alone), and
    a replaced file has another inode. What remains is the clock of the file system: two writes of the same size
    inside one ctime tick are one stat to every stat-based check, and a file system that keeps no status-change time
    gives ctime no more than mtime does. The engine's `sync` has its own size and
    millisecond mtime check (codegraph 1.6.2 `extraction/index.js:3183-3200`), but it reads the index tree, where
    every changed path is a fresh copy with a new mtime. The fact never claims more freshness than the index holds.
    The retained snapshot data of a live capture ([ADR-0030](../adr/0030-live-captures-use-the-snapshot-data-cache.md))
    rests on the same assumption and adds no other: its key is the manifest's blob ids.

**The change.** The change is `merge-base(base, HEAD)` against the live listing: staged, unstaged and untracked
files all count. A moved HEAD is just a new merge base.

- The changed paths are those whose blob id differs between the merge base's `ls-tree` and the live listing, leaving out
  `.gitignore` and the root `codegraph.json`, which the mirror records but does not hold.
- ye-ast exports the merge base's version of those paths (a second export of that commit with a plan that writes
  only them) and copies their live version from the mirror (`LiveMirror.materialize`) into two scratch directories. It diffs them with `git diff --no-index` and RFC-0010's pinned options, run outside
  any repository with the empty configuration plus `-c core.attributesFile=/dev/null`, so no attribute, filter,
  textconv or diff setting applies. Exit 1 means the trees differ and is not a fault; any other non-zero exit is
  `git-failed`.
- An untracked file is an added file, and a removed file is a deletion. Renames are a deletion plus an addition, as
  at a sha.
- Changed entrypoints compare the merge base's map with the map extracted from the mirror. The merge base's sources,
  findings, relations and module dependencies are prepared as a commit's are at a sha and share their cache entry
  ([ADR-0030](../adr/0030-live-captures-use-the-snapshot-data-cache.md) decision 6); the changed paths and the
  diff are computed on every call.

**The universe.** The files an index holds are `isWritten` (the map scope plus JSON module resources) for every
family at a sha and on the live tree, so a snapshot yields one kept index whichever family asked first. Importers also
stage test sources and keep their own index when the repository holds any. A family that must not report facts about a
JSON resource filters at query time. The mirror records the universe's version (`WRITTEN_UNIVERSE_VERSION`) beside
`STAGING_RULES_VERSION` in its state file. Under a host-set `ExportBudget.maxBytes`, JSON module resources count toward
the bytes written, so a `caller-budget` cut on callers, outline or trace can stop at an earlier file than it did when
those families exported the map scope alone.

**The mirror.**

- **What it is.** A persistent copy of the in-scope live listing plus its codegraph store, at
  `<repo>/.ye-ast-graph/live/<digest of the declared scope>/` (RFC-0006 `store`; `ye-ast init` already excludes
  the folder). The store is the mirror root's `.ye-ast-graph/` (`CODEGRAPH_DIR`).
- **What it copies.** The copy applies `stageSnapshot`'s drops: engine entries (`.git`, `.codegraph`, `.ye-ast`,
  `.ye-ast-graph`) at every depth, every `.gitignore`, and the root `codegraph.json`. The listing and the
  fingerprint still record those files, as an export does. So repository content cannot configure the engine or
  hide a file from it.
- **Copies, not hard links.** Files are copied (a copy-on-write clone where the volume supports it), never
  hard-linked: an editor that writes in place would otherwise change bytes behind the manifest during a read.
- **Who reads it.** Extractors, the walk and codegraph read the mirror, never the repository. That removes four
  things codegraph would do on the repository itself (codegraph 1.6.2 `extraction/index.js:398-452`,
  `:1443-1495`, `:1562-1585`, `:2297`): read its `codegraph.json`, follow links that point out of the root,
  rediscover the outer `.git`, and index ignored files. The child runs with `GIT_CEILING_DIRECTORIES` set to the
  mirror's parent, as the full build already does (`codegraph.adapter.ts:152`).
- **Refusals.** A `.ye-ast-graph` that is a symbolic link is refused, and so is a mirror directory that is not
  private to the account. That is the rule of the index cache (`privateToOwner`).
- **The state file.** It lives beside the lock, at `live/<scope digest>.state.json`, not inside the mirror: a full build
  deletes the engine's store, and `discard` removes the mirror and the state but never the lock. It records:
  - the codegraph version, the range of `SUPPORTED_STORE` as one string and `STAGING_RULES_VERSION`;
  - the manifest (path, size, mtime, ctime, inode, blob id) and the skipped entries;
  - the files the store does not hold;
  - the `stateId` of the last full build (empty while none has completed) and the current `stateId`;
  - `pending`: the mirror paths the store may not reflect yet.
- **Version mismatch.** A version mismatch or an unreadable state file discards the mirror and rebuilds it in full. A
  store the engine cannot update (`sync` fails for any reason but an abort) is rebuilt in full over the same files.
  Nothing is repaired.
- **The first build.** It is an `indexAll`, because `sync` never advances `getIndexBuildInfo`
  (`index.js:655-664`). Only a query that reads the store builds it; `map` copies files only.
- **Retention.** Each distinct declared scope keeps its own mirror, and a live query sweeps the others once its answer is
  built and its lock released, when a signal calls for it: the first answer of a process for the repository, or a refresh
  that created, discarded or fully built a mirror (RFC-0040 L2). The policy is a typed value the core decides and a host may override through
  composition, never a flag: the scope being answered plus the two most recently used (`keepScopes: 3`), a mirror nobody
  used for more than 14 days (`unusedForMs`), and 512 MiB of logical bytes for the whole `live/` tree (`maxBytes`), each
  scope measured from its state's manifest plus its store's own entries. Last use is the state file's modification time,
  which every successful refresh moves with `utimes`, without changing the state's shape or forcing a rebuild after an
  upgrade. Eviction order: a mirror built by other engines, then one unused past the bound, then the count, then the byte
  cap in least-recently-used order. The scope being answered and a mirror whose lock a live pid holds are never
  discarded, so the cap is best effort and a single mirror over it stays; a state file with no directory, a directory
  with no state and a leftover temporary file are debris and go as well. The sweep is `readdir` and `stat` plus each
  state file's own bytes, never a mirrored file's content, and a sweep that cannot read or remove a mirror leaves it in
  place: it never fails a query and never changes a fact. ADR-0027's retention of kept indexes is a different
  store; [RFC-0006](0006-configuration.md) carries this policy in its `store` row.

**One live query.** A live query holds ye-ast's lock for its refresh and its pin, then derives its answer from the pinned
capture after releasing it ([ADR-0144](../adr/0144-the-mirror-lock-covers-the-refresh-and-the-pin-and-a-live-query-derives-from-the-pinned-capture.md)).

1. **The lock.** It lives beside the mirror, at `live/<scope digest>.lock`, so a rebuild that discards the mirror
   never discards it. It is an exclusive create with the pid, stale only when that pid is dead, the primitive
   codegraph uses (`utils.js:269-330`). A query that finds the lock held waits for it within its deadline. Holding
   it through the refresh and the pin means no query ever reads a mirror whose sources and store are mid-update;
   releasing it before the derivation lets live queries on one mirror overlap everything but their refreshes.
2. **The changed paths.** It lists the tree and compares the listing with the manifest. Added, modified and deleted
   paths all count. When none changed and `pending` is empty, it skips steps 3 to 5: `sync` without paths is a full
   reconcile (`index.js:841`). A query that reads no store (`map`) stops after copying: it adds the changed paths to
   `pending` and leaves the engine alone, so the next query that reads the store syncs them.
3. **`pending`.** It writes the new manifest and the changed paths, with the paths still pending, to the state file as
   `pending`. `pending` says what the store must index again, not what the mirror must copy again: the manifest is
   written after the copy, so a path whose entry is current is not copied twice, however many queries that read no
   store run before the next one that does. The next query that reads the store stages every pending path into the
   index tree and syncs it.
4. **The update.** It copies or deletes those paths in the mirror and runs `sync({ paths })` with all of them,
   deletions included, in the child started with `--liftoff-only`. `sync` removes only the tracked paths it is
   handed (`extraction/index.js:3119-3160`). It then recomputes the files the store does not hold, with the full
   build's `unindexedFiles` (`codegraph.adapter.ts:128`), plus `sync`'s `failedFilePaths`. That summary covers the
   whole mirror, so the answer cuts only a path the live export staged: each of those is a `no-extractor` cut, as
   after a full build.
5. **Commit.** It writes `state.json` with the new manifest, the files not held, the `stateId` and a new store
   generation ([ADR-0125](../adr/0125-a-live-store-is-read-into-a-graph-image-named-by-its-committed-store-generation.md)).
6. **The pin.** It opens the store at the committed generation as an image read in full, loads the sources and HEAD,
   then releases the lock. The answer is built from that pinned capture alone: nothing it derives opens the store or
   reads the mirror's files, so a later sync by another process cannot change it. Mirror bytes an answer needs beyond
   its sources (the live side of an of-change diff) are copied with their blob ids checked against the pinned export;
   a file that moved answers `unknown` with `source-unreadable`. A capture over several repositories pins each under
   its own lock, one at a time.
7. **The sweep.** Once the answer is built and the lock released, it sweeps the mirrors of other scopes as
   "Retention" describes, when the staleness check has run and a signal named there calls for it.

A refresh cut by the deadline or an interruption, or a lock still held when it arrives, answers `unknown` with reason
`index-unavailable`; the fact has no field for the cause, so none is recorded. The next refresh resumes from `pending`.
The snapshot of such a fact names HEAD and a `stateId` that is the digest of `[head]`, since no state was read. A
family whose answer has no `unknown` form, `map`, answers an `aborted` fault.

**Index origin.** A live fact that read the store carries `inputs.origin`: `{ kind: "full" }` when the
current `stateId` equals the last full build's, otherwise `{ kind: "sync", base: <the last full build's stateId> }`
(ADR-0015 decision 3). A live `map` reads no store and carries none.

**Staleness.** After the answer is built, the query takes the listing again and compares each path's size and
modification time, status-change time and inode with the manifest (`LiveMirror.changedSince`), reading no content. If any differs, the request's
`onStale` is called with the `stateId` the answer reflects and the changed paths; the transport says the answer is stale
as a response-level sibling of the fact — under `live` beside it on the CLI's stdout, and beside the fact in the MCP's
`structuredContent` and `_meta` (RFC-0002 rule 8; RFC-0005 "Live freshness"). The state the tree is in now is not
named, since only hashing the changed files would tell. The fact itself is unchanged.

**No live fact cache; retained snapshot data.** A live fact is built afresh on every call. What a live query reads from
the reconciled capture (sources, findings, relations, module dependencies) comes from the snapshot data cache
([ADR-0030](../adr/0030-live-captures-use-the-snapshot-data-cache.md), amending ADR-0020 decision 6). The lock, the
fresh listing, the reconcile, and the staleness re-list still run on every call, and the retention sweep on the signals "Retention" names; the cache is
consulted after the reconcile and keyed by the repository, scope, trust and the capture's whole listing (blob ids,
`written` flags, skipped entries), never by HEAD. A file whose stat moved but whose bytes did not keeps its blob id and so
its key; an edit changes a blob and misses. The assumption stays the mirror's own, stated in "The mirror" above: the
coarse clock of the file system, which can leave two same-size writes inside one ctime tick as one stat.
The merge base of a live change query is a commit and takes the key of a commit at that scope and trust (the written
files' paths and blobs, [ADR-0031](../adr/0031-snapshot-data-is-keyed-by-the-written-files.md)), so its entry is shared
with a change query at any commit whose written files are equal and survives an edit of the working tree.

**The `sync` parity test** (ADR-0015 decision 4).

- **The gate test.** A fixture repository: a full build, then the change shapes below, then `sync` through the
  mirror, compared with a fresh full build of the same content. The comparison takes every field the code graph port
  exposes, so a field a reader starts to use is compared without editing the test, and ignores ids and row order:
  - symbols, keyed by path and qualified name;
  - edges, keyed by path and symbol at both ends, `resolvedFrom` included;
  - unresolved references with their candidates;
  - the files the store does not hold.

  The change shapes:
  - add, modify and delete a file;
  - rename a symbol used elsewhere;
  - add a definition that a previously unresolved reference in an unchanged file now names;
  - remove a definition from a surviving file whose callers stay;
  - change only an Angular `templateUrl` file, adding a router link or a child component;
  - change the class whose call a router resolver retypes into `navigates`, and the routes a navigation reaches;
  - move HEAD.

  A `sync` that took a file the engine does not parse names it in `filesUnparsed`; for that shape the comparison
  leaves out synthesized edges, which the engine derives from that file only through the component that declares it,
  and requires the path to be named.

  The two definition shapes are the risky class. No index difference turns a fact `partial`, so a difference is
  either a missing caller (a falsely `complete` fact) or an extra one.
- **The measurement.** On one large Java repository and one large Angular repository, replay the last 20
  first-parent commits through the mirror and compare each step with a full build. The run is recorded in ADR-0015,
  like its determinism check.
- **What the result decides.**
  - **Equality** on every shape and every step, on what facts read (the edge kinds the walk follows), lets live facts
    use `sync`, and lets the owner decide whether `sha` facts may read `sync`-derived indexes. The one difference
    found, the edges synthesized from a template a `sync` took alone, is named by the adapter: the live mirror records
    those paths until its next full build, and a query that reads synthesized edges (`importers`, whose namers count
    them) builds the store in full first, while every other query keeps the synced store (ADR-0015).
  - **Any difference** refuses `sync` for live facts as well: each new `stateId` rebuilds the mirror's store in
    full until the engine is fixed, and the difference is recorded. This is stricter than ADR-0015 decision 3, which
    allowed `sync`-derived live facts before the test existed.

  The gate test pins the result, so an engine upgrade that changes it fails the gate.

**First live index.** The first live query that finds no usable mirror builds it under the lock.

- The CLI has no deadline and builds it in the foreground.
- `ye-ast mcp` under `trusted` also starts the build in the background at launch. A live query meanwhile waits for the
  lock within its deadline and then answers `unknown` with `index-unavailable`.
- `ye-ast map --live` needs no index: it reads the mirror's files and carries no `inputs.origin`. It still takes the lock
  to refresh the mirror and read its sources, so it waits while a build holds it. The `value` of a live map equals the sha map's entrypoints; the nested facts carry
  the live snapshot and scope, so the whole `value` does not equal byte for byte.
- `ye-ast init` does not build it (RFC-0005 "First index" is revised).
- **Deferred optimisation.** When the clean tree's content key is already in the per-user index cache, the first
  mirror's store could be seeded from that cached index. That is left for when first-build latency is measured.

**Placement.**

| Piece | Where |
|---|---|
| Live export from a state, changed paths, live declared scope | `core/domain/snapshot/` (pure) |
| `stateId` (the digest of the live export's `contentFingerprint`), the refresh, staleness | `core/application/live/` |
| Working-tree port (enumerate, `lstat`, confined copy) | `core/ports/working-tree.port.ts`; adapters in `core/adapters/git/` (enumeration) and `core/adapters/fs/` (stat and copy) |
| Mirror store (lock, state file, copy, stat-only staleness, delete) | `core/ports/live-mirror.port.ts`; adapter in `core/adapters/fs/` |
| `sync` | `CodeGraph.sync(root, paths, signal)` on the code-graph port; the child beside `index-snapshot.child.ts` |
| `diff --no-index` over two scratch trees | `VcsChanges` gains it; adapter in `core/adapters/git/` |
| Refresh and the live branch of each query | `core/application/live/` and the existing query use cases |

## Slices

| Slice | Delivers | Accepted by |
|---|---|---|
| 1 | `impact.ofChange` through `ye-ast impact`: the pinned diff against the merge base, seeds, changed entrypoints, the edge policy with derived bridges, widest-path confidence, fan-in, the entrypoint join, every cut above | a fixture per seed rule, edge row and cut; byte-identical output on two runs; containment parity with qayaba's reader, except the expansion through the type that declares a reached member, which [ADR-0017](../adr/0017-owner-of-a-member-expands-only-whole-type-edges.md) supersedes: on a real repository, everything qayaba's reader reaches under qayaba's budget is reached under the same budget, each extra node traces to a row, and a node qayaba reaches only by expanding an owner reached through a member may be absent |
| 2 | `impact.callers`, `impact.importers`; content-keyed index reuse with its determinism test | fixtures; importers contain qayaba's `importersOf` |
| 3 | protocol and MCP methods; a live `head` under `trusted` with the `sync` parity test | RFC-0005's first protocol slice; ADR-0015 decision 4 |
| 4 | Angular templates (A4) and injection (A2) as derived edges. Delivered early, with slice 1: the relations enter the walk through the inbound-edges port, `.html` templates join the map's export and digest, and the A2/A4 cut narrows to relations the reader reported `unknown` and is an `unresolved-link` cut: the walk could not follow a relation, which is not a file in a language with no extractor | RFC-0007 rows A4 and A2 |

Deferred until the base is measured: receiver or import scoping of `unresolved-link`; a cut for name-matched edges
that point at the wrong target; indexing the merge base; Spring Data derived queries, AOP, `List<Bean>` injection,
`@Qualifier`, reflection; references through chained calls.

## Across repositories

Out of `ImpactQueries`: a composition in `TopologyQueries` (RFC-0001), over links from a call site in one repository
to an entrypoint in another, upstream (who calls what changed) and downstream (what an event a change publishes
reaches). Its facts carry one section per repository and the workspace's list of snapshots. RFC-0011 designs it; this
RFC's per-repository pieces (changed entrypoints, `impact.callers` by line range, the join) are what it composes.

## Decisions

The owner accepted the recommendations below on 2026-11-01: first "apply the 4 you recommend", then "Si" to the
review's eight.

| # | Question | Decision |
|---|---|---|
| 1 | Two revisions or diff text? | Two revisions; ye-ast reads git |
| 2 | Index the merge base for removed symbols? | Not now; the merge base is extracted (no index) for changed entrypoints |
| 3 | Ship Angular impact before A2 and A4? | Yes, with their `no-extractor` cut; A4 and A2 follow (slice 4) |
| 4 | RFC-0003's walk values as defaults? | No; optional budgets only |
| 5 | Parity: equality or containment? | Containment, with the edge-policy table |
| 6 | codegraph's heuristic synthesized edges? | Template and event edges excluded; interface bridges derived by ye-ast |
| 7 | Test files? | Not callers; stated in the declared scope |
| 8 | Two-dot diff or merge base? | Merge base |
| 9 | A live working tree as `head`? | Later slice, `trusted` only |
| 10 | Index cache key? | Staged content ([ADR-0015](../adr/0015-index-reuse-by-content.md)) |
| 11 | Live facts on a `sync`-derived index? | Allowed with the origin in `inputs`; `sync` parity test brought forward (ADR-0015) |
| 12 | Cross-repo envelope? | Per-repository sections plus a snapshot list, settled in RFC-0011 |

Slice 3's design ([Live head](#live-head-slice-3)) was crossed from three independent plans on 2026-11-01 and
corrected by two independent reviews the same day; the owner asked for it ("hazlo como recomiendas").

### Java declaration-to-type references (RFC-0027 U8)

The Java language pack contributes written type references to the same retained B4 extraction as framework relations.
Fields, parameter and return types, constructions and annotations resolve through the existing Java type resolver and
the read's held project. A proven reference reaches the declaring class, interface or enum with its occurrence line.
Unresolved type occurrences use the existing name-based reverse frontier, so an unrelated unknown name does not make
the answer partial. Unread sources and an incomplete source universe retain uncertainty; the absent-stage cut is
removed only for the registered Java reader. No dispatch selection changes. B4 remains a whole-snapshot slot: a changed
source invalidates the stage, while a repeated snapshot reuses its retained output.

The same reader relates each read of a constant (the index's kind `constant`, a `static final` field of a class, an enum
or a record) to the constant, from the declaration that writes the read (ADR-0083). Where the sources do not show which
field the name denotes (a supertype outside them, a static import that may obscure the type, a receiver whose type is
inferred or a call's result, a `case` label), it reports an unresolved use of the constant's name, which a reached
constant pairs with as a `name-only` cut at the place. A type an annotation's argument writes by its simple name
(`@Mark(Store.CACHE)`) is also a reference of the annotated declaration's type, since the index records nothing there.


### Written declaration references

A syntax-only declaration target reads its first reverse callers through the shared binder and `intoDeclarations`.
Later hops use the existing indexed walk; the first hop obeys the same depth, fan-in and expansion bounds. Written Java
method/constructor references use `basis: reference` and prove a dependency without proving execution.
