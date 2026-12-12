import type { ConnectorDefinition } from "./connectors/index.js";
import { SqliteDestination, tableName } from "./destination/sqlite.js";
import type { PatchProvider } from "./drift/llm.js";
import { DriftService } from "./drift/service.js";
import type { ConnectorConfig } from "./engine/auth.js";
import type { HttpClientOptions } from "./engine/http.js";
import { SyncEngine, type SyncHooks, type SyncOptions } from "./engine/sync.js";
import { type ConnectorSpec, parseSpec } from "./spec/schema.js";
import type { Db } from "./store/db.js";
import { MetadataStore, type SyncRun } from "./store/metadata.js";

export class ConflictError extends Error {}
export class NotFoundError extends Error {}
export class ValidationError extends Error {}

export interface ConnectorSummary {
  id: string;
  name: string;
  description: string;
  specVersion: number;
  streams: { name: string; table: string; rows: number; pagination: string; incremental: boolean; cursor: string | null; hasCheckpoint: boolean }[];
  running: boolean;
  lastRun: SyncRun | null;
  pendingDrift: number;
}

/** Application layer: wires storage, engine and drift review together for the API and scripts. */
export class ConnectorService {
  readonly meta: MetadataStore;
  readonly destination: SqliteDestination;
  readonly drift: DriftService;
  private readonly engine: SyncEngine;
  private readonly configs = new Map<string, ConnectorConfig>();
  private readonly running = new Map<string, Promise<SyncRun>>();

  constructor(
    db: Db,
    definitions: ConnectorDefinition[],
    provider: PatchProvider,
    opts: { http?: Partial<HttpClientOptions>; hooks?: SyncHooks } = {},
  ) {
    this.meta = new MetadataStore(db);
    this.destination = new SqliteDestination(db);
    this.drift = new DriftService(this.meta, provider);
    this.engine = new SyncEngine({ db, meta: this.meta, destination: this.destination, drift: this.drift, ...opts });
    this.meta.failOrphanedRuns();
    for (const def of definitions) {
      const spec = parseSpec(def.spec);
      // The code-defined spec seeds v1; later versions (approved drift patches) take precedence.
      if (!this.meta.latestSpec(spec.id)) this.meta.saveSpecVersion(spec, "initial spec from code");
      this.configs.set(spec.id, def.config);
    }
  }

  connectorIds(): string[] {
    return [...this.configs.keys()];
  }

  spec(id: string): { version: number; spec: ConnectorSpec } {
    const s = this.configs.has(id) ? this.meta.latestSpec(id) : null;
    if (!s) throw new NotFoundError(`connector "${id}" not found`);
    return s;
  }

  summary(id: string): ConnectorSummary {
    const { version, spec } = this.spec(id);
    return {
      id,
      name: spec.name,
      description: spec.description,
      specVersion: version,
      streams: spec.streams.map((s) => {
        const table = tableName(id, s.name);
        return {
          name: s.name,
          table,
          rows: this.destination.count(table),
          pagination: s.pagination.type,
          incremental: Boolean(s.incremental),
          cursor: this.meta.getStreamState(id, s.name).cursor,
          hasCheckpoint: this.meta.getCheckpoint(id, s.name) !== null,
        };
      }),
      running: this.running.has(id),
      lastRun: this.meta.listRuns({ connectorId: id, limit: 1 })[0] ?? null,
      pendingDrift: this.meta.listDrift({ connectorId: id, status: "pending_review" }).length,
    };
  }

  list(): ConnectorSummary[] {
    return this.connectorIds().map((id) => this.summary(id));
  }

  /**
   * Start a sync. Resolves with the run id as soon as the run row exists; `done` settles
   * when the sync finishes. One sync per connector at a time.
   */
  async startSync(id: string, opts: SyncOptions = {}): Promise<{ runId: number; done: Promise<SyncRun> }> {
    const { version, spec } = this.spec(id);
    const unknown = (opts.streams ?? []).filter((n) => !spec.streams.some((s) => s.name === n));
    if (unknown.length) throw new ValidationError(`unknown stream(s): ${unknown.join(", ")}`);
    if (this.running.has(id)) throw new ConflictError(`a sync for "${id}" is already running`);
    const config = this.configs.get(id)!;
    let resolveId!: (n: number) => void;
    const runIdPromise = new Promise<number>((r) => (resolveId = r));
    const done = this.engine.sync(spec, version, config, { ...opts, onRunStarted: resolveId });
    this.running.set(id, done);
    const cleanup = () => this.running.delete(id);
    done.then(cleanup, cleanup);
    return { runId: await runIdPromise, done };
  }

  async syncNow(id: string, opts: SyncOptions = {}): Promise<SyncRun> {
    return (await this.startSync(id, opts)).done;
  }

  /** Wait for in-flight syncs (graceful shutdown). */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.running.values()]);
  }
}
