/** Validates only names already proposed by the diff; unknown evidence keeps a name. */
export interface DeclarationEvidenceReader {
  /** Names of the types declaring each removed instance; absent when any owner or source is unknown. */
  owners(input: { path: string; base: string | undefined; head: string | undefined; names: readonly string[]; deleted: boolean }): ReadonlyMap<string, readonly string[]>;
  validate(input: { path: string; base: string | undefined; head: string | undefined; names: readonly string[]; deleted: boolean }): readonly string[];
}
