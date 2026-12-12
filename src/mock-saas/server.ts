import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type NextFunction, type Request, type Response } from "express";
import { DEFAULT_SIZES, generateDataset, type Rec, type Resource } from "./data.js";

/**
 * A small fake "billing SaaS" so the whole system runs offline. Each resource uses a
 * different pagination style on purpose:
 *   /customers  cursor (keyset on updated_at,id) + updated_since filter
 *   /invoices   page number + total_pages
 *   /payments   offset/limit
 *   /events     page links in an RFC 8288 Link header, body is a bare array
 * Plus knobs a test (or a curious human) can turn: rate limiting, injected faults and
 * schema changes, and record updates for incremental syncs.
 */

export interface Fault {
  path: string;
  /** Only requests whose query contains these exact values. */
  query?: Record<string, string>;
  kind: "status" | "drop" | "malformed";
  status?: number;
  retryAfterSeconds?: number;
  /** How many matching requests to affect. */
  times: number;
}

export interface SchemaChange {
  rename?: Record<string, string>;
  add?: Record<string, unknown>;
  remove?: string[];
  /** Turn a field's values into strings (a classic "the API started returning numbers as strings"). */
  stringify?: string[];
}

export interface RequestLogEntry {
  path: string;
  query: Record<string, string>;
  status: number;
}

export interface MockSaasOptions {
  users?: Record<string, string>;
  /** OAuth client-credentials clients (client_id -> secret). */
  oauthClients?: Record<string, string>;
  /** Token bucket per credential; null disables rate limiting. */
  rateLimit?: { capacity: number; refillPerSecond: number } | null;
  sizes?: Partial<Record<Resource, number>>;
}

export class MockSaasControl {
  data: Record<Resource, Rec[]>;
  faults: Fault[] = [];
  schema: Partial<Record<Resource, SchemaChange>> = {};
  log: RequestLogEntry[] = [];
  private clock = Date.UTC(2026, 6, 1);

  constructor(private readonly sizes: Record<Resource, number>) {
    this.data = generateDataset(sizes);
  }

  reset(): void {
    this.data = generateDataset(this.sizes);
    this.faults = [];
    this.schema = {};
    this.log = [];
  }

  injectFault(f: Fault): void {
    this.faults.push({ ...f });
  }

  setSchema(resource: Resource, change: SchemaChange | null): void {
    if (change) this.schema[resource] = change;
    else delete this.schema[resource];
  }

  /** Update `count` customers (bumping updated_at) so incremental syncs have something to pick up. */
  touchCustomers(count: number): string[] {
    const ids: string[] = [];
    for (const c of this.data.customers.slice(0, count)) {
      this.clock += 60_000;
      c.updated_at = new Date(this.clock).toISOString();
      c.lifetime_value = Math.round(((c.lifetime_value as number) + 10) * 100) / 100;
      ids.push(c.id as string);
    }
    return ids;
  }

  requestsTo(path: string): RequestLogEntry[] {
    return this.log.filter((l) => l.path === path);
  }

  takeFault(path: string, query: Record<string, string>): Fault | null {
    const f = this.faults.find(
      (x) => x.times > 0 && x.path === path && Object.entries(x.query ?? {}).every(([k, v]) => query[k] === v),
    );
    if (!f) return null;
    f.times--;
    return f;
  }

  present(resource: Resource, rec: Rec): Rec {
    const change = this.schema[resource];
    if (!change) return rec;
    const out: Rec = {};
    for (const [k, v] of Object.entries(rec)) {
      if (change.remove?.includes(k)) continue;
      const key = change.rename?.[k] ?? k;
      out[key] = change.stringify?.includes(k) && v !== null ? String(v) : v;
    }
    return { ...out, ...change.add };
  }
}

const encodeCursor = (c: { u: string; id: string }) => Buffer.from(JSON.stringify(c)).toString("base64url");
function decodeCursor(s: string): { u: string; id: string } | null {
  try {
    const c = JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as { u?: unknown; id?: unknown };
    return typeof c.u === "string" && typeof c.id === "string" ? { u: c.u, id: c.id } : null;
  } catch {
    return null;
  }
}

const intParam = (v: unknown, def: number, max = 100) => {
  const n = Number(v ?? def);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : def;
};

export function createMockSaas(opts: MockSaasOptions = {}) {
  const users = opts.users ?? { demo: "demo-secret" };
  const oauthClients = opts.oauthClients ?? { "demo-client": "demo-client-secret" };
  const control = new MockSaasControl({ ...DEFAULT_SIZES, ...opts.sizes });
  const rate = opts.rateLimit === undefined ? { capacity: 30, refillPerSecond: 15 } : opts.rateLimit;
  const buckets = new Map<string, { tokens: number; at: number }>();
  const issuedTokens = new Set<string>();

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  // --- control plane (unauthenticated; this is a local test double) --------------
  const ctl = express.Router();
  ctl.get("/requests", (_req, res) => void res.json(control.log));
  ctl.post("/faults", (req, res) => {
    control.injectFault(req.body as Fault);
    res.status(201).json({ faults: control.faults });
  });
  ctl.delete("/faults", (_req, res) => {
    control.faults = [];
    res.status(204).end();
  });
  ctl.post("/schema/:resource", (req, res) => {
    control.setSchema(req.params.resource as Resource, req.body as SchemaChange);
    res.json(control.schema);
  });
  ctl.delete("/schema/:resource", (req, res) => {
    control.setSchema(req.params.resource as Resource, null);
    res.json(control.schema);
  });
  ctl.post("/touch/customers", (req, res) => {
    res.json({ updated: control.touchCustomers(intParam((req.body as { count?: number })?.count, 3, 1000)) });
  });
  ctl.post("/reset", (_req, res) => {
    control.reset();
    res.status(204).end();
  });
  app.use("/__control", ctl);

  // --- OAuth client credentials ----------------------------------------------------
  app.post("/oauth/token", (req, res) => {
    const { grant_type, client_id, client_secret } = req.body as Record<string, string>;
    if (grant_type !== "client_credentials" || !client_id || oauthClients[client_id] !== client_secret) {
      res.status(401).json({ error: "invalid_client" });
      return;
    }
    const token = `tok_${Math.random().toString(36).slice(2)}`;
    issuedTokens.add(token);
    res.json({ access_token: token, token_type: "bearer", expires_in: 3600 });
  });

  // --- data plane middleware: log, rate limit, faults, auth ----------------------
  app.use((req: Request, res: Response, next: NextFunction) => {
    const query = Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, String(v)]));
    const entry: RequestLogEntry = { path: req.path, query, status: 0 };
    control.log.push(entry);
    res.on("finish", () => (entry.status = res.statusCode));
    res.on("close", () => {
      if (!entry.status) entry.status = -1; // connection dropped
    });

    const identity = req.headers.authorization ?? "anonymous";
    if (rate) {
      const now = Date.now();
      const b = buckets.get(identity) ?? { tokens: rate.capacity, at: now };
      b.tokens = Math.min(rate.capacity, b.tokens + ((now - b.at) / 1000) * rate.refillPerSecond);
      b.at = now;
      buckets.set(identity, b);
      if (b.tokens < 1) {
        const wait = Math.ceil((1 - b.tokens) / rate.refillPerSecond);
        res.setHeader("Retry-After", String(wait));
        res.status(429).json({ error: "rate_limited" });
        return;
      }
      b.tokens -= 1;
    }

    const fault = control.takeFault(req.path, query);
    if (fault) {
      if (fault.kind === "drop") {
        req.socket.destroy();
        return;
      }
      if (fault.kind === "malformed") {
        res.status(200).type("application/json").send('{"data": [ {"id": ');
        return;
      }
      if (fault.retryAfterSeconds !== undefined) res.setHeader("Retry-After", String(fault.retryAfterSeconds));
      res.status(fault.status ?? 500).json({ error: "injected_fault" });
      return;
    }

    const auth = req.headers.authorization ?? "";
    if (auth.startsWith("Basic ")) {
      const [user, ...rest] = Buffer.from(auth.slice(6), "base64").toString("utf8").split(":");
      if (user && users[user] !== undefined && users[user] === rest.join(":")) return next();
    } else if (auth.startsWith("Bearer ") && issuedTokens.has(auth.slice(7))) {
      return next();
    }
    res.setHeader("WWW-Authenticate", 'Basic realm="mock-saas"');
    res.status(401).json({ error: "unauthorized" });
  });

  // --- resources ---------------------------------------------------------------------

  app.get("/customers", (req, res) => {
    const limit = intParam(req.query.limit, 20);
    const since = typeof req.query.updated_since === "string" ? req.query.updated_since : null;
    let rows = [...control.data.customers].sort(
      (a, b) => String(a.updated_at).localeCompare(String(b.updated_at)) || String(a.id).localeCompare(String(b.id)),
    );
    if (since) rows = rows.filter((r) => String(r.updated_at) >= since); // inclusive; upserts dedupe
    if (typeof req.query.cursor === "string") {
      const c = decodeCursor(req.query.cursor);
      if (!c) {
        res.status(400).json({ error: "invalid cursor" });
        return;
      }
      rows = rows.filter((r) => String(r.updated_at) > c.u || (String(r.updated_at) === c.u && String(r.id) > c.id));
    }
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const hasMore = rows.length > limit;
    res.json({
      data: page.map((r) => control.present("customers", r)),
      next_cursor: hasMore && last ? encodeCursor({ u: String(last.updated_at), id: String(last.id) }) : null,
    });
  });

  app.get("/invoices", (req, res) => {
    const perPage = intParam(req.query.per_page, 20);
    const page = intParam(req.query.page, 1, 1_000_000);
    const all = control.data.invoices;
    res.json({
      data: all.slice((page - 1) * perPage, page * perPage).map((r) => control.present("invoices", r)),
      page,
      total_pages: Math.max(1, Math.ceil(all.length / perPage)),
    });
  });

  app.get("/payments", (req, res) => {
    const limit = intParam(req.query.limit, 25);
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const all = control.data.payments;
    res.json({ results: all.slice(offset, offset + limit).map((r) => control.present("payments", r)), total: all.length });
  });

  app.get("/events", (req, res) => {
    const perPage = intParam(req.query.per_page, 10);
    const page = intParam(req.query.page, 1, 1_000_000);
    const all = control.data.events;
    if (page * perPage < all.length) {
      const next = new URL(`${req.protocol}://${req.get("host")}${req.path}`);
      next.searchParams.set("page", String(page + 1));
      next.searchParams.set("per_page", String(perPage));
      res.setHeader("Link", `<${next.toString()}>; rel="next"`);
    }
    res.json(all.slice((page - 1) * perPage, page * perPage).map((r) => control.present("events", r)));
  });

  app.use((_req, res) => void res.status(404).json({ error: "not_found" }));

  return { app, control };
}

export async function startMockSaas(opts: MockSaasOptions = {}, port = 0) {
  const { app, control } = createMockSaas(opts);
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(port, "127.0.0.1", () => resolve(s));
  });
  const { port: actual } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${actual}`,
    control,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
