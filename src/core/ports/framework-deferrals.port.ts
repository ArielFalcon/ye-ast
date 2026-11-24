import type { SourceSpan } from "../domain/shared/owning-body.ts";
import type { SourceFile } from "./entrypoint-extractor.port.ts";

/** The function values of a file that a listed combinator takes, each whole. */
export interface DeferredValues {
  of(file: string): Promise<readonly SourceSpan[]>;
}

/** Reads, over the sources of one snapshot, the function values the vocabularies list. */
export type DeferredValueReader = (sources: readonly SourceFile[]) => DeferredValues;
