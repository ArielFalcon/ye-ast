import type { Evidence } from "../domain/shared/fact.ts";
import type { SourceFile } from "./entrypoint-extractor.port.ts";

/** Finds where texts write a name, whatever language they are in: a word of code, of a string or of markup, but not of a comment. */
export interface WrittenNames {
  /** Every place, in the order of the files and then of the text. */
  placesOf(files: readonly SourceFile[], name: string): readonly Evidence[];
}
