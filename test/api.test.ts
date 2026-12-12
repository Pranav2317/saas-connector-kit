import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApi } from "../src/api/app.js";
import type { SyncRun } from "../src/store/metadata.js";
import { setup } from "./helpers.js";

let env: Awaited<ReturnType<typeof setup>>;
let server: Server;
let base: string;

beforeEach(async () => {
  env = await setup();
  server = await new Promise<Server>((resolve) => {
    const s = createApi(env.service).listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await env.service.idle();
  await new Promise((r) => server.close(r));
  await env.close();
});

async function call<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as T };
}

describe("REST API", () => {
  it("lists connectors with streams and does not leak credentials", async () => {
    const { status, body } = await call<{ id: string; streams: { name: string; pagination: string }[] }[]>("GET", "/api/connectors");
    expect(status).toBe(200);
    expect(body.map((c) => c.id)).toEqual(["mock_billing"]);
    expect(body[0]!.streams.map((s) => `${s.name}:${s.pagination}`)).toEqual([
      "customers:cursor",
      "invoices:page",
      "payments:offset",
      "events:link_header",
    ]);
    const detail = await call("GET", "/api/connectors/mock_billing");
    expect(JSON.stringify(detail.body)).not.toContain("demo-secret");
  });

  it("runs a sync synchronously with ?wait=true and exposes run stats", async () => {
    const { status, body } = await call<SyncRun>("POST", "/api/connectors/mock_billing/sync?wait=true", {});
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: "succeeded", rowsSynced: 163, retries: 0 });
    expect(body.pages).toBe(3 + 3 + 4 + 3);
    expect(body.durationMs).toBeGreaterThanOrEqual(0);

    const runs = await call<SyncRun[]>("GET", "/api/runs?connector=mock_billing");
    expect(runs.body).toHaveLength(1);
    const run = await call<SyncRun>("GET", `/api/runs/${body.id}`);
    expect(run.body.streams.map((s) => s.stream)).toEqual(["customers", "invoices", "payments", "events"]);

    const rows = await call<unknown[]>("GET", "/api/connectors/mock_billing/streams/invoices/rows?limit=5");
    expect(rows.body).toHaveLength(5);
  });

  it("starts async syncs with 202 and rejects a concurrent sync with 409", async () => {
    env.mock.control.injectFault({ path: "/customers", kind: "status", status: 503, times: 2 });
    const first = await call<{ runId: number }>("POST", "/api/connectors/mock_billing/sync", {});
    expect(first.status).toBe(202);
    const second = await call("POST", "/api/connectors/mock_billing/sync", {});
    expect(second.status).toBe(409);

    await env.service.idle();
    const run = await call<SyncRun>("GET", `/api/runs/${first.body.runId}`);
    expect(run.body.status).toBe("succeeded");
    expect(run.body.retries).toBe(2);
  });

  it("drift review workflow over HTTP", async () => {
    await call("POST", "/api/connectors/mock_billing/sync?wait=true", { streams: ["payments"] });
    env.mock.control.setSchema("payments", { rename: { method: "payment_method" } });
    await call("POST", "/api/connectors/mock_billing/sync?wait=true", { streams: ["payments"] });

    const pending = await call<{ id: number; proposal: unknown }[]>("GET", "/api/drift-events?status=pending_review");
    expect(pending.body).toHaveLength(1);
    const id = pending.body[0]!.id;

    const approved = await call<{ specVersion: number }>("POST", `/api/drift-events/${id}/approve`, { reviewer: "alice" });
    expect(approved.status).toBe(200);
    expect(approved.body.specVersion).toBe(2);
    expect((await call("POST", `/api/drift-events/${id}/approve`, {})).status).toBe(409);

    const detail = await call<{ specVersion: number; specHistory: unknown[] }>("GET", "/api/connectors/mock_billing");
    expect(detail.body.specVersion).toBe(2);
    expect(detail.body.specHistory).toHaveLength(2);
  });

  it("validates input and returns 4xx for unknown resources", async () => {
    expect((await call("POST", "/api/connectors/nope/sync", {})).status).toBe(404);
    expect((await call("POST", "/api/connectors/mock_billing/sync", { bogus: 1 })).status).toBe(400);
    expect((await call("GET", "/api/runs/abc")).status).toBe(400);
    expect((await call("GET", "/api/runs/999")).status).toBe(404);
    expect((await call("GET", "/api/drift-events?status=weird")).status).toBe(400);
    const unknownStream = await call<{ error: string }>("POST", "/api/connectors/mock_billing/sync", { streams: ["nope"] });
    expect(unknownStream).toEqual({ status: 400, body: { error: "unknown stream(s): nope" } });
  });
});
