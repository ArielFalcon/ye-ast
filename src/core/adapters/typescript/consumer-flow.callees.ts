import type { FlowStep } from "../../domain/contracts/consumer-flow.ts";

/**
 * Where the value goes after a method call on a carried value: it stays the receiver's own value (`same`), is one
 * element of it, becomes the elements of a new array from the callback's returns (`flattened-returns` flattens one
 * level), or reaches no result (a boolean, a number, a string). A callback of any other result only has its return tested.
 */
export type MethodResult = "same" | "element" | "returns" | "flattened-returns" | "none";

/** What a callback parameter holds: one element of the receiver array, or the receiver array itself. A parameter that holds neither (the index) is not listed. */
export interface CallbackParameter {
  index: number;
  holds: "element" | "array";
}

/** What an intrinsic array method does with the value it is called on; `callback` names the argument that receives the value, and what each of its parameters holds. */
export interface MethodRow {
  callback?: { argument: number; parameters: readonly CallbackParameter[] };
  result: MethodResult;
  /** The method itself reads the value of the elements: it compares them or writes them as text. */
  reads?: true;
  /** The result holds only elements the callback returned a truthy value for. */
  keeps?: true;
  /** It moves the elements of the array it is called on, in place. */
  moves?: true;
}

const array = (result: MethodResult, callback?: MethodRow["callback"]): MethodRow => ({ result, ...(callback === undefined ? {} : { callback }) });
const iteratee = { argument: 0, parameters: [{ index: 0, holds: "element" }, { index: 2, holds: "array" }] } as const satisfies MethodRow["callback"];
const comparator = { argument: 0, parameters: [{ index: 0, holds: "element" }, { index: 1, holds: "element" }] } as const satisfies MethodRow["callback"];
const predicate = array("none", iteratee);
const reading: MethodRow = { result: "none", reads: true };

/**
 * The methods of the language's arrays, read when the carried value is an array that holds the change in its elements:
 * a carried value is the parsed response or a part of it, so its array is the intrinsic one. A method absent from the
 * table is not followed: `reduce` binds the accumulator to the callback's return, and `fill` and `copyWithin` replace elements.
 */
export const METHODS: ReadonlyMap<string, MethodRow> = new Map<string, MethodRow>([
  ["map", array("returns", iteratee)],
  ["flatMap", array("flattened-returns", iteratee)],
  ["filter", { ...array("same", iteratee), keeps: true }],
  ["sort", { ...array("same", comparator), moves: true }],
  ["toSorted", array("same", comparator)],
  ["find", { ...array("element", iteratee), keeps: true }],
  ["findLast", { ...array("element", iteratee), keeps: true }],
  ["findIndex", predicate],
  ["findLastIndex", predicate],
  ["some", predicate],
  ["every", predicate],
  ["forEach", predicate],
  ["slice", array("same")],
  ["concat", array("same")],
  ["reverse", { ...array("same"), moves: true }],
  ["toReversed", array("same")],
  ["splice", { ...array("same"), moves: true }],
  ["toSpliced", array("same")],
  ["at", array("element")],
  ["pop", { ...array("element"), moves: true }],
  ["shift", { ...array("element"), moves: true }],
  ["indexOf", reading],
  ["lastIndexOf", reading],
  ["includes", reading],
  ["join", reading],
  ["push", array("none")],
  ["unshift", { ...array("none"), moves: true }],
]);

/** An imported function that hands the value it receives as its first argument on as its own result, or as the value of its container. */
export interface FunctionRow {
  module: string;
  name: string;
  step?: FlowStep;
  /** Its one argument is an array or an object of containers, and its result holds what each of them held at the same place; a second one selects another result. */
  combines?: true;
}

export const FUNCTIONS: readonly FunctionRow[] = [
  { module: "rxjs", name: "firstValueFrom" },
  { module: "rxjs", name: "lastValueFrom" },
  { module: "rxjs", name: "of" },
  { module: "@angular/core", name: "toSignal", step: "to-signal" },
  { module: "rxjs", name: "forkJoin", combines: true },
  { module: "rxjs", name: "combineLatest", combines: true },
  { module: "rxjs", name: "zip", combines: true },
];

/**
 * A method of a library service that creates the component its first argument names. The caller reaches the instance as
 * the `instance` member of the call's result, or gives the instance its properties in the `properties` option.
 */
export interface ComponentRow {
  module: string;
  service: string;
  method: string;
  instance?: string;
  properties?: string;
}

export const COMPONENTS: readonly ComponentRow[] = [
  { module: "@ng-bootstrap/ng-bootstrap", service: "NgbModal", method: "open", instance: "componentInstance" },
  { module: "@nebular/theme", service: "NbDialogService", method: "open", properties: "context" },
];

export const isModule = (actual: string | undefined, module: string): boolean => actual === module || actual?.startsWith(`${module}/`) === true;
