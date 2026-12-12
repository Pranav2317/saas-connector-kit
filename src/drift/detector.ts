import { createHash } from "node:crypto";
import type { FieldType, StreamSchema } from "../engine/schema.js";

export interface RenameCandidate {
  from: string;
  to: string;
  type: FieldType;
  /** 0..1 */
  confidence: number;
  /** "values": same values observed for the same primary keys; "name": name similarity only. */
  evidence: "values" | "name";
}

export interface DriftDiff {
  added: { field: string; type: FieldType }[];
  removed: { field: string; type: FieldType }[];
  typeChanged: { field: string; from: FieldType; to: FieldType }[];
  renameCandidates: RenameCandidate[];
}

/**
 * Optional evidence source: share of sampled records whose new field `to` holds the same
 * value the warehouse already has in column `from` for the same primary key. null = no evidence.
 */
export type ValueMatcher = (from: string, to: string) => number | null;

function compatible(a: FieldType, b: FieldType): boolean {
  if (a === b || a === "unknown" || b === "unknown") return true;
  const numeric = new Set<FieldType>(["integer", "number"]);
  return numeric.has(a) && numeric.has(b);
}

/** Similarity of two snake_case names in [0,1] from shared tokens, with prefix/containment as a tiebreak. */
export function nameSimilarity(a: string, b: string): number {
  const ta = new Set(a.split(/_+/).filter(Boolean));
  const tb = new Set(b.split(/_+/).filter(Boolean));
  const shared = [...ta].filter((t) => tb.has(t)).length;
  const jaccard = shared / new Set([...ta, ...tb]).size;
  const contains = a.includes(b) || b.includes(a) ? 0.2 : 0;
  return Math.min(1, jaccard + contains);
}

export function detectDrift(baseline: StreamSchema, observed: StreamSchema, valueMatch?: ValueMatcher): DriftDiff | null {
  if (Object.keys(observed).length === 0) return null; // nothing seen: no evidence either way

  const added = Object.keys(observed)
    .filter((f) => !(f in baseline))
    .sort()
    .map((field) => ({ field, type: observed[field]! }));
  const removed = Object.keys(baseline)
    .filter((f) => !(f in observed))
    .sort()
    .map((field) => ({ field, type: baseline[field]! }));
  const typeChanged = Object.keys(baseline)
    .filter((f) => f in observed && !compatible(baseline[f]!, observed[f]!))
    .sort()
    .map((field) => ({ field, from: baseline[field]!, to: observed[field]! }));

  // Score every (removed, added) pair of compatible type, then match greedily one-to-one.
  const scored: RenameCandidate[] = [];
  for (const r of removed) {
    for (const a of added) {
      if (!compatible(r.type, a.type)) continue;
      const byValue = valueMatch?.(r.field, a.field) ?? null;
      const candidate: RenameCandidate =
        byValue !== null
          ? { from: r.field, to: a.field, type: a.type, confidence: byValue, evidence: "values" }
          : { from: r.field, to: a.field, type: a.type, confidence: nameSimilarity(r.field, a.field), evidence: "name" };
      if (candidate.confidence >= 0.5) scored.push(candidate);
    }
  }
  scored.sort((x, y) => y.confidence - x.confidence || x.from.localeCompare(y.from) || x.to.localeCompare(y.to));
  const usedFrom = new Set<string>();
  const usedTo = new Set<string>();
  const renameCandidates: RenameCandidate[] = [];
  for (const c of scored) {
    if (usedFrom.has(c.from) || usedTo.has(c.to)) continue;
    usedFrom.add(c.from);
    usedTo.add(c.to);
    renameCandidates.push({ ...c, confidence: Math.round(c.confidence * 100) / 100 });
  }

  if (!added.length && !removed.length && !typeChanged.length) return null;
  return { added, removed, typeChanged, renameCandidates };
}

export function severityOf(diff: DriftDiff): "additive" | "breaking" {
  return diff.removed.length || diff.typeChanged.length ? "breaking" : "additive";
}

/** Stable identity of a structural change, used to avoid re-raising the same pending event every sync. */
export function fingerprintOf(diff: DriftDiff): string {
  const canonical = JSON.stringify({
    added: diff.added.map((f) => `${f.field}:${f.type}`),
    removed: diff.removed.map((f) => f.field),
    typeChanged: diff.typeChanged.map((f) => `${f.field}:${f.from}->${f.to}`),
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}
