/**
 * AI Studio Control: minimal JSON Schema subset (draft 2020-12 keywords only) and a strict validator.
 *
 * The same schema objects are used for runtime validation of every command input AND for the exported
 * machine readable schemas (docs/ai/studio-control-schemas.json, MCP tools/list, HTTP GET /schemas).
 * Supported keywords: type, properties, required, additionalProperties (false only), enum, minimum, maximum,
 * minLength, maxLength, pattern, items, minItems, maxItems, description, default.
 * No dependencies. Strings never may contain NUL. Numbers must be finite.
 */

export type JsonSchemaType = "object" | "string" | "number" | "integer" | "boolean" | "array";

export interface JsonSchema {
  type?: JsonSchemaType | readonly JsonSchemaType[];
  description?: string;
  properties?: Readonly<Record<string, JsonSchema>>;
  required?: readonly string[];
  additionalProperties?: false;
  enum?: readonly (string | number | boolean | null)[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  default?: unknown;
}

export interface SchemaIssue {
  path: string;
  message: string;
}

const MAX_DEPTH = 32;

function typeOf(v: unknown): JsonSchemaType | "null" | "other" {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "string") return "string";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return Number.isFinite(v) ? (Number.isInteger(v) ? "integer" : "number") : "other";
  if (typeof v === "object") return "object";
  return "other";
}

function typeMatches(want: JsonSchemaType, got: ReturnType<typeof typeOf>): boolean {
  if (want === got) return true;
  return want === "number" && got === "integer";
}

/** Returns all issues (empty = valid). Never throws. */
export function validateSchema(schema: JsonSchema, value: unknown, path = "$", depth = 0, out: SchemaIssue[] = []): SchemaIssue[] {
  if (depth > MAX_DEPTH) {
    out.push({ path, message: "nesting too deep" });
    return out;
  }
  const got = typeOf(value);
  if (got === "other") {
    out.push({ path, message: "value is not JSON (NaN, Infinity, function or undefined)" });
    return out;
  }
  if (schema.type !== undefined) {
    const wants = (Array.isArray(schema.type) ? schema.type : [schema.type]) as readonly JsonSchemaType[];
    if (!wants.some((w) => typeMatches(w, got))) {
      out.push({ path, message: "expected " + wants.join(" or ") + ", got " + got });
      return out;
    }
  }
  if (schema.enum && !schema.enum.some((e) => e === value)) {
    out.push({ path, message: "must be one of " + schema.enum.map((e) => JSON.stringify(e)).join(", ") });
  }
  if (got === "string") {
    const s = value as string;
    if (s.includes("\u0000")) out.push({ path, message: "must not contain NUL" });
    if (schema.minLength !== undefined && s.length < schema.minLength) out.push({ path, message: "shorter than " + schema.minLength });
    if (schema.maxLength !== undefined && s.length > schema.maxLength) out.push({ path, message: "longer than " + schema.maxLength });
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(s)) out.push({ path, message: "does not match " + schema.pattern });
  }
  if (got === "integer" || got === "number") {
    const n = value as number;
    if (schema.minimum !== undefined && n < schema.minimum) out.push({ path, message: "below minimum " + schema.minimum });
    if (schema.maximum !== undefined && n > schema.maximum) out.push({ path, message: "above maximum " + schema.maximum });
  }
  if (got === "array") {
    const a = value as unknown[];
    if (schema.minItems !== undefined && a.length < schema.minItems) out.push({ path, message: "fewer than " + schema.minItems + " items" });
    if (schema.maxItems !== undefined && a.length > schema.maxItems) {
      out.push({ path, message: "more than " + schema.maxItems + " items" });
      return out;
    }
    if (schema.items) a.forEach((item, i) => validateSchema(schema.items!, item, path + "[" + i + "]", depth + 1, out));
  }
  if (got === "object") {
    const o = value as Record<string, unknown>;
    const props = schema.properties ?? {};
    for (const k of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(o, k) || o[k] === undefined) out.push({ path: path + "." + k, message: "is required" });
    }
    for (const k of Object.keys(o)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") {
        out.push({ path: path + "." + k, message: "forbidden key" });
        continue;
      }
      const sub = props[k];
      if (!sub) {
        if (schema.additionalProperties === false) out.push({ path: path + "." + k.slice(0, 60), message: "unexpected property" });
        continue;
      }
      if (o[k] === undefined) continue;
      validateSchema(sub, o[k], path + "." + k, depth + 1, out);
    }
  }
  return out;
}

export function formatIssues(issues: readonly SchemaIssue[], max = 8): string {
  const head = issues.slice(0, max).map((i) => i.path + " " + i.message);
  return head.join("; ") + (issues.length > max ? "; and " + (issues.length - max) + " more" : "");
}
