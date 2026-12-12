import type { ConnectorSpec } from "../spec/schema.js";
import type { PageToken } from "../engine/pagination.js";
import type { StreamSchema } from "../engine/schema.js";
import type { DriftDiff } from "../drift/detector.js";
import type { SpecPatchProposal } from "../drift/patch.js";
import { type Db, nowIso } from "./db.js";

export type RunStatus = "running" | "succeeded" | "failed";

export interface StreamStats {
  stream: string;
  status: "succeeded" | "failed" | "paused";
  rows: number;
  pages: number;
  retries: number;
  durationMs: number;
  resumedFromCheckpoint: boolean;
  incrementalFrom: string | null;
  driftEventIds: number[];
  error?: string;
}

export interface SyncRun {
  id: number;
  connectorId: string;
  specVersion: number;
  status: RunStatus;
  startedAt: string;
  finishedAt: string | null;
  rowsSynced: number;
  pages: number;
  retries: number;
  durationMs: number | null;
  error: string | null;
  streams: StreamStats[];
}

export interface Checkpoint {
  nextToken: PageToken;
  cursorMax: string | null;
  pagesDone: number;
  runId: number;
}

export type DriftStatus = "auto_applied" | "pending_review" | "approved" | "rejected";

export interface DriftEvent {
  id: number;
  connectorId: string;
  stream: string;
  runId: number;
  detectedAt: string;
  severity: "additive" | "breaking";
  status: DriftStatus;
  fingerprint: string;
  diff: DriftDiff;
  observedSchema: StreamSchema;
  proposal: SpecPatchProposal | null;
  proposalError: string | null;
  appliedSpecVersion: number | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
}

type Row = Record<string, unknown>;

const json = <T>(v: unknown): T => JSON.parse(String(v)) as T;

function toRun(r: Row): SyncRun {
  return {
    id: Number(r.id),
    connectorId: String(r.connector_id),
    specVersion: Number(r.spec_version),
    status: r.status as RunStatus,
    startedAt: String(r.started_at),
    finishedAt: (r.finished_at as string | null) ?? null,
    rowsSynced: Number(r.rows_synced),
    pages: Number(r.pages),
    retries: Number(r.retries),
    durationMs: r.duration_ms === null ? null : Number(r.duration_ms),
    error: (r.error as string | null) ?? null,
    streams: json<{ streams?: StreamStats[] }>(r.stats_json).streams ?? [],
  };
}

function toDrift(r: Row): DriftEvent {
  return {
    id: Number(r.id),
    connectorId: String(r.connector_id),
    stream: String(r.stream),
    runId: Number(r.run_id),
    detectedAt: String(r.detected_at),
    severity: r.severity as DriftEvent["severity"],
    status: r.status as DriftStatus,
    fingerprint: String(r.fingerprint),
    diff: json(r.diff_json),
    observedSchema: json(r.observed_schema_json),
    proposal: r.proposal_json ? json(r.proposal_json) : null,
    proposalError: (r.proposal_error as string | null) ?? null,
    appliedSpecVersion: r.applied_spec_version === null ? null : Number(r.applied_spec_version),
    resolvedAt: (r.resolved_at as string | null) ?? null,
    resolvedBy: (r.resolved_by as string | null) ?? null,
  };
}

/** All sync bookkeeping. Lives in the same SQLite file as the loaded data so that a
 *  page's rows and its checkpoint commit atomically. */
export class MetadataStore {
  constructor(private readonly db: Db) {}

  // ---- spec versions -------------------------------------------------------

  latestSpec(connectorId: string): { version: number; spec: ConnectorSpec } | null {
    const r = this.db
      .prepare(`SELECT version, spec_json FROM _meta_spec_versions WHERE connector_id = ? ORDER BY version DESC LIMIT 1`)
      .get(connectorId) as Row | undefined;
    return r ? { version: Number(r.version), spec: json(r.spec_json) } : null;
  }

  specHistory(connectorId: string): { version: number; reason: string; createdAt: string }[] {
    return (
      this.db
        .prepare(`SELECT version, reason, created_at FROM _meta_spec_versions WHERE connector_id = ? ORDER BY version`)
        .all(connectorId) as Row[]
    ).map((r) => ({ version: Number(r.version), reason: String(r.reason), createdAt: String(r.created_at) }));
  }

  saveSpecVersion(spec: ConnectorSpec, reason: string): number {
    const current = this.latestSpec(spec.id);
    const version = (current?.version ?? 0) + 1;
    this.db
      .prepare(`INSERT INTO _meta_spec_versions (connector_id, version, spec_json, reason, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(spec.id, version, JSON.stringify(spec), reason, nowIso());
    return version;
  }

  // ---- runs ----------------------------------------------------------------

  startRun(connectorId: string, specVersion: number): number {
    const r = this.db
      .prepare(`INSERT INTO _meta_sync_runs (connector_id, spec_version, status, started_at) VALUES (?, ?, 'running', ?)`)
      .run(connectorId, specVersion, nowIso());
    return Number(r.lastInsertRowid);
  }

  finishRun(id: number, status: RunStatus, streams: StreamStats[], durationMs: number, error: string | null): void {
    const sum = (k: "rows" | "pages" | "retries") => streams.reduce((a, s) => a + s[k], 0);
    this.db
      .prepare(
        `UPDATE _meta_sync_runs SET status = ?, finished_at = ?, rows_synced = ?, pages = ?, retries = ?,
           duration_ms = ?, error = ?, stats_json = ? WHERE id = ?`,
      )
      .run(status, nowIso(), sum("rows"), sum("pages"), sum("retries"), durationMs, error, JSON.stringify({ streams }), id);
  }

  /** Runs left 'running' by a process that died are marked failed at startup. */
  failOrphanedRuns(): number {
    const r = this.db
      .prepare(`UPDATE _meta_sync_runs SET status = 'failed', finished_at = ?, error = 'process exited during sync' WHERE status = 'running'`)
      .run(nowIso());
    return Number(r.changes);
  }

  getRun(id: number): SyncRun | null {
    const r = this.db.prepare(`SELECT * FROM _meta_sync_runs WHERE id = ?`).get(id) as Row | undefined;
    return r ? toRun(r) : null;
  }

  listRuns(filter: { connectorId?: string; limit?: number } = {}): SyncRun[] {
    const limit = Math.min(filter.limit ?? 50, 500);
    const rows = filter.connectorId
      ? this.db.prepare(`SELECT * FROM _meta_sync_runs WHERE connector_id = ? ORDER BY id DESC LIMIT ?`).all(filter.connectorId, limit)
      : this.db.prepare(`SELECT * FROM _meta_sync_runs ORDER BY id DESC LIMIT ?`).all(limit);
    return (rows as Row[]).map(toRun);
  }

  // ---- checkpoints & stream state -----------------------------------------

  getCheckpoint(connectorId: string, stream: string): Checkpoint | null {
    const r = this.db
      .prepare(`SELECT * FROM _meta_checkpoints WHERE connector_id = ? AND stream = ?`)
      .get(connectorId, stream) as Row | undefined;
    if (!r) return null;
    return {
      nextToken: json(r.next_token_json),
      cursorMax: (r.cursor_max as string | null) ?? null,
      pagesDone: Number(r.pages_done),
      runId: Number(r.run_id),
    };
  }

  saveCheckpoint(connectorId: string, stream: string, cp: Checkpoint): void {
    this.db
      .prepare(
        `INSERT INTO _meta_checkpoints (connector_id, stream, next_token_json, cursor_max, pages_done, run_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (connector_id, stream) DO UPDATE SET next_token_json = excluded.next_token_json,
           cursor_max = excluded.cursor_max, pages_done = excluded.pages_done, run_id = excluded.run_id,
           updated_at = excluded.updated_at`,
      )
      .run(connectorId, stream, JSON.stringify(cp.nextToken), cp.cursorMax, cp.pagesDone, cp.runId, nowIso());
  }

  clearCheckpoint(connectorId: string, stream: string): void {
    this.db.prepare(`DELETE FROM _meta_checkpoints WHERE connector_id = ? AND stream = ?`).run(connectorId, stream);
  }

  getStreamState(connectorId: string, stream: string): { cursor: string | null; schema: StreamSchema | null } {
    const r = this.db
      .prepare(`SELECT cursor_value, schema_json FROM _meta_stream_state WHERE connector_id = ? AND stream = ?`)
      .get(connectorId, stream) as Row | undefined;
    return {
      cursor: (r?.cursor_value as string | null | undefined) ?? null,
      schema: r?.schema_json ? json(r.schema_json) : null,
    };
  }

  saveStreamState(connectorId: string, stream: string, patch: { cursor?: string | null; schema?: StreamSchema }): void {
    const cur = this.getStreamState(connectorId, stream);
    const cursor = patch.cursor !== undefined ? patch.cursor : cur.cursor;
    const schema = patch.schema !== undefined ? patch.schema : cur.schema;
    this.db
      .prepare(
        `INSERT INTO _meta_stream_state (connector_id, stream, cursor_value, schema_json, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (connector_id, stream) DO UPDATE SET cursor_value = excluded.cursor_value,
           schema_json = excluded.schema_json, updated_at = excluded.updated_at`,
      )
      .run(connectorId, stream, cursor, schema ? JSON.stringify(schema) : null, nowIso());
  }

  /** Forget cursor + checkpoint so the next sync of the stream is a full refresh. */
  resetStream(connectorId: string, stream: string): void {
    this.clearCheckpoint(connectorId, stream);
    this.db
      .prepare(`UPDATE _meta_stream_state SET cursor_value = NULL WHERE connector_id = ? AND stream = ?`)
      .run(connectorId, stream);
  }

  // ---- drift ---------------------------------------------------------------

  insertDrift(e: Omit<DriftEvent, "id" | "detectedAt" | "appliedSpecVersion" | "resolvedAt" | "resolvedBy">): number {
    const r = this.db
      .prepare(
        `INSERT INTO _meta_drift_events (connector_id, stream, run_id, detected_at, severity, status, fingerprint,
           diff_json, observed_schema_json, proposal_json, proposal_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        e.connectorId, e.stream, e.runId, nowIso(), e.severity, e.status, e.fingerprint,
        JSON.stringify(e.diff), JSON.stringify(e.observedSchema),
        e.proposal ? JSON.stringify(e.proposal) : null, e.proposalError,
      );
    return Number(r.lastInsertRowid);
  }

  findOpenDrift(connectorId: string, stream: string, fingerprint: string): DriftEvent | null {
    const r = this.db
      .prepare(
        `SELECT * FROM _meta_drift_events WHERE connector_id = ? AND stream = ? AND fingerprint = ? AND status = 'pending_review'`,
      )
      .get(connectorId, stream, fingerprint) as Row | undefined;
    return r ? toDrift(r) : null;
  }

  getDrift(id: number): DriftEvent | null {
    const r = this.db.prepare(`SELECT * FROM _meta_drift_events WHERE id = ?`).get(id) as Row | undefined;
    return r ? toDrift(r) : null;
  }

  listDrift(filter: { connectorId?: string; status?: DriftStatus } = {}): DriftEvent[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.connectorId) (where.push("connector_id = ?"), args.push(filter.connectorId));
    if (filter.status) (where.push("status = ?"), args.push(filter.status));
    const sql = `SELECT * FROM _meta_drift_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT 200`;
    return (this.db.prepare(sql).all(...args) as Row[]).map(toDrift);
  }

  resolveDrift(id: number, status: "approved" | "rejected", by: string, appliedSpecVersion: number | null): void {
    this.db
      .prepare(
        `UPDATE _meta_drift_events SET status = ?, resolved_at = ?, resolved_by = ?, applied_spec_version = ? WHERE id = ?`,
      )
      .run(status, nowIso(), by, appliedSpecVersion, id);
  }
}
