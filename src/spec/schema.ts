import { z } from "zod";

/**
 * A connector is described declaratively. The spec contains no secrets: any string
 * may reference runtime config with `{{config.key}}`, resolved when the sync starts.
 */

const templated = z.string().min(1);

export const AuthSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("none") }),
  z.object({ type: z.literal("basic"), username: templated, password: templated }),
  z.object({ type: z.literal("bearer"), token: templated }),
  z.object({
    type: z.literal("api_key"),
    in: z.enum(["header", "query"]),
    name: z.string().min(1),
    value: templated,
  }),
  z.object({
    type: z.literal("oauth2_client_credentials"),
    tokenUrl: templated,
    clientId: templated,
    clientSecret: templated,
    scope: z.string().optional(),
  }),
]);

export const PaginationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("none") }),
  z.object({
    type: z.literal("page"),
    pageParam: z.string().default("page"),
    sizeParam: z.string().default("per_page"),
    pageSize: z.number().int().positive(),
    startPage: z.number().int().nonnegative().default(1),
    /** Optional dot-path to "total pages" in the body; otherwise stop on a short page. */
    totalPagesPath: z.string().optional(),
  }),
  z.object({
    type: z.literal("offset"),
    offsetParam: z.string().default("offset"),
    limitParam: z.string().default("limit"),
    limit: z.number().int().positive(),
  }),
  z.object({
    type: z.literal("cursor"),
    cursorParam: z.string().default("cursor"),
    sizeParam: z.string().optional(),
    pageSize: z.number().int().positive().optional(),
    /** Dot-path to the next cursor in the response body; null/empty means done. */
    nextCursorPath: z.string(),
  }),
  z.object({
    type: z.literal("link_header"),
    sizeParam: z.string().optional(),
    pageSize: z.number().int().positive().optional(),
  }),
]);

export const CastTypeSchema = z.enum(["string", "number", "integer", "boolean"]);

export const StreamSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/, "stream names are snake_case"),
  path: z.string().startsWith("/"),
  params: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
  /** Dot-path to the records array; empty string means the body itself is the array. */
  recordsPath: z.string().default(""),
  primaryKey: z.array(z.string()).min(1),
  pagination: PaginationSchema,
  incremental: z
    .object({
      cursorField: z.string(),
      /** Query param the source accepts to return only records updated after the cursor. */
      requestParam: z.string(),
    })
    .optional(),
  /** Source field -> destination column. Used to absorb upstream renames. */
  fieldMap: z.record(z.string(), z.string()).default({}),
  /** Coerce a (normalized) field to a type. Used to absorb upstream type changes. */
  casts: z.record(z.string(), CastTypeSchema).default({}),
});

export const ConnectorSpecSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]*$/, "connector ids are snake_case"),
  name: z.string(),
  description: z.string().default(""),
  baseUrl: templated,
  auth: AuthSchema,
  headers: z.record(z.string(), z.string()).default({}),
  rateLimit: z.object({ requestsPerSecond: z.number().positive() }).optional(),
  /**
   * What to do when a stream's first page shows a breaking schema change (field removed,
   * renamed or retyped): "pause" stops that stream before loading anything until a human
   * reviews the drift event; "continue" loads anyway and only records the event.
   */
  onBreakingDrift: z.enum(["pause", "continue"]).default("pause"),
  retry: z
    .object({
      maxRetries: z.number().int().nonnegative().default(4),
      baseDelayMs: z.number().int().positive().default(250),
      maxDelayMs: z.number().int().positive().default(10_000),
      /** Upper bound we are willing to wait for a server-provided Retry-After. */
      maxRetryAfterMs: z.number().int().positive().default(60_000),
    })
    .default({ maxRetries: 4, baseDelayMs: 250, maxDelayMs: 10_000, maxRetryAfterMs: 60_000 }),
  streams: z.array(StreamSchema).min(1),
});

export type AuthSpec = z.infer<typeof AuthSchema>;
export type PaginationSpec = z.infer<typeof PaginationSchema>;
export type StreamSpec = z.infer<typeof StreamSchema>;
export type ConnectorSpec = z.infer<typeof ConnectorSpecSchema>;
export type ConnectorSpecInput = z.input<typeof ConnectorSpecSchema>;
export type CastType = z.infer<typeof CastTypeSchema>;
export type RetryPolicy = ConnectorSpec["retry"];

export class SpecValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid connector spec: ${issues.join("; ")}`);
    this.name = "SpecValidationError";
  }
}

/** Parse and validate a spec, including cross-field checks zod cannot express. */
export function parseSpec(input: unknown): ConnectorSpec {
  const result = ConnectorSpecSchema.safeParse(input);
  if (!result.success) {
    throw new SpecValidationError(
      result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
    );
  }
  const spec = result.data;
  const issues: string[] = [];
  const names = new Set<string>();
  for (const s of spec.streams) {
    if (names.has(s.name)) issues.push(`streams: duplicate stream name "${s.name}"`);
    names.add(s.name);
    const targets = Object.values(s.fieldMap);
    if (new Set(targets).size !== targets.length) {
      issues.push(`streams.${s.name}.fieldMap: two source fields map to the same column`);
    }
  }
  if (issues.length) throw new SpecValidationError(issues);
  return spec;
}

/** Resolve `{{config.key}}` placeholders. Missing keys are an error, not an empty string. */
export function resolveTemplate(value: string, config: Record<string, string | undefined>): string {
  return value.replace(/\{\{\s*config\.([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key: string) => {
    const v = config[key];
    if (v === undefined || v === "") throw new Error(`Missing connector config value "${key}"`);
    return v;
  });
}
