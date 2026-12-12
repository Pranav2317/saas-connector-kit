import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS _meta_spec_versions (
     connector_id TEXT NOT NULL,
     version      INTEGER NOT NULL,
     spec_json    TEXT NOT NULL,
     reason       TEXT NOT NULL,
     created_at   TEXT NOT NULL,
     PRIMARY KEY (connector_id, version)
   )`,
  `CREATE TABLE IF NOT EXISTS _meta_sync_runs (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     connector_id  TEXT NOT NULL,
     spec_version  INTEGER NOT NULL,
     status        TEXT NOT NULL CHECK (status IN ('running','succeeded','failed')),
     started_at    TEXT NOT NULL,
     finished_at   TEXT,
     rows_synced   INTEGER NOT NULL DEFAULT 0,
     pages         INTEGER NOT NULL DEFAULT 0,
     retries       INTEGER NOT NULL DEFAULT 0,
     duration_ms   INTEGER,
     error         TEXT,
     stats_json    TEXT NOT NULL DEFAULT '{}'
   )`,
  `CREATE INDEX IF NOT EXISTS idx_runs_connector ON _meta_sync_runs (connector_id, id DESC)`,
  `CREATE TABLE IF NOT EXISTS _meta_checkpoints (
     connector_id    TEXT NOT NULL,
     stream          TEXT NOT NULL,
     next_token_json TEXT NOT NULL,
     cursor_max      TEXT,
     pages_done      INTEGER NOT NULL,
     run_id          INTEGER NOT NULL,
     updated_at      TEXT NOT NULL,
     PRIMARY KEY (connector_id, stream)
   )`,
  `CREATE TABLE IF NOT EXISTS _meta_stream_state (
     connector_id TEXT NOT NULL,
     stream       TEXT NOT NULL,
     cursor_value TEXT,
     schema_json  TEXT,
     updated_at   TEXT NOT NULL,
     PRIMARY KEY (connector_id, stream)
   )`,
  `CREATE TABLE IF NOT EXISTS _meta_drift_events (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     connector_id  TEXT NOT NULL,
     stream        TEXT NOT NULL,
     run_id        INTEGER NOT NULL,
     detected_at   TEXT NOT NULL,
     severity      TEXT NOT NULL CHECK (severity IN ('additive','breaking')),
     status        TEXT NOT NULL CHECK (status IN ('auto_applied','pending_review','approved','rejected')),
     fingerprint   TEXT NOT NULL,
     diff_json     TEXT NOT NULL,
     observed_schema_json TEXT NOT NULL,
     proposal_json TEXT,
     proposal_error TEXT,
     applied_spec_version INTEGER,
     resolved_at   TEXT,
     resolved_by   TEXT
   )`,
];

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
  for (const sql of MIGRATIONS) db.exec(sql);
  return db;
}

/** Run fn inside a transaction; rolls back on throw. */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export const nowIso = () => new Date().toISOString();
