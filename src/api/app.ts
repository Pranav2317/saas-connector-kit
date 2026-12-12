import { join } from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { tableName } from "../destination/sqlite.js";
import { DriftError } from "../drift/service.js";
import { ConflictError, type ConnectorService, NotFoundError, ValidationError } from "../service.js";
import type { DriftStatus } from "../store/metadata.js";

const SyncBody = z
  .object({
    streams: z.array(z.string()).optional(),
    fullRefresh: z.boolean().optional(),
  })
  .strict();

const ReviewBody = z.object({ reviewer: z.string().min(1).max(100).default("anonymous") });

const DRIFT_STATUSES = new Set<DriftStatus>(["auto_applied", "pending_review", "approved", "rejected"]);

class BadRequest extends Error {}

const intId = (v: string | string[] | undefined) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new BadRequest("id must be a positive integer");
  return n;
};

/** Express 5 forwards rejected promises to the error handler, so handlers can just throw. */
export function createApi(service: ConnectorService, opts: { staticDir?: string } = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));

  app.get("/api/health", (_req, res) => void res.json({ ok: true }));

  app.get("/api/connectors", (_req, res) => void res.json(service.list()));

  app.get("/api/connectors/:id", (req, res) => {
    const id = req.params.id;
    const { spec } = service.spec(id);
    res.json({ ...service.summary(id), spec, specHistory: service.meta.specHistory(id) });
  });

  app.post("/api/connectors/:id/sync", async (req, res) => {
    const body = SyncBody.safeParse(req.body ?? {});
    if (!body.success) throw new BadRequest(body.error.issues.map((i) => i.message).join("; "));
    const { runId, done } = await service.startSync(req.params.id, body.data);
    if (req.query.wait === "true") {
      res.json(await done);
      return;
    }
    done.catch(() => undefined); // failures are recorded on the run row
    res.status(202).location(`/api/runs/${runId}`).json({ runId, status: "running" });
  });

  app.get("/api/connectors/:id/streams/:stream/rows", (req, res) => {
    const { spec } = service.spec(req.params.id);
    if (!spec.streams.some((s) => s.name === req.params.stream)) throw new NotFoundError("stream not found");
    const limit = Math.min(Number(req.query.limit ?? 20) || 20, 200);
    res.json(service.destination.rows(tableName(spec.id, req.params.stream), limit));
  });

  app.get("/api/runs", (req, res) => {
    const connectorId = typeof req.query.connector === "string" ? req.query.connector : undefined;
    const limit = Number(req.query.limit ?? 50) || 50;
    res.json(service.meta.listRuns({ connectorId, limit }));
  });

  app.get("/api/runs/:id", (req, res) => {
    const run = service.meta.getRun(intId(req.params.id));
    if (!run) throw new NotFoundError("run not found");
    res.json(run);
  });

  app.get("/api/drift-events", (req, res) => {
    const status = req.query.status as DriftStatus | undefined;
    if (status && !DRIFT_STATUSES.has(status)) throw new BadRequest(`unknown status "${status}"`);
    const connectorId = typeof req.query.connector === "string" ? req.query.connector : undefined;
    res.json(service.meta.listDrift({ connectorId, status }));
  });

  app.get("/api/drift-events/:id", (req, res) => {
    const event = service.meta.getDrift(intId(req.params.id));
    if (!event) throw new NotFoundError("drift event not found");
    res.json(event);
  });

  app.post("/api/drift-events/:id/approve", (req, res) => {
    const { reviewer } = ReviewBody.parse(req.body ?? {});
    res.json(service.drift.approve(intId(req.params.id), reviewer));
  });

  app.post("/api/drift-events/:id/reject", (req, res) => {
    const { reviewer } = ReviewBody.parse(req.body ?? {});
    res.json({ event: service.drift.reject(intId(req.params.id), reviewer) });
  });

  if (opts.staticDir) app.use(express.static(join(opts.staticDir)));

  app.use("/api", (_req, res) => void res.status(404).json({ error: "not found" }));

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof NotFoundError) return void res.status(404).json({ error: err.message });
    if (err instanceof ConflictError) return void res.status(409).json({ error: err.message });
    if (err instanceof DriftError) return void res.status(err.status).json({ error: err.message });
    if (err instanceof BadRequest || err instanceof ValidationError || err instanceof z.ZodError || (err as { type?: string }).type === "entity.parse.failed") {
      return void res.status(400).json({ error: err.message });
    }
    console.error(err);
    res.status(500).json({ error: "internal error" });
  });

  return app;
}
