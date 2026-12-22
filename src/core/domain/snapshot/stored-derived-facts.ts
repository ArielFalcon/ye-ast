/**
 * The derived-fact slots that persist across processes (ADR-0077), each with the version of the reader that owns it.
 * A reader that changes what it derives bumps its slot's version, so entries stored under the old one are never read; a
 * slot absent here is kept in memory only. Slots keyed by one file's content come first (decision 7).
 */
export const STORED_DERIVED_FACT_VERSIONS: Readonly<Record<string, number>> = {
  "ts-member-names": 8,
  "java-member-names": 4,
  "ts-binding-uses": 1,
  "ts-script-globals": 1,
  "ts-written-roots": 1,
  "ts-module-statements": 3,
  "ts-default-declaration": 1,
  "java-receiver-bindings": 1,
  "java-unproven-receiver-bindings": 1,
  "java-declarations": 4,
  "java-relations": 6,
  "java-entrypoints": 2,
  "java-callbacks": 2,
  "java-receiver-sites": 18,
  "java-declared-supertypes": 2,
  "java-implemented-declarations": 4,
  "java-receiver-fits": 1,
  "java-receiver-holders": 1,
  "java-implicit-chains": 1,
  "java-argument-counts": 2,
  "java-accepted-counts": 2,
  "java-import-statements": 1,
  "java-import-targets": 1,
  "java-root-origins": 1,
  "java-root-bindings": 3,
  "java-declared-types": 1,
  "java-opens-platform-types": 1,
  tokens: 1,
  "ts-module-resolutions": 2,
};
