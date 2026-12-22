/** How a framework obtains the implementation it invokes. */
export type Registration =
  /** The framework constructs it from a reference the sources write elsewhere (a constraint annotation names its validator). */
  | "none"
  /** The class is a component the framework registers because of its own annotations, as the plugin's reader decides. */
  | "scanned-bean"
  /** The class itself carries one of these annotations, each by its fully qualified name. */
  | { readonly annotations: readonly string[] };

/** One member of a contract type that the framework invokes, by its documented signature. */
export interface InvokedMember {
  readonly name: string;
  /** The documented parameter types, erased, by simple name; `*` for a parameter typed by a type variable. Its length is the arity. */
  readonly parameters: readonly string[];
  /** The contract itself holds a body for it (a default method, a method of a library base class): a class that declares none runs no repository code for it. */
  readonly defaulted: boolean;
}

/** What the framework does with a method that carries the annotation of an annotation row. */
export type AnnotationInvocation =
  /** It invokes the method when a handler throws. */
  | "exception-handler"
  /** It invokes the method once after construction or once before destruction. */
  | "lifecycle"
  /** It invokes the method at startup to build a component. */
  | "factory"
  /** It invokes the method before the handlers of a request. */
  | "request-preparation"
  /** It invokes the method to resolve a field of a query. */
  | "resolver"
  /** It wraps the written calls to the method and invokes nothing on its own. */
  | "intercepts-call"
  /** It decides who may run the method and invokes nothing on its own (ADR-0139). */
  | "access-rule"
  /** It reads the annotation and invokes nothing because of it. */
  | "marker";

/** The annotation invocations that make the annotated method an entrypoint of kind `callback`. */
export const ENTRY_INVOCATIONS: readonly AnnotationInvocation[] = ["exception-handler", "lifecycle", "factory", "request-preparation", "resolver"];

/** When an advice runs relative to the join point it selects. */
export type AdviceRuns = "around" | "before" | "after-returning" | "after-throwing" | "after";

/** One thing a framework runs without a written call, or one name it reads and runs nothing for. */
export type InvocationRow =
  /** Members of a library type that the framework invokes on the repository classes that extend or implement it; `members: []` for a type the framework runs nothing of. */
  | { readonly by: "supertype"; readonly type: string; readonly members: readonly InvokedMember[]; readonly registration: Registration }
  /** An annotation the framework acts on when it is written on a method. */
  | { readonly by: "annotation"; readonly type: string; readonly invocation: AnnotationInvocation; readonly registration: Registration }
  /** The annotation that marks a class whose members may be advice. */
  | { readonly by: "aspect"; readonly type: string }
  /** An annotation that makes a member of an aspect an advice, run at the join points its pointcut selects. */
  | { readonly by: "advice"; readonly type: string; readonly runs: AdviceRuns }
  /** An annotation that makes a method declare a pointcut other pointcuts may name. */
  | { readonly by: "pointcut"; readonly type: string }
  /** An annotation that makes a member of an aspect add supertypes to the types its pattern selects. */
  | { readonly by: "introduction"; readonly type: string }
  /** A function-valued argument of an export of a package that the export runs later, if at all. */
  | {
      readonly by: "argument";
      readonly module: string;
      /** The export, then the members written after it (`["map"]`). */
      readonly path: readonly string[];
      readonly argument: number;
      /** The property names of an object literal written at that argument whose function values the export also runs later; empty when only a function is read there. */
      readonly observerKeys: readonly string[];
    };

/** One framework's table of what it invokes. */
export interface FrameworkInvocations {
  /**
   * Package prefixes, each ending in `.`, whose supertypes and method annotations a reader reports when no row and no
   * other reader of the plugin explains them (ADR-0137 decision 4). Empty: none is reported.
   */
  readonly owns: readonly string[];
  readonly rows: readonly InvocationRow[];
}
