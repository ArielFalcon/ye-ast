import type { RootOrigin } from "../domain/impact/edge-policy.ts";
import type { SymbolRef } from "../domain/relations/relation.ts";
import type { ImportOrigin } from "../domain/relations/resolved-reference.ts";
import type { CAPABILITY_ABSENT, CutCause, DispatchUnknownReason, Finding } from "../domain/shared/fact.ts";
import type { DerivedFacts } from "./derived-facts.port.ts";
import type { SourceFile } from "./entrypoint-extractor.port.ts";
import type { LibraryReading } from "./library-signatures.port.ts";
import type { ParseHold } from "./parse-holds.port.ts";
import type { MemberPlaces } from "./type-bindings.port.ts";

/** One place a file uses a name, as the index reports it: repository-relative and 1-based. */
export interface ImportOriginSite {
  file: string;
  line: number;
  /** 1-based UTF-16 column, normalized from the graph. */
  column?: number;
  /** Full graph spelling and kind, for validating the exact occurrence. */
  fullName?: string;
  kind?: string;
  /** The identifier the name is rooted at: `a.b()` is rooted at `a`, and `this.svc.get` at `this`. */
  name: string;
}

/** A place the index resolved a name to a declaration, where it writes the edge: repository-relative and 1-based. */
export interface ResolvedNameSite {
  file: string;
  line: number;
  /** 1-based UTF-16 column: the callee's start for a call, the `new` keyword for an instantiation, the name otherwise. */
  column: number;
  kind: string;
  /** The name of the declaration the edge reaches. */
  name: string;
}

/** A member, by the lines of its declaration and its name; `rendered` when some template names a member so. */
export interface ValueMemberSite {
  file: string;
  startLine: number;
  endLine: number;
  name: string;
  rendered?: true;
}

/**
 * A place that uses a member, `column` 1-based; `writes` when it gives the member a value, `called` when it calls what the
 * member holds. `through`: the field of `this` the member is read on, where the sources do not type that field.
 * `component`: the one whose template the place is in.
 */
export interface MemberUse {
  file: string;
  line: number;
  column: number;
  writes?: true;
  called?: true;
  through?: string;
  component?: SymbolRef;
}

/** `enclosed`: the language lets only the code of its own file name the member. */
export type MemberUses = { kind: "uses"; uses: readonly MemberUse[]; open: readonly MemberUse[]; enclosed?: true } | { kind: "unknown"; reason?: typeof CAPABILITY_ABSENT };

/**
 * Where the names a file uses come from, read from the file's own imports. Declared by its consumer,
 * `core/application/impact`: a reference whose rooted name is imported from outside the repository cannot name the
 * declaration a cut attributes to it, so the cut is false and stops being emitted (`RFC-0016` gap A).
 *
 * It is a different proof from type resolution and needs no type root: it reads the specifiers the file already writes
 * and the module configuration the snapshot already carries.
 */
export interface ImportOrigins {
  /**
   * One entry per site, in the order received. `unknown` when the file declares the name itself, when the specifier
   * resolves nowhere, or when nothing binds it and no library declares it: an import or a repository global a local
   * declaration may shadow proves nothing, and a hidden dependence is worse than a false cut.
   *
   * `ambient` is the second proof of an external target (`RFC-0016` S10): nothing binds the name here, the language's own
   * libraries declare it, and the snapshot declares no global of that name. `this-member` is a bare call written on
   * `this` inside a class member, which names that class's member.
   */
  origins(sites: readonly ImportOriginSite[], signal?: AbortSignal): Promise<readonly (Finding<ImportOrigin> & { occurrence?: true })[]>;
  /**
   * One entry per site, in the order received: where the name the syntax spells at the site is rooted, as `origins`
   * answers for that root. Complete only when the site holds a chain of plain names (`a`, `a.b.c`) that ends
   * in the site's `name`; a computed chain (`f().b`, `this.b`, `a[b]`), another name or a file that does not parse is
   * `unknown`. `bare` marks a site that spells its root alone (`a`), so a binding of the root is the binding of the name;
   * such a root in a value position that, by the file's own scoping (ADR-0029), binds a parameter of a function around
   * it with no default, rest or destructuring, never declared again, is `local-parameter`. `pastRoot` marks a call that
   * reads past its root (`readsPastRoot`: `a.b.c()`), whose root proves where the chain starts and not what the call runs.
   * `names` states, of a `references` site and even where its root is `unknown`, what its syntax lets it name, in a
   * language that keeps the names of types, packages and methods apart; absent where the site may name a method.
   */
  rootOrigins(sites: readonly ResolvedNameSite[], signal?: AbortSignal): Promise<readonly RootOrigin[]>;
  /**
   * One entry per site, in the order received: what binds, at the site's own place, the name the expression written
   * there is rooted at (`ts` for `ts.Expression` placed at either name, `f` for `f(x).g`, `Set` for `new Set(a).add(k)`).
   * A value name is bound by the file's own scoping (ADR-0029); a type name by the type scopes around it, then the file's
   * imports and top-level declarations; `super` by the root of its class's `extends` expression. The first name of a
   * qualified name a type query reads (`typeof a.b`) is bound to its import only where the file declares that name nowhere
   * else, and a namespace member written as a type names the type its module exports where no value goes by that name.
   * `unknown` when the place spells another name, the name is dynamic, or nothing proves a binding.
   */
  rootBindings(sites: readonly UseSite[], signal?: AbortSignal): Promise<readonly RootBinding[]>;
  /**
   * One entry per site, in the order received: the library or package type the annotation written at the site states,
   * its first name spelled as `spelled` (a primitive keyword, `Array` for an array type, or a type name). A keyword is
   * its library type (`string` is `String`); a name the type scopes and the file leave unbound is a global of the
   * language's libraries, and an import of a package the repository depends on is that package's export by its exported
   * name. `unknown` when the repository declares the type (save a `nominal` class, below), the name binds nothing (generated code), the package is one
   * the repository declares itself, or an in-scope repository type extends or implements the same type, so a value of
   * it may run repository code; every site is `unknown` when some heritage reaches no repository class, interface or type
   * literal and no library or package type (ADR-0029 decision 9). A repository class is `nominal` only under that same
   * heritage proof, when its one declaration itself declares a `private`, `protected` or `#` instance member; one it
   * inherits proves nothing, since siblings below the declaring class fit too (ADR-0029 decision 11).
   */
  declaredTypes(sites: readonly UseSite[], signal?: AbortSignal): Promise<readonly DeclaredType[]>;
  /**
   * One entry per site, in the order received: every method body a call to the body-less method declared at the site
   * runs, read from the sources' declared hierarchy (RFC-0013 R7). `unknown` when a value the sources do not place may
   * run another body: the language types structurally (TypeScript), a supertype or a class chain the strict reading
   * does not settle, an anonymous or local class, a lambda where the owner is functional, a generator or a proxy that may
   * implement the owner, or a class that inherits the method from outside the repository.
   */
  advice?(sites: readonly AdvisedSite[], signal?: AbortSignal): Promise<readonly AdviceAt[]>;
  dispatchTargets(sites: readonly DispatchSite[], signal?: AbortSignal): Promise<readonly DispatchTargets[]>;
  /**
   * One entry per site, in the order received: the method a member call names by the type the sources declare its
   * receiver to hold (RFC-0013 R3, R5), the declaration a call on a value of that type is resolved to at compile time,
   * below which dispatch decides the body. The type is a repository type stated by the receiver's parameter, local or
   * field, or the declared return type of the repository method a receiver call names in the same way (`f().m()`).
   * `unproven` when a value or declared repository receiver has no settled member: an unread hierarchy, an unsettled
   * signature of the call's arity, varargs, an inaccessible private or an `Object` method. Such an index target cannot
   * prove a step, and its `candidates` name the declarations of the call's arity the type offers where the reading read
   * the whole hierarchy. `unknown` when this reader does not establish a receiver obligation, including TypeScript sites.
   * Runtime body selection remains the separate `dispatchTargets` obligation. A Java `super(...)` or `this(...)`, asked
   * with `super` or `this` as its member, names the one constructor of the superclass or of the class with the call's
   * arity (a compact canonical constructor takes the record's components); `unproven` when several or none have that
   * arity, `unknown` when the superclass is outside the repository or the constructor is implicit. `outside` where the
   * reader would answer `unproven` and the receiver's parameter, local, field, type-variable bound or the declared return
   * type of the repository method a receiver call names is proven to be a type outside the repository (ADR-0079). Trace
   * settles an outside receiver's execution using its exactness, function-value mark and name closure (ADR-0133).
   */
  receiverMethods(sites: readonly ReceiverCallSite[], signal?: AbortSignal): Promise<readonly ReceiverMethod[]>;
  /**
   * One entry per site, in the order received: the declarations of the supertypes' methods the method at the site
   * implements or overrides, by the signature each has as a member of the method's class. A site whose class has no
   * supertype in the repository names none, and neither does a member no language lets another override: a constructor, or
   * one no type below can see or replaces only by hiding it (a Java private or static method, a `#name`). `unknown` when a
   * signature the sources do not settle could be the same, or the method cannot be placed.
   */
  implementedDeclarations(sites: readonly ImplementingSite[], signal?: AbortSignal): Promise<readonly ImplementedDeclarations[]>;
  /**
   * One entry per site, in the order received: the qualified names of the supertypes outside the repository of every
   * type at or below the owner of the method at the site, a type the language makes every class extend left out, sorted
   * (ADR-0079 decision 6). `unknown` when the owner cannot be placed, a supertype at or below it is unsettled, or a value
   * the sources do not place may be of a type below it. Absent where the language pack implements none, which reads as
   * `capability-absent` for every site.
   */
  outsideSupertypes?(sites: readonly ImplementingSite[], signal?: AbortSignal): Promise<readonly OutsideSupertypes[]>;
  /**
   * One entry per site, in the order received: the number of arguments the one call of the member that starts at the site
   * writes (ADR-0084 decision 1); a constant of an enum is a call of the enum's constructor. `unknown` where the site
   * cannot be placed, several calls of the member start there, the form writes no argument list (a method reference) or is
   * neither a method call nor a construction, or the reading proves no binding. Absent where the language pack implements
   * none, which reads as `capability-absent` for every site.
   */
  argumentCounts?(sites: readonly ReceiverCallSite[], signal?: AbortSignal): Promise<readonly ArgumentCount[]>;
  /**
   * One entry per site, in the order received: the argument counts the one method or constructor declared at the site accepts (ADR-0084
   * decision 1). `unknown` where the method cannot be placed or its parameters are not all stated, or the reading proves
   * no binding. Absent where the language pack implements none, which reads as `capability-absent` for every site.
   */
  acceptedCounts?(sites: readonly ImplementingSite[], signal?: AbortSignal): Promise<readonly AcceptedCounts[]>;
  /**
   * One entry per site, in the order received: whether the type arguments the receiver of a member call is declared with
   * rule out a value of the class that declares the implementing method (ADR-0104). `disjoint` only where the receiver is a
   * declared name of a repository generic type, that class writes the same type in its own `extends` or `implements`
   * clause, and some argument position holds two types the sources settle as different (type arguments are invariant);
   * `unknown` for anything else, so a consumer keeps the call. Absent where the language pack implements none, which
   * reads as `capability-absent` for every site.
   */
  receiverFits?(sites: readonly ReceiverFitSite[], signal?: AbortSignal): Promise<readonly ReceiverFit[]>;
  /**
   * One entry per site, in the order received: the places of the sources that read or write the member that holds a value
   * at the site (a field, a property, an enum constant), by the language's own binding, a call of a member generated for
   * it included (ADR-0176). `open` holds the places that spell its name on a receiver the sources do not type, never one
   * whose type rules the member out. `unknown` where the site names no such member the reader holds. `places` gives what
   * the type checker binds in the snapshot, for a pack whose binding it is. Of a method, only the places of the templates.
   * Absent where the language pack implements none, which reads as `capability-absent` for every site.
   */
  memberUses?(sites: readonly ValueMemberSite[], places: () => Promise<MemberPlaces>, signal?: AbortSignal): Promise<readonly MemberUses[]>;
  /**
   * One entry per site, in the order received: how the receiver of a member call stands to a type of the repository that
   * holds a declaration of the called name, for a call whose member `receiverMethods` does not settle. Absent where the
   * language pack implements none, which reads as `capability-absent` for every site.
   */
  receiverHolders?(sites: readonly ReceiverHolderSite[], signal?: AbortSignal): Promise<readonly ReceiverHolder[]>;
  /**
   * One entry per site, in the order received: what the chaining call a construction of the class at the site makes
   * without writing it (a Java constructor that writes no `super(...)` or `this(...)`, or the one the language supplies)
   * runs, by the superclass the sources declare: its one placed constructor of no arguments, or the superclass itself
   * where the language supplies its constructor too; `none` when the class extends nothing of the repository. `unknown`
   * when the sources do not prove it: a superclass the reading does not settle, a varargs constructor or none of no
   * arguments among its constructors, an annotation by which a processor may add constructors to it, or any condition
   * under which the reader proves no binding. Absent where the language pack implements none, which reads as
   * `capability-absent` for every site.
   */
  implicitChains?(sites: readonly ConstructedClassSite[], signal?: AbortSignal): Promise<readonly ImplicitChain[]>;
  /**
   * One entry per site, in the order received: each supertype the `extends` and `implements` clauses of the type declared
   * at the site write, in source order, by the name written without its type arguments. A supertype is placed at the
   * repository declaration the language's scoping binds that name to, `outside` where the name is proven to bind a type
   * outside the repository (by its qualified name where the sources settle it), and `unknown` where the sources settle
   * neither: a name that a type the snapshot does not declare may shadow, several declarations of the name, or any
   * condition under which the reader proves no binding. A name is never placed by its simple name alone. A site may name a
   * member that declares a class body of its own (a Java enum constant's): its one entry is the type the language makes
   * that body extend, written as that type's name. Absent where the language pack implements none, which
   * reads as `capability-absent` for every site.
   */
  declaredSupertypes?(sites: readonly ConstructedClassSite[], signal?: AbortSignal): Promise<readonly DeclaredSupertypes[]>;
  /**
   * Where the repository may run its own code where a library's is expected: the path of every global the snapshot
   * declares, every member path a source writes from a global (`Math.max = f`, `Array.prototype[k] = f`,
   * `globalThis.fetch = f`, `Object.assign(process.env, vars)`), and every package a source writes through an import of
   * (`_.map = f`). An external call at or below one of them proves nothing.
   */
  replacedRoots(signal?: AbortSignal): Promise<ReplacedRoots>;
}

export interface ReplacedRoots {
  /**
   * Member paths from the global they start at (`["Array", "prototype", "push"]`), sorted. A `*` segment is a name no
   * write states and stands for every name in its place, so `["process", "env", "*"]` covers `process.env.HOME` and not
   * `process.cwd`; a path that starts at `*` starts at a global no name states (`*.prototype.push` for
   * `value.__proto__.push = f`).
   */
  paths: readonly (readonly string[])[];
  /** Names that hold the global object itself: a call's path through one starts at the global after it. */
  globalObjects: ReadonlySet<string>;
  /** Package names, as an import specifier's first one or two segments name them (`lodash`, `@angular/core`). */
  packages: ReadonlySet<string>;
}

/**
 * A type from outside the repository: a global of the language's libraries, or a package's export. `nominal`: a
 * repository class that itself declares a `private`, `protected` or `#` instance member, so only an instance of it or of
 * a subclass fits the annotation (an `any` or a cast aside), at the line of its name.
 */
export type DeclaredType = { kind: "global"; name: string } | { kind: "package"; module: string; name: string } | { kind: "nominal"; file: string; name: string; line: number } | { kind: "unknown" };

/** A method or constructor by its file, its name, and a line from its declaration start to its name. */
export interface AdvisedSite { file: string; line: number; name: string }
/**
 * Annotation places of the readable pointcuts that may select the method's execution and of the unread ones; both empty
 * for a declaration that is no join point. `causes`: the sources not read that may hold an aspect or change a selection.
 */
export type AdviceAt = { kind: "read"; undecided: readonly string[]; unread: readonly string[]; causes?: readonly UnprovenCause[] } | { kind: "unknown"; reason?: typeof CAPABILITY_ABSENT };

/** A body-less method by its file, a 1-based line from its declaration's first token to its name, and its name. */
export interface DispatchSite {
  file: string;
  line: number;
  name: string;
}

/**
 * The method bodies a call to a body-less method may run, each by its file and the 1-based lines from its first token to
 * its name, sorted. `capability-absent`: the language pack of the site's file declares it cannot answer (ADR-0045 decision 12).
 */
export type DispatchTargets =
  | { kind: "bodies"; bodies: readonly { file: string; start: number; nameLine: number }[] }
  /** `cause`: the places that blocked the proof, each `path:line` and the `CutCause` standing there. */
  | { kind: "unknown"; reason?: DispatchUnknownReason | typeof CAPABILITY_ABSENT; cause?: readonly string[] };

/**
 * A member call by the place it starts, repository-relative and 1-based with a UTF-16 column, and the member it calls.
 * `callee`, the callee as the call spells it, tells apart the calls of one member that start at one place, each on what
 * the one before returns (`a.get().get()`); without it such a place answers only what every call there reads.
 */
export interface ReceiverCallSite {
  file: string;
  line: number;
  column: number;
  member: string;
  callee?: string;
}

/** A declaration by its file and the 1-based lines from its first token to its name. */
export interface MethodPlace {
  file: string;
  start: number;
  nameLine: number;
}

/** A class by its file, a 1-based line from its declaration's first token to its name, and its name. */
export interface ConstructedClassSite {
  file: string;
  line: number;
  name: string;
}

/**
 * What an unwritten chaining call runs: the superclass constructor it names (`constructor`), or the superclass whose
 * constructor the language supplies (`supplied`), each by its file and the 1-based lines from its first token to its
 * name; nothing of the repository (`none`); or what the reading does not prove. `capability-absent`: the language pack of
 * the site's file declares it cannot answer (ADR-0045 decision 12).
 */
export type ImplicitChain = ({ kind: "constructor" | "supplied" } & MethodPlace) | { kind: "none" } | { kind: "unknown"; reason?: typeof CAPABILITY_ABSENT };

/**
 * A supertype clause entry: the relation its clause writes and the name it writes, without type arguments. `outside`
 * holds no `qualifiedName` where the sources prove that no declaration of the repository is what the name binds without
 * settling which type outside it is.
 */
export type DeclaredSupertype = { relation: "extends" | "implements"; written: string } & (
  | ({ kind: "placed"; name: string } & MethodPlace)
  | { kind: "outside"; qualifiedName?: string }
  | { kind: "unknown" }
);

/**
 * The supertypes a type declaration writes; `unknown` when the type is not placed or no binding is proven.
 * `capability-absent`: the language pack of the site's file declares it cannot answer (ADR-0045 decision 12).
 */
export type DeclaredSupertypes = { kind: "supertypes"; supertypes: readonly DeclaredSupertype[] } | { kind: "unknown"; reason?: typeof CAPABILITY_ABSENT };

/** A method declaration by its file, the 1-based line of its first token, and its name. */
export interface ImplementingSite {
  file: string;
  start: number;
  name: string;
}

/** A member call and the method whose class a value held by the call's receiver may be an instance of. */
export interface ReceiverFitSite extends ReceiverCallSite {
  implementation: ImplementingSite;
}

/** `capability-absent`: the language pack of the site's file declares it cannot answer (ADR-0045 decision 12). */
export type ReceiverFit = { kind: "disjoint" } | { kind: "unknown"; reason?: typeof CAPABILITY_ABSENT };

/** A member call and a type, by its file and the 1-based line its declaration starts on, that holds a declaration of the called name. */
export interface ReceiverHolderSite extends ReceiverCallSite {
  holder: { file: string; line: number };
}

/**
 * `stated`: the holder is the type the receiver is stated to hold, or one above it; for a call on `this`, `super` or
 * nothing, one of the innermost class around it that has a member of the name, or of any when none is seen to have one. A
 * type name or a field that only a type outside the sources could change is read as the sources show it, so this relates
 * the two and proves no binding. `excluded`: the call runs no member of the holder, which only a proven static type
 * whose hierarchy, and that of every type below it, was read rules out. `capability-absent`: the language pack of the
 * site's file declares it cannot answer (ADR-0045 decision 12).
 */
export type ReceiverHolder = { kind: "stated" } | { kind: "excluded" } | { kind: "unknown"; reason?: typeof CAPABILITY_ABSENT };

/**
 * The supertype methods a method declares it implements, sorted by place. `declarations`, possibly empty, is established
 * only from a hierarchy the reader read in full: a supertype it did not read may declare the contract, so that answers
 * `unknown`. A consumer treats `unknown` as "any contract may apply", never as "none".
 */
export type ImplementedDeclarations = { kind: "declarations"; declarations: readonly MethodPlace[] } | { kind: "unknown" };

/**
 * The supertypes outside the repository a method's owner and the types below it have. `root`: the type the language
 * makes every class extend, never listed; `static`: the method takes no receiver, so no instance call dispatches to it.
 * `capability-absent`: the language pack of the site's file declares it cannot answer (ADR-0045 decision 12).
 */
export type OutsideSupertypes = { kind: "types"; types: readonly string[]; root?: string; static?: true; closure?: readonly string[] } | { kind: "unknown"; reason?: typeof CAPABILITY_ABSENT };

/** The number of arguments a call writes. `capability-absent`: the language pack of the site's file declares it cannot answer. */
export type ArgumentCount = { kind: "count"; count: number } | { kind: "unknown"; reason?: typeof CAPABILITY_ABSENT };

/**
 * The argument counts a declaration accepts: exactly `count`, or `count` and every one above it when `upward` (a last
 * parameter of variable arity). `capability-absent`: the language pack of the site's file declares it cannot answer.
 */
export type AcceptedCounts = { kind: "counts"; count: number; upward?: true } | { kind: "unknown"; reason?: typeof CAPABILITY_ABSENT };

/** A cause that leaves every reading of the repository unproven, at a repository-relative path and 1-based line. */
export interface UnprovenCause {
  kind: Extract<CutCause, "unparsed-source" | "unread-source" | "unreadable-declaration" | "dynamic-implementation" | "call-rewriting">;
  path: string;
  line: number;
}

/**
 * The method declaration a call names, by its file and the 1-based lines from its first token to its name; `unproven`
 * when its value or declared repository receiver has no settled member, so no index edge proves a step; `unknown`
 * when this reader establishes no receiver obligation. `bound`: a type variable types a receiver of the chain, so the
 * method is its bound's: the call depends on it, and what runs is not proven. `capability-absent`: the language pack of the
 * site's file declares it cannot answer (ADR-0045 decision 12).
 */
export type ReceiverMethod =
  /** `exact`: the call runs this member itself, never one that overrides it, because it is not virtual (a call on `super`). */
  | { kind: "method"; file: string; start: number; nameLine: number; bound?: true; exact?: true }
  /**
   * `candidates`: the repository declarations the call can run, the declarations of the called name that the receiver's
   * type and its hierarchy offer at the call's arity, sorted, present only when the reading read that whole hierarchy. A
   * family attributes the call among them; it never widens them. `open`: the hierarchy is open through a type outside
   * the repository, so a member that type declares may be the one the call binds, whatever the candidates are.
   * `repositoryWide`: the reading proves no call of the
   * repository (a source it does not read, a dynamic implementation, a call-rewriting annotation), so this answer says
   * nothing of this call in particular; `causes` names why.
   */
  | { kind: "unproven"; candidates?: readonly MethodPlace[]; open?: true; repositoryWide?: true; causes?: readonly UnprovenCause[] }
  | { kind: "unknown"; reason?: typeof CAPABILITY_ABSENT }
  /**
   * A member that no source declares and a record or a processor annotation on the receiver's class adds (an accessor, a
   * builder), or a Spring Data repository interface has its proxy supply (a derived or `@Query` method, an inherited
   * operation), so the call is settled and has no declaration to place: it runs generated code that reads or writes the
   * class's fields (ADR-0067), or a data effect the effect reader places (ADR-0070). Also a record's canonical
   * constructor that no source writes, which only assigns the components.
   */
  | { kind: "generated" }
  /**
   * A construction that runs the default constructor the language supplies a class, by the place of the constructed
   * class: no declaration of the constructor exists, and what it runs, the class's initializers and its implicit chaining
   * call (`implicitChains`), is the class's.
   */
  | ({ kind: "supplied" } & MethodPlace)
  /**
   * A receiver whose declared type is the type outside the repository named by its qualified name `type`, or a receiver of
   * a repository type whose call can bind only a member of `type`, the one outside supertype its hierarchy is open
   * through; `exact` when the call runs the member that type holds, never one that overrides it below (a call on `super`).
   * `noFunctionValue` proves that no function value can be the receiver where the call names this member. `module` names
   * the module under which an external call of the type is listed; `global` places it under a language global. `holds`
   * is what the reader proves of the value itself.
   */
  | { kind: "outside"; type: string; exact?: true; module?: string; global?: true; noFunctionValue?: true; holds?: OutsideValue };

/**
 * What a reader proves of the value a receiver of an outside type holds, where the declared type alone admits any value
 * of its shape: `library`, a value no code of the repository makes (a primitive, or what a framework's factory returned
 * into a declaration nothing stores into again), or `instance`, an instance of a class whose hierarchy reaches the type.
 */
export type OutsideValue = "library" | "instance";

/** A place a declaration uses a name, where the index places the use: repository-relative and 1-based. */
export interface UseSite {
  file: string;
  line: number;
  /** 1-based UTF-16 column. */
  column: number;
  /**
   * A name of the chain the site begins: the identifier, `this` or `super` the index's spelling of an unresolved use
   * starts with, written at the site, or the name a resolved use reaches, written anywhere along the chain.
   */
  spelled: string;
  /** The declaration whose body writes the use, as the index places it: its name and the 1-based lines it spans. */
  owner: { name: string; line: number; endLine: number };
}

/**
 * What binds a use's root, the first name of the chain written at the site: an import (with the name after the root, for
 * a namespace), a declaration of the file outside the owner's syntax (by the 1-based lines its names are written on),
 * a declaration the owner's own syntax holds (`local`), a declaration of a repository file by its dotted containment
 * path, the language, or `this` (with the member after it).
 */
export type RootBinding =
  | { kind: "import"; root: string; member?: string; origin: Extract<ImportOrigin, { kind: "repository" | "external" }> }
  /** `captured`: every declaration is a value (a parameter, a variable or a catch binding) of a function around the use. */
  | { kind: "declared"; root: string; lines: readonly number[]; captured: boolean }
  /** The body's own binding: every declaration lies inside the declaration whose body writes the use; `lines` as `declared`. */
  | { kind: "local"; root: string; lines: readonly number[] }
  | { kind: "located"; root: string; file: string; path: string }
  | { kind: "ambient"; root: string }
  /** The sources name more than one declaration the root could be: any of its name, or, where the reader tells them, those of `among`, each by its file and dotted containment path. */
  | { kind: "ambiguous"; root: string; among?: readonly { file: string; path: string }[] }
  | { kind: "this"; member?: string }
  | { kind: "unknown" };

/**
 * Reads the import bindings of one snapshot; composition supplies it, so no use case imports a parser. `paths` is every path
 * of the snapshot's scope, files no reader parses included; the sources' own paths when not given.
 */
/**
 * `facts` keeps what the reader derives from one file or from named inputs between requests (ADR-0035). `context` is the
 * snapshot's files the reader's language declares as stating facts about its build; they are no sources of the reader.
 * `libraries` is the library signatures of the JDKs the host declared (ADR-0063), by the directory a path is in; absent
 * when none was declared, and then every answer is the one without them.
 */
export type ImportOriginsReader = (sources: readonly SourceFile[], paths?: readonly string[], facts?: DerivedFacts, hold?: ParseHold, context?: readonly SourceFile[], libraries?: LibraryReading) => ImportOrigins;
