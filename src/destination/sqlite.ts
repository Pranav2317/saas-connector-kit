import type { StatementSync } from "node:sqlite";
import type { Db } from "../store/db.js";
import { type FlatRecord, type StreamSchema, sanitizeName, sqlType, toSqlValue } from "../engine/schema.js";

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

export function tableName(connectorId: string, stream: string): string {
  return sanitizeName(`${connectorId}__${stream}`);
}

/**
 * SQLite "warehouse". One table per stream, keyed by the stream's primary key.
 * Schema evolution is additive only: new source fields become new nullable columns;
 * columns are never dropped or retyped automatically (that is what drift review is for).
 */
export class SqliteDestination {
  private columns = new Map<string, Set<string>>();
  private statements = new Map<string, StatementSync>();

  constructor(private readonly db: Db) {}

  private existingColumns(table: string): Set<string> {
    let cols = this.columns.get(table);
    if (!cols) {
      const rows = this.db.prepare(`PRAGMA table_info(${q(table)})`).all() as { name: string }[];
      cols = new Set(rows.map((r) => r.name));
      this.columns.set(table, cols);
    }
    return cols;
  }

  /** Create the table if needed and add any columns present in `schema` but missing in the table. */
  ensureTable(table: string, primaryKey: string[], schema: StreamSchema): void {
    const cols = this.existingColumns(table);
    if (cols.size === 0) {
      const defs = Object.entries(schema).map(([name, t]) => `${q(name)} ${sqlType(t)}`);
      for (const pk of primaryKey) if (!(pk in schema)) defs.push(`${q(pk)} TEXT`);
      defs.push(`"_synced_at" TEXT NOT NULL`, `"_run_id" INTEGER NOT NULL`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS ${q(table)} (${defs.join(", ")}, PRIMARY KEY (${primaryKey.map(q).join(", ")}))`);
      this.columns.delete(table);
      this.statements.clear();
      return;
    }
    let added = false;
    for (const [name, t] of Object.entries(schema)) {
      if (!cols.has(name)) {
        this.db.exec(`ALTER TABLE ${q(table)} ADD COLUMN ${q(name)} ${sqlType(t)}`);
        cols.add(name);
        added = true;
      }
    }
    if (added) this.statements.clear();
  }

  /** Insert-or-update by primary key. Re-running the same page is a no-op in effect (idempotent). */
  upsert(table: string, primaryKey: string[], records: FlatRecord[], runId: number): number {
    if (records.length === 0) return 0;
    const syncedAt = new Date().toISOString();
    let n = 0;
    for (const rec of records) {
      for (const pk of primaryKey) {
        if (rec[pk] === null || rec[pk] === undefined) {
          throw new Error(`Record is missing primary key field "${pk}"`);
        }
      }
      const cols = Object.keys(rec).sort();
      const stmt = this.upsertStatement(table, primaryKey, cols);
      stmt.run(...cols.map((c) => toSqlValue(rec[c])), syncedAt, runId);
      n++;
    }
    return n;
  }

  private upsertStatement(table: string, primaryKey: string[], cols: string[]): StatementSync {
    const key = `${table}|${cols.join(",")}`;
    let stmt = this.statements.get(key);
    if (!stmt) {
      const all = [...cols, "_synced_at", "_run_id"];
      const updates = all.filter((c) => !primaryKey.includes(c)).map((c) => `${q(c)} = excluded.${q(c)}`);
      stmt = this.db.prepare(
        `INSERT INTO ${q(table)} (${all.map(q).join(", ")}) VALUES (${all.map(() => "?").join(", ")})
         ON CONFLICT (${primaryKey.map(q).join(", ")}) DO UPDATE SET ${updates.join(", ")}`,
      );
      this.statements.set(key, stmt);
    }
    return stmt;
  }

  count(table: string): number {
    if (this.existingColumns(table).size === 0) return 0;
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${q(table)}`).get() as { n: number }).n);
  }

  /** Values of `column` for the given primary keys (single-column PK only). Used as rename evidence. */
  valuesByKey(table: string, pk: string, column: string, keys: unknown[]): Map<string, unknown> {
    const out = new Map<string, unknown>();
    const cols = this.existingColumns(table);
    if (!cols.has(column) || !cols.has(pk) || keys.length === 0) return out;
    const stmt = this.db.prepare(`SELECT ${q(pk)} AS k, ${q(column)} AS v FROM ${q(table)} WHERE ${q(pk)} = ?`);
    for (const k of keys) {
      const row = stmt.get(toSqlValue(k)) as { k: unknown; v: unknown } | undefined;
      if (row) out.set(String(row.k), row.v);
    }
    return out;
  }

  rows(table: string, limit = 100): Record<string, unknown>[] {
    if (this.existingColumns(table).size === 0) return [];
    return this.db.prepare(`SELECT * FROM ${q(table)} LIMIT ?`).all(limit) as Record<string, unknown>[];
  }
}
