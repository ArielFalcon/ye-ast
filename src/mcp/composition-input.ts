/**
 * The runtime input contract of `ye_ast_compose`: a closed union of the nine query families, each a strict
 * object whose `arguments` reuse the family's semantic schema and refinements exactly, so no presentation or recovery
 * control, nested composition or unknown field is accepted. Only the three recoverable families admit an `mcp-r1`
 * assertion. The byte limit is checked by the coordinator, which reports it as a typed fault rather than a schema error.
 */
import { z } from "zod";
import { SEMANTIC_INPUTS, shapeError, type RecoverableFamily } from "./query-schema.ts";
import { responseModeSchema } from "./presentation.ts";
import type { QueryFamily } from "../core/ports/evidence-composition.port.ts";
import { compositionIdSchema } from "./composition-id-schema.ts";

/** Operational limits of version 1; they bound transport and fan-out, not evidence or output size. */
export const COMPOSE_LIMITS = {
  minQueries: 1,
  maxQueries: 16,
  /** UTF-8 bytes of `canonicalJson(input)`, inclusive. */
  maxRequestBytes: 1_048_576,
  maxDeadlineMs: 2_147_483_647,
} as const;

/** Same accepted set and published pattern as the original tools' `expect` (`RESULT_IDENTITY_PATTERN`). */
const sourceExpect = compositionIdSchema("mcp-r1");
const compositionExpect = compositionIdSchema("mcp-c1").describe("Fails unless the composition has this verification.identity.");

const QUERY_SHAPE = "{name, arguments, expect?}";

function recoverable<F extends RecoverableFamily>(family: F) {
  return z.strictObject({ name: z.literal(`ye_ast_${family}` as const), arguments: SEMANTIC_INPUTS[family], expect: sourceExpect.exactOptional() }, shapeError(`a ye_ast_${family} query`, QUERY_SHAPE));
}
function fresh<F extends Exclude<QueryFamily, RecoverableFamily>>(family: F) {
  return z.strictObject({ name: z.literal(`ye_ast_${family}` as const), arguments: SEMANTIC_INPUTS[family] }, shapeError(`a ye_ast_${family} query`, "{name, arguments}"));
}
const QUERY_NAMES = Object.keys(SEMANTIC_INPUTS).map((family) => `ye_ast_${family}`).join(", ");

/** One query of a composition; the runtime counterpart of `ComposeQuery`. */
export const COMPOSE_QUERY = z.discriminatedUnion("name", [
  recoverable("entrypoints"),
  recoverable("impact"),
  recoverable("callers"),
  fresh("importers"),
  fresh("outline"),
  fresh("trace"),
  fresh("workspace"),
  fresh("decisions"),
  fresh("contract_consequences"),
], { error: () => `a query is ${QUERY_SHAPE}, with name one of ${QUERY_NAMES}` })
  .describe(`${QUERY_SHAPE}: a read tool, its arguments without mode, answerBytes, select, page or expect, and for entrypoints, callers and impact the recovery.resultIdentity it must have. Example: {"name":"ye_ast_callers","arguments":{"targets":[{"file":"src/Order.java","symbol":"Order.save"}]}}`);

export const COMPOSE_INPUT = z.strictObject({
  queries: z
    .array(COMPOSE_QUERY)
    .min(COMPOSE_LIMITS.minQueries)
    .max(COMPOSE_LIMITS.maxQueries),
  mode: responseModeSchema,
  expect: compositionExpect.exactOptional(),
  deadlineMs: z.int().min(1).max(COMPOSE_LIMITS.maxDeadlineMs).exactOptional().describe("Milliseconds for all queries; none by default."),
});
