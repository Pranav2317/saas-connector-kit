/**
 * Scripted walkthrough, fully offline: full sync -> flaky source + crash/resume ->
 * incremental sync -> upstream rename -> drift review -> approved patch -> healthy again.
 * Run with `npm run demo`. Uses an in-memory database so it is repeatable.
 */
import { mockBillingSpec } from "../src/connectors/mock-billing.js";
import { MockPatchProvider } from "../src/drift/llm.js";
import { startMockSaas } from "../src/mock-saas/server.js";
import { ConnectorService } from "../src/service.js";
import type { SyncRun } from "../src/store/metadata.js";
import { openDb } from "../src/store/db.js";

const mock = await startMockSaas({ rateLimit: { capacity: 20, refillPerSecond: 20 } });
const db = openDb(":memory:");
const service = new ConnectorService(
  db,
  [{ spec: mockBillingSpec, config: { baseUrl: mock.url, username: "demo", password: "demo-secret" } }],
  new MockPatchProvider(),
);

const line = (s = "") => console.log(s);
function show(label: string, run: SyncRun) {
  line(`\n## ${label}`);
  line(`run #${run.id} ${run.status}  rows=${run.rowsSynced} pages=${run.pages} retries=${run.retries} ${run.durationMs}ms  (spec v${run.specVersion})`);
  for (const s of run.streams) {
    const extra = [s.resumedFromCheckpoint && "resumed", s.incrementalFrom && `since ${s.incrementalFrom}`, s.error].filter(Boolean);
    line(`  ${s.stream.padEnd(10)} ${s.status.padEnd(9)} rows=${String(s.rows).padEnd(3)} pages=${s.pages} retries=${s.retries} ${extra.join(" | ")}`);
  }
}

try {
  show("1. Initial full sync (4 pagination styles, client throttle vs. server rate limit)", await service.syncNow("mock_billing"));

  mock.control.injectFault({ path: "/invoices", kind: "status", status: 503, times: 2 });
  mock.control.injectFault({ path: "/payments", kind: "status", status: 429, retryAfterSeconds: 1, times: 1 });
  mock.control.injectFault({ path: "/events", query: { page: "2" }, kind: "drop", times: 50 });
  show("2. Flaky source: 503s and a 429 are retried; events page 2 keeps dropping -> stream fails", await service.syncNow("mock_billing", { fullRefresh: true }));
  line(`   checkpoint saved for events: ${JSON.stringify(service.meta.getCheckpoint("mock_billing", "events")?.nextToken)}`);

  mock.control.faults = [];
  show("3. Source recovers: events resumes from its checkpoint", await service.syncNow("mock_billing", { streams: ["events"] }));

  mock.control.touchCustomers(4);
  show("4. Four customers updated upstream: incremental sync", await service.syncNow("mock_billing", { streams: ["customers"] }));

  mock.control.setSchema("customers", { rename: { email: "email_address" }, add: { loyalty_tier: "gold" } });
  mock.control.touchCustomers(2);
  const paused = await service.syncNow("mock_billing", { streams: ["customers"] });
  show("5. Upstream renames customers.email -> email_address", paused);
  const event = service.meta.getDrift(paused.streams[0]!.driftEventIds[0]!)!;
  line(`   drift event #${event.id} [${event.severity}/${event.status}]`);
  line(`   proposal: ${JSON.stringify(event.proposal?.operations)}`);
  line(`   summary : ${event.proposal?.summary}`);

  const { specVersion } = service.drift.approve(event.id, "demo-reviewer");
  line(`\n   approved by a human -> spec v${specVersion}`);
  show("6. Sync with the patched spec", await service.syncNow("mock_billing", { streams: ["customers"] }));
  const row = db.prepare(`SELECT id, email, loyalty_tier FROM mock_billing__customers ORDER BY updated_at DESC LIMIT 1`).get();
  line(`   latest customer row: ${JSON.stringify(row)}`);
} finally {
  await mock.close();
  db.close();
}
