import type { ConnectorSpec, StreamSpec } from "../spec/schema.js";
import { resolveTemplate } from "../spec/schema.js";
import type { SqliteDestination } from "../destination/sqlite.js";
import { tableName } from "../destination/sqlite.js";
import { detectDrift, severityOf, type ValueMatcher } from "../drift/detector.js";
import type { DriftService } from "../drift/service.js";
import { type Db, transaction } from "../store/db.js";
import type { MetadataStore, StreamStats, SyncRun } from "../store/metadata.js";
import { type Authenticator, type ConnectorConfig, createAuthenticator } from "./auth.js";
import { HttpClient, type HttpClientOptions } from "./http.js";
import { createPaginator, type PageToken } from "./pagination.js";
import { type FlatRecord, inferSchema, normalizeRecord, type StreamSchema } from "./schema.js";
import { getPath } from "./util.js";

export interface Page {
  records: unknown[];
  token: PageToken;
  next: PageToken | null;
  attempts: number;
}

/** Build the request URL for a page token. */
export function pageUrl(baseUrl: string, stream: StreamSpec, token: PageToken, authQuery: Record<string, string>): string {
  const url = token.url ? new URL(token.url) : new URL(baseUrl.replace(/\/$/, "") + stream.path);
  if (!token.url) {
    for (const [k, v] of Object.entries(stream.params)) url.searchParams.set(k, String(v));
    for (const [k, v] of Object.entries(token.params ?? {})) url.searchParams.set(k, v);
  }
  for (const [k, v] of Object.entries(authQuery)) url.searchParams.set(k, v);
  return url.toString();
}

/**
 * Read a stream page by page, starting from `start`. Pure extraction: no storage.
 * Useful on its own for testing pagination against a source.
 */
export async function* readPages(args: {
  baseUrl: string;
  stream: StreamSpec;
  http: HttpClient;
  auth: Authenticator;
  headers?: Record<string, string>;
  start: PageToken;
}): AsyncGenerator<Page> {
  const paginator = createPaginator(args.stream.pagination);
  let token: PageToken | null = args.start;
  const seen = new Set<string>();
  while (token) {
    const a = await args.auth.apply();
    const url = pageUrl(args.baseUrl, args.stream, token, a.query);
    // Guard against a source that keeps handing back the same page (would loop forever).
    if (seen.has(url)) throw new Error(`Pagination loop detected at ${url}`);
    seen.add(url);
    const res = await args.http.request({ url, headers: { ...args.headers, ...a.headers } });
    const records = getPath(res.body, args.stream.recordsPath);
    if (!Array.isArray(records)) {
      throw new Error(`Expected an array at "${args.stream.recordsPath || "(body)"}" for stream ${args.stream.name}`);
    }
    const next = paginator.next({ body: res.body, headers: res.headers, records, token });
    yield { records, token, next, attempts: res.attempts };
    token = next;
  }
}

export function initialToken(stream: StreamSpec, cursor: string | null): PageToken {
  const first = createPaginator(stream.pagination).first();
  if (stream.incremental && cursor !== null) {
    return { ...first, params: { ...first.params, [stream.incremental.requestParam]: cursor } };
  }
  return first;
}

function maxCursor(a: string | null, b: unknown): string | null {
  if (b === null || b === undefined) return a;
  const s = String(b);
  if (a === null) return s;
  const na = Number(a);
  const nb = Number(s);
  if (Number.isFinite(na) && Number.isFinite(nb) && a.trim() !== "" && s.trim() !== "") return nb > na ? s : a;
  return s > a ? s : a;
}

export interface SyncOptions {
  streams?: string[];
  /** Ignore stored cursors and checkpoints for the selected streams. */
  fullRefresh?: boolean;
  /** Called with the run id as soon as the run is recorded (before any I/O). */
  onRunStarted?: (runId: number) => void;
}

export interface SyncHooks {
  /** Called after each page is committed. Throwing here simulates a crash mid-sync. */
  afterPageCommitted?: (stream: string, pagesDone: number) => void;
}

export interface SyncEngineDeps {
  db: Db;
  meta: MetadataStore;
  destination: SqliteDestination;
  drift: DriftService;
  /** Overrides for the HTTP client (tests inject sleep/random, short timeouts). */
  http?: Partial<HttpClientOptions>;
  hooks?: SyncHooks;
}

export class SyncEngine {
  constructor(private readonly deps: SyncEngineDeps) {}

  async sync(spec: ConnectorSpec, specVersion: number, config: ConnectorConfig, opts: SyncOptions = {}): Promise<SyncRun> {
    const { meta } = this.deps;
    const runId = meta.startRun(spec.id, specVersion);
    opts.onRunStarted?.(runId);
    const started = Date.now();
    const results: StreamStats[] = [];
    let fatal: string | null = null;

    try {
      const selected = opts.streams?.length ? spec.streams.filter((s) => opts.streams!.includes(s.name)) : spec.streams;
      if (opts.streams?.length && selected.length !== opts.streams.length) {
        throw new Error(`Unknown stream(s): ${opts.streams.filter((n) => !spec.streams.some((s) => s.name === n)).join(", ")}`);
      }
      const baseUrl = resolveTemplate(spec.baseUrl, config);
      // One client per sync so the throttle is shared across streams of the same source.
      let retriesInStream = 0;
      const http = new HttpClient({
        retry: spec.retry,
        requestsPerSecond: spec.rateLimit?.requestsPerSecond,
        ...this.deps.http,
        onRetry: (e) => {
          retriesInStream++;
          this.deps.http?.onRetry?.(e);
        },
      });
      const auth = createAuthenticator(spec.auth, config, http);
      const headers = Object.fromEntries(Object.entries(spec.headers).map(([k, v]) => [k, resolveTemplate(v, config)]));

      for (const stream of selected) {
        retriesInStream = 0;
        if (opts.fullRefresh) meta.resetStream(spec.id, stream.name);
        const stats = await this.syncStream({ spec, stream, runId, baseUrl, http, auth, headers, retries: () => retriesInStream });
        results.push(stats);
      }
    } catch (err) {
      fatal = (err as Error).message;
    }

    const failed = fatal !== null || results.some((r) => r.status === "failed");
    const error = fatal ?? (results.filter((r) => r.error).map((r) => `${r.stream}: ${r.error}`).join("; ") || null);
    meta.finishRun(runId, failed ? "failed" : "succeeded", results, Date.now() - started, error);
    return meta.getRun(runId)!;
  }

  private async syncStream(ctx: {
    spec: ConnectorSpec;
    stream: StreamSpec;
    runId: number;
    baseUrl: string;
    http: HttpClient;
    auth: Authenticator;
    headers: Record<string, string>;
    retries: () => number;
  }): Promise<StreamStats> {
    const { spec, stream, runId } = ctx;
    const { meta, destination, db, drift, hooks } = this.deps;
    const table = tableName(spec.id, stream.name);
    const started = Date.now();
    const state = meta.getStreamState(spec.id, stream.name);
    const checkpoint = meta.getCheckpoint(spec.id, stream.name);

    const stats: StreamStats = {
      stream: stream.name,
      status: "succeeded",
      rows: 0,
      pages: 0,
      retries: 0,
      durationMs: 0,
      resumedFromCheckpoint: checkpoint !== null,
      incrementalFrom: stream.incremental ? state.cursor : null,
      driftEventIds: [],
    };

    const baseline = state.schema;
    const observed: StreamSchema = {};
    let cursorMax = checkpoint?.cursorMax ?? null;
    let pagesDone = checkpoint?.pagesDone ?? 0;
    let breakingRecorded = false;

    try {
      const start = checkpoint?.nextToken ?? initialToken(stream, state.cursor);
      let first = true;
      for await (const page of readPages({ baseUrl: ctx.baseUrl, stream, http: ctx.http, auth: ctx.auth, headers: ctx.headers, start })) {
        const records: FlatRecord[] = page.records.map((r) => normalizeRecord(r, stream));
        const pageSchema = inferSchema(records);

        // Check the first page against the baseline *before* loading anything.
        if (first && baseline) {
          const diff = detectDrift(baseline, pageSchema, this.valueMatcher(table, stream, records));
          if (diff && severityOf(diff) === "breaking") {
            const event = await drift.record({ spec, stream, runId, baseline, observed: pageSchema, diff });
            stats.driftEventIds.push(event.id);
            breakingRecorded = true;
            if (spec.onBreakingDrift === "pause") {
              stats.status = "paused";
              stats.error = `paused: breaking schema change (drift event #${event.id} awaiting review)`;
              break; // nothing loaded, cursor and checkpoint untouched
            }
          }
        }
        first = false;
        inferSchema(records, observed);

        if (stream.incremental) {
          for (const r of records) cursorMax = maxCursor(cursorMax, r[stream.incremental.cursorField]);
        }

        // Rows and checkpoint commit together: a crash after this point never re-loads this page,
        // a crash before it re-fetches the page and the upsert makes the replay harmless.
        destination.ensureTable(table, stream.primaryKey, { ...(baseline ?? {}), ...pageSchema });
        transaction(db, () => {
          stats.rows += destination.upsert(table, stream.primaryKey, records, runId);
          pagesDone++;
          if (page.next) {
            meta.saveCheckpoint(spec.id, stream.name, { nextToken: page.next, cursorMax, pagesDone, runId });
          }
        });
        stats.pages++;
        hooks?.afterPageCommitted?.(stream.name, pagesDone);
      }

      if (stats.status === "succeeded") {
        transaction(db, () => {
          meta.clearCheckpoint(spec.id, stream.name);
          if (stream.incremental) meta.saveStreamState(spec.id, stream.name, { cursor: cursorMax });
          if (!baseline && Object.keys(observed).length) meta.saveStreamState(spec.id, stream.name, { schema: observed });
        });
        if (baseline && !breakingRecorded) {
          const diff = detectDrift(baseline, observed);
          if (diff) {
            const event = await drift.record({ spec, stream, runId, baseline, observed, diff });
            stats.driftEventIds.push(event.id);
          }
        }
      }
    } catch (err) {
      stats.status = "failed";
      stats.error = (err as Error).message;
    }

    stats.retries = ctx.retries();
    stats.durationMs = Date.now() - started;
    return stats;
  }

  /** Rename evidence: does new field `to` carry the value the warehouse already has in `from` for the same key? */
  private valueMatcher(table: string, stream: StreamSpec, records: FlatRecord[]): ValueMatcher | undefined {
    if (stream.primaryKey.length !== 1) return undefined;
    const pk = stream.primaryKey[0]!;
    const sample = records.filter((r) => r[pk] !== undefined && r[pk] !== null).slice(0, 25);
    return (from, to) => {
      const existing = this.deps.destination.valuesByKey(table, pk, from, sample.map((r) => r[pk]));
      let compared = 0;
      let equal = 0;
      for (const r of sample) {
        const key = String(r[pk]);
        if (!existing.has(key) || existing.get(key) === null || r[to] === null || r[to] === undefined) continue;
        compared++;
        if (String(existing.get(key)) === String(r[to])) equal++;
      }
      return compared === 0 ? null : equal / compared;
    };
  }
}
