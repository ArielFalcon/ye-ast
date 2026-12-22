import type { Fact } from "../core/domain/shared/fact.ts";
import type { RenderContext, ResponseMode, ResponseRenderer } from "./presentation.ts";

/**
 * The most rows a summary lists in a section before it counts the rows of an upper tier or of a context section. A
 * presentation bound of the driving adapter, never read by the core: it exceeds the largest importer answer of the
 * evaluation corpus (21 related files), so those answers are read in one call.
 */
export const LISTED_ITEMS = 25;

export interface AnswerBound { readonly bytes: number }
export type BoundedText =
  | { kind: "text"; text: string }
  | { kind: "refused"; bound: number; mode: ResponseMode; status: string; narrow: readonly string[] };

const narrowing: Record<RenderContext["tool"], readonly string[]> = {
  entrypoints: ["scope"], impact: ["scope", "changed"],
  callers: ["scope", "targets"], importers: ["files"],
  outline: ["files", "focus"], trace: ["targets"],
  workspace: ["scope"], decisions: ["scope"],
  contract_consequences: ["scope"],
};

export function boundedText<V>(render: ResponseRenderer<V>, fact: Fact<V>, mode: ResponseMode, context: RenderContext, bound: AnswerBound | undefined): BoundedText {
  return boundedProjection((candidate) => render(fact, candidate, context), mode, fact.status, narrowing[context.tool], bound);
}

export function boundedProjection(render: (mode: ResponseMode) => string, mode: ResponseMode, status: string, narrow: readonly string[], bound: AnswerBound | undefined): BoundedText {
  const requested = render(mode);
  if (bound === undefined || Buffer.byteLength(requested) <= bound.bytes) return { kind: "text", text: requested };
  const note = `\nPresentation shortened from ${mode} to summary to fit ${bound.bytes} bytes; status ${status} is unchanged.`;
  const summary = render("summary") + note;
  if (Buffer.byteLength(summary) <= bound.bytes) return { kind: "text", text: summary };
  return { kind: "refused", bound: bound.bytes, mode, status, narrow };
}
