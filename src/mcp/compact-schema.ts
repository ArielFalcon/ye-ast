import type { z } from "zod";

/** Fields the server instructions explain once for every tool, published without a description. */
const SHARED_FIELDS = new Set(["repo", "revision", "head", "live", "offline", "scope", "include", "exclude", "mode", "repos", "gateways"]);
/** Fields published as an object whose description holds its shape and one example; the server validates the whole shape. */
const OPAQUE_FIELDS = new Set(["select", "workspace", "budget", "replay"]);
/** Lists whose items are published the same way. */
const OPAQUE_ITEMS = new Set(["queries"]);

type JsonSchema = Record<string, unknown>;
const isSchema = (value: unknown): value is JsonSchema => value !== null && typeof value === "object" && !Array.isArray(value);
const opaque = ({ description }: JsonSchema): JsonSchema => ({ type: "object", ...(description === undefined ? {} : { description }) });

function publishedField(name: string, schema: unknown): unknown {
  if (!isSchema(schema)) return schema;
  if (OPAQUE_FIELDS.has(name)) return opaque(schema);
  if (OPAQUE_ITEMS.has(name) && isSchema(schema["items"])) return { ...published(schema), items: opaque(schema["items"]) };
  const { description, ...rest } = published(schema);
  return SHARED_FIELDS.has(name) || description === undefined ? rest : { ...rest, description };
}

/** Keywords that tell a caller nothing: the bound every safe integer has, a text that is not empty, a nested object that is closed. */
const saysNothing = (keyword: string, value: unknown, root: boolean): boolean =>
  (keyword === "maximum" && value === Number.MAX_SAFE_INTEGER) || (keyword === "minLength" && value === 1) || (keyword === "additionalProperties" && value === false && !root);

/** A generated schema as a client lists it: explained fields bare, nested shapes opaque, empty keywords gone. */
function published(schema: JsonSchema, root = false): JsonSchema {
  return Object.fromEntries(Object.entries(schema).filter(([keyword, value]) => !saysNothing(keyword, value, root)).map(([keyword, value]) => {
    if (keyword === "properties" && isSchema(value)) return [keyword, Object.fromEntries(Object.entries(value).map(([name, field]) => [name, publishedField(name, field)]))];
    if (Array.isArray(value)) return [keyword, value.map((item) => isSchema(item) ? published(item) : item)];
    return [keyword, isSchema(value) ? published(value) : value];
  }));
}

/**
 * Cross-field constraints in the root keywords that keep a published root a plain object: presence dependencies and at
 * most one root condition. Combinators stay nested inside a dependent schema.
 */
export type CrossField = { dependentRequired?: Record<string, readonly string[]>; dependentSchemas?: Record<string, object>; if?: object; then?: object };

/** Merge constraints: dependent schemas of one field are all applied; a second root condition is a programming error. */
export function crossField(...parts: readonly CrossField[]): CrossField {
  const required = new Map<string, string[]>();
  const schemas = new Map<string, object[]>();
  let condition: Pick<CrossField, "if" | "then"> | undefined;
  for (const part of parts) {
    for (const [field, fields] of Object.entries(part.dependentRequired ?? {})) required.set(field, [...new Set([...(required.get(field) ?? []), ...fields])]);
    for (const [field, schema] of Object.entries(part.dependentSchemas ?? {})) schemas.set(field, [...(schemas.get(field) ?? []), schema]);
    if (part.if === undefined) continue;
    if (condition !== undefined) throw new Error("a published root carries one condition");
    condition = { if: part.if, ...(part.then === undefined ? {} : { then: part.then }) };
  }
  return {
    ...(required.size ? { dependentRequired: Object.fromEntries(required) } : {}),
    ...(schemas.size ? { dependentSchemas: Object.fromEntries([...schemas].map(([field, list]) => [field, allOf(list)])) } : {}),
    ...condition,
  };
}

/** Schemas that only constrain distinct properties merge into one `properties`; any other pair is applied with allOf. */
function allOf(list: readonly object[]): object {
  if (list.length === 1) return list[0]!;
  const only = list.every((schema) => Object.keys(schema).length === 1 && "properties" in schema);
  const names = list.flatMap((schema) => Object.keys((schema as { properties?: object }).properties ?? {}));
  return only && new Set(names).size === names.length ? { properties: Object.assign({}, ...list.map((schema) => (schema as { properties: object }).properties)) } : { allOf: list };
}

const ROOT_COMBINATORS = ["allOf", "anyOf", "oneOf"] as const;

/**
 * Keep the root object visible to clients while retaining every runtime refinement and the declared cross-field
 * constraints. A root combinator cannot be published, so it fails instead of being dropped.
 */
export function compactInput<T extends z.ZodType>(schema: T): { "~standard": T["~standard"] } {
  const standard = schema["~standard"];
  return {
    "~standard": {
      ...standard,
      jsonSchema: {
        ...standard.jsonSchema,
        input: (options) => {
          const result = standard.jsonSchema.input(options);
          const combinator = ROOT_COMBINATORS.find((key) => key in result);
          if (combinator !== undefined) throw new Error(`a published input root must not carry ${combinator}; use crossField`);
          return published(result, true) as typeof result;
        },
      },
    },
  };
}
