import { z } from "zod";
import { CastTypeSchema, type ConnectorSpec, parseSpec } from "../spec/schema.js";
import type { StreamSchema } from "../engine/schema.js";

/**
 * A proposed spec change. Deliberately a tiny closed set of operations rather than a
 * free-form spec rewrite: whoever (or whatever) proposes it, the blast radius is bounded
 * and a reviewer can read it in seconds.
 */
export const PatchOperationSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("map_field"),
    stream: z.string(),
    /** New (normalized) source field name. */
    from: z.string().regex(/^[a-z0-9_]+$/),
    /** Existing destination column to keep feeding. */
    to: z.string().regex(/^[a-z0-9_]+$/),
  }),
  z.object({
    op: z.literal("cast_field"),
    stream: z.string(),
    field: z.string().regex(/^[a-z0-9_]+$/),
    to: CastTypeSchema,
  }),
]);

export const SpecPatchProposalSchema = z.object({
  summary: z.string().min(1).max(2000),
  operations: z.array(PatchOperationSchema).max(50),
  /** Things the proposer could not resolve and a human must decide (e.g. a field that just vanished). */
  unresolved: z.array(z.string()).default([]),
});

export type PatchOperation = z.infer<typeof PatchOperationSchema>;
export type SpecPatchProposal = z.infer<typeof SpecPatchProposalSchema>;

/** Apply a proposal to a spec, returning a new validated spec. Throws if any op does not fit the spec. */
export function applyPatch(spec: ConnectorSpec, proposal: SpecPatchProposal): ConnectorSpec {
  const next: ConnectorSpec = structuredClone(spec);
  for (const op of proposal.operations) {
    const stream = next.streams.find((s) => s.name === op.stream);
    if (!stream) throw new Error(`Patch references unknown stream "${op.stream}"`);
    if (op.op === "map_field") {
      if (op.from === op.to) throw new Error(`map_field ${op.from} -> ${op.to} is a no-op`);
      // A column is fed by exactly one source field: drop any older mapping into the same column.
      for (const [src, dst] of Object.entries(stream.fieldMap)) if (dst === op.to) delete stream.fieldMap[src];
      stream.fieldMap[op.from] = op.to;
    } else {
      stream.casts[op.field] = op.to;
    }
  }
  return parseSpec(next);
}

/** The schema the stream will produce once the patch is live: observed schema with the ops applied. */
export function patchedSchema(observed: StreamSchema, proposal: SpecPatchProposal, stream: string): StreamSchema {
  const out: StreamSchema = { ...observed };
  for (const op of proposal.operations) {
    if (op.stream !== stream) continue;
    if (op.op === "map_field" && op.from in out) {
      out[op.to] = out[op.from]!;
      delete out[op.from];
    } else if (op.op === "cast_field") {
      out[op.field] = op.to;
    }
  }
  return out;
}
