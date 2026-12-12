import type { CastType, StreamSpec } from "../spec/schema.js";

export type FieldType = "integer" | "number" | "string" | "boolean" | "json" | "unknown";
export type StreamSchema = Record<string, FieldType>;
export type FlatRecord = Record<string, unknown>;
export type SqlValue = string | number | null;

/** Lowercase snake-ish identifiers that are always safe as SQLite column names. */
export function sanitizeName(name: string): string {
  const s = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_");
  return /^[0-9]/.test(s) ? `_${s}` : s;
}

/**
 * Flatten nested objects into `parent__child` columns (arrays are kept as values and
 * stored as JSON). One table per stream, no child tables: simple to query, and good
 * enough for the moderately nested payloads typical of SaaS APIs.
 */
export function flatten(value: Record<string, unknown>, prefix = "", out: FlatRecord = {}): FlatRecord {
  for (const [k, v] of Object.entries(value)) {
    const key = prefix + sanitizeName(k);
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      flatten(v as Record<string, unknown>, `${key}__`, out);
    } else {
      out[key] = v;
    }
  }
  return out;
}

function cast(value: unknown, to: CastType): unknown {
  if (value === null || value === undefined) return null;
  switch (to) {
    case "string":
      return typeof value === "object" ? JSON.stringify(value) : String(value);
    case "number": {
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    }
    case "integer": {
      const n = Number(value);
      return Number.isFinite(n) ? Math.trunc(n) : null;
    }
    case "boolean":
      if (typeof value === "string") return ["true", "1", "yes"].includes(value.toLowerCase());
      return Boolean(value);
  }
}

/** Raw API record -> flat record in destination naming, with the stream's fieldMap and casts applied. */
export function normalizeRecord(raw: unknown, stream: Pick<StreamSpec, "fieldMap" | "casts">): FlatRecord {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Expected an object record, got ${Array.isArray(raw) ? "array" : typeof raw}`);
  }
  const flat = flatten(raw as Record<string, unknown>);
  const out: FlatRecord = {};
  for (const [k, v] of Object.entries(flat)) {
    const target = stream.fieldMap[k] ?? k;
    out[target] = v;
  }
  for (const [field, to] of Object.entries(stream.casts)) {
    if (field in out) out[field] = cast(out[field], to);
  }
  return out;
}

export function typeOf(value: unknown): FieldType {
  if (value === null || value === undefined) return "unknown";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (typeof value === "string") return "string";
  return "json";
}

/** Least upper bound of two types. integer widens to number; anything else conflicting becomes string. */
export function mergeType(a: FieldType, b: FieldType): FieldType {
  if (a === b) return a;
  if (a === "unknown") return b;
  if (b === "unknown") return a;
  if ((a === "integer" && b === "number") || (a === "number" && b === "integer")) return "number";
  return "string";
}

export function inferSchema(records: FlatRecord[], into: StreamSchema = {}): StreamSchema {
  for (const r of records) {
    for (const [k, v] of Object.entries(r)) into[k] = mergeType(into[k] ?? "unknown", typeOf(v));
  }
  return into;
}

export function toSqlValue(value: unknown): SqlValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "string") return value;
  if (typeof value === "bigint") return Number(value);
  return JSON.stringify(value);
}

export function sqlType(t: FieldType): string {
  switch (t) {
    case "integer":
    case "boolean":
      return "INTEGER";
    case "number":
      return "REAL";
    default:
      return "TEXT";
  }
}
