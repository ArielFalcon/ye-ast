import type { FrameworkInvocations, InvocationRow } from "../../../ports/framework-invocations.port.ts";
import type { FrameworkPlugin } from "../../../ports/framework-plugin.port.ts";

const RXJS_PACKAGE = "rxjs";
const OPERATORS_MODULE = "rxjs/operators";
const COMBINATORS = ["defer", "switchMap", "mergeMap", "concatMap", "exhaustMap", "map", "filter", "catchError", "finalize"];
const OBSERVER_KEYS = ["next", "error", "complete", "subscribe", "unsubscribe", "finalize"];

/** The RxJS exports that run the function or the observer object they are given when something subscribes, if anything does. */
export const RXJS_INVOCATIONS: FrameworkInvocations = {
  owns: [],
  rows: [RXJS_PACKAGE, OPERATORS_MODULE].flatMap((module): InvocationRow[] => [
    ...COMBINATORS.map((name) => ({ by: "argument" as const, module, path: [name], argument: 0, observerKeys: [] })),
    { by: "argument", module, path: ["tap"], argument: 0, observerKeys: OBSERVER_KEYS },
  ]),
};

/** RxJS over the TypeScript pack: its deferring combinators own the requests their function values make. */
export function createRxjsPlugin(): FrameworkPlugin {
  return { languages: ["typescript"], signal: { dependency: RXJS_PACKAGE, module: RXJS_PACKAGE }, invocations: RXJS_INVOCATIONS };
}
