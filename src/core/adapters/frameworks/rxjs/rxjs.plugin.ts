import type { FrameworkInvocations, InvocationRow } from "../../../ports/framework-invocations.port.ts";
import type { FrameworkPlugin } from "../../../ports/framework-plugin.port.ts";

const RXJS_PACKAGE = "rxjs";
const OPERATORS_MODULE = "rxjs/operators";
const COMBINATORS = ["defer", "switchMap", "mergeMap", "concatMap", "exhaustMap"];

/** The RxJS combinators that run the function they are given when something subscribes, if anything does. */
export const RXJS_INVOCATIONS: FrameworkInvocations = {
  owns: [],
  rows: [RXJS_PACKAGE, OPERATORS_MODULE].flatMap((module) => COMBINATORS.map((name): InvocationRow => ({ by: "argument", module, path: [name], argument: 0, observerKeys: [] }))),
};

/** RxJS over the TypeScript pack: its deferring combinators own the requests their function values make. */
export function createRxjsPlugin(): FrameworkPlugin {
  return { languages: ["typescript"], signal: { dependency: RXJS_PACKAGE, module: RXJS_PACKAGE }, invocations: RXJS_INVOCATIONS };
}
