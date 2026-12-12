import { afterEach, describe, expect, it } from "vitest";
import { mockBillingSpec } from "../src/connectors/mock-billing.js";
import { detectDrift, fingerprintOf, severityOf } from "../src/drift/detector.js";
import { MockPatchProvider, type PatchProvider } from "../src/drift/llm.js";
import { applyPatch } from "../src/drift/patch.js";
import { parseSpec } from "../src/spec/schema.js";
import { setup } from "./helpers.js";

describe("detectDrift (pure)", () => {
  const baseline = { id: "string", email: "string", amount: "integer", created_at: "string" } as const;

  it("returns null when nothing changed or nothing was observed", () => {
    expect(detectDrift({ ...baseline }, { ...baseline })).toBeNull();
    expect(detectDrift({ ...baseline }, {})).toBeNull();
  });

  it("treats integer -> number as compatible and new fields as additive", () => {
    const diff = detectDrift({ ...baseline }, { ...baseline, amount: "number", plan: "string" })!;
    expect(diff.typeChanged).toEqual([]);
    expect(diff.added).toEqual([{ field: "plan", type: "string" }]);
    expect(severityOf(diff)).toBe("additive");
  });

  it("flags removals and type changes as breaking", () => {
    const { email: _e, ...rest } = baseline;
    const diff = detectDrift({ ...baseline }, { ...rest, amount: "string" })!;
    expect(diff.removed.map((r) => r.field)).toEqual(["email"]);
    expect(diff.typeChanged).toEqual([{ field: "amount", from: "integer", to: "string" }]);
    expect(severityOf(diff)).toBe("breaking");
  });

  it("pairs a removed and an added field as a rename by name similarity", () => {
    const { email: _e, ...rest } = baseline;
    const diff = detectDrift({ ...baseline }, { ...rest, email_address: "string", region: "string" })!;
    expect(diff.renameCandidates).toEqual([
      { from: "email", to: "email_address", type: "string", confidence: 0.7, evidence: "name" },
    ]);
  });

  it("prefers value evidence over names", () => {
    const { email: _e, ...rest } = baseline;
    const diff = detectDrift({ ...baseline }, { ...rest, contact: "string", email_v2: "string" }, (from, to) =>
      from === "email" && to === "contact" ? 1 : 0,
    )!;
    expect(diff.renameCandidates).toEqual([{ from: "email", to: "contact", type: "string", confidence: 1, evidence: "values" }]);
  });

  it("fingerprints structurally identical diffs identically", () => {
    const a = detectDrift({ ...baseline }, { id: "string", amount: "integer", created_at: "string", mail: "string" })!;
    const b = detectDrift({ ...baseline }, { mail: "string", created_at: "string", amount: "integer", id: "string" })!;
    expect(fingerprintOf(a)).toBe(fingerprintOf(b));
  });
});

describe("applyPatch", () => {
  const spec = parseSpec(mockBillingSpec);

  it("adds a field mapping and replaces an older mapping into the same column", () => {
    const v2 = applyPatch(spec, { summary: "s", unresolved: [], operations: [{ op: "map_field", stream: "customers", from: "email_address", to: "email" }] });
    const v3 = applyPatch(v2, { summary: "s", unresolved: [], operations: [{ op: "map_field", stream: "customers", from: "contact_email", to: "email" }] });
    expect(v3.streams[0]!.fieldMap).toEqual({ contact_email: "email" });
    expect(spec.streams[0]!.fieldMap).toEqual({}); // input untouched
  });

  it("rejects operations on unknown streams", () => {
    expect(() =>
      applyPatch(spec, { summary: "s", unresolved: [], operations: [{ op: "cast_field", stream: "nope", field: "x", to: "string" }] }),
    ).toThrow(/unknown stream/);
  });
});

describe("drift detection end to end", () => {
  let env: Awaited<ReturnType<typeof setup>> | null = null;
  afterEach(async () => {
    await env?.close();
    env = null;
  });

  it("rename: pauses the stream, proposes a mapping, and resumes loading into the old column after approval", async () => {
    env = await setup();
    const { mock, service, db } = env;
    await service.syncNow("mock_billing", { streams: ["customers"] });

    // The source renames a field and adds one; touch records so the incremental sync sees data.
    mock.control.setSchema("customers", { rename: { email: "email_address" }, add: { loyalty_tier: "gold" } });
    mock.control.touchCustomers(5);
    const paused = await service.syncNow("mock_billing", { streams: ["customers"] });
    expect(paused.status).toBe("succeeded");
    const s = paused.streams[0]!;
    expect(s.status).toBe("paused");
    expect(s.rows).toBe(0);
    expect(s.driftEventIds).toHaveLength(1);

    const event = service.meta.getDrift(s.driftEventIds[0]!)!;
    expect(event).toMatchObject({ severity: "breaking", status: "pending_review", proposalError: null });
    expect(event.diff.renameCandidates[0]).toMatchObject({ from: "email", to: "email_address", evidence: "values", confidence: 1 });
    expect(event.proposal!.operations).toEqual([{ op: "map_field", stream: "customers", from: "email_address", to: "email" }]);

    // Syncing again while the event is pending does not create duplicates.
    const again = await service.syncNow("mock_billing", { streams: ["customers"] });
    expect(again.streams[0]!.driftEventIds).toEqual([event.id]);
    expect(service.meta.listDrift({ status: "pending_review" })).toHaveLength(1);

    const { specVersion } = service.drift.approve(event.id, "reviewer@test");
    expect(specVersion).toBe(2);
    expect(service.spec("mock_billing").spec.streams[0]!.fieldMap).toEqual({ email_address: "email" });

    const resumed = await service.syncNow("mock_billing", { streams: ["customers"] });
    expect(resumed.specVersion).toBe(2);
    expect(resumed.streams[0]).toMatchObject({ status: "succeeded", driftEventIds: [] });
    expect(resumed.streams[0]!.rows).toBeGreaterThanOrEqual(5);
    const cols = (db.prepare(`PRAGMA table_info(mock_billing__customers)`).all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("loyalty_tier");
    expect(cols).not.toContain("email_address");
    const touchedId = mock.control.data.customers[0]!.id;
    const row = db.prepare(`SELECT email, loyalty_tier FROM mock_billing__customers WHERE id = ?`).get(touchedId as string);
    expect(row).toEqual({ email: mock.control.data.customers[0]!.email, loyalty_tier: "gold" });
    expect(service.meta.listDrift({ status: "pending_review" })).toHaveLength(0);
  });

  it("additive change: auto-applied, new column added, no review needed", async () => {
    env = await setup();
    const { mock, service, db } = env;
    await service.syncNow("mock_billing", { streams: ["invoices"] });
    mock.control.setSchema("invoices", { add: { due_date: "2026-02-01" } });
    const run = await service.syncNow("mock_billing", { streams: ["invoices"] });
    expect(run.streams[0]!.status).toBe("succeeded");
    const [event] = service.meta.listDrift({ connectorId: "mock_billing" });
    expect(event).toMatchObject({ severity: "additive", status: "auto_applied" });
    expect(event!.diff.added).toEqual([{ field: "due_date", type: "string" }]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM mock_billing__invoices WHERE due_date IS NOT NULL`).get()).toEqual({ n: 45 });
    // Baseline now includes the field: the next sync is quiet.
    await service.syncNow("mock_billing", { streams: ["invoices"] });
    expect(service.meta.listDrift({ connectorId: "mock_billing" })).toHaveLength(1);
  });

  it("type change: proposes a cast back to the original type", async () => {
    env = await setup();
    const { mock, service, db } = env;
    await service.syncNow("mock_billing", { streams: ["invoices"] });
    mock.control.setSchema("invoices", { stringify: ["amount_cents"] });
    const paused = await service.syncNow("mock_billing", { streams: ["invoices"] });
    const event = service.meta.getDrift(paused.streams[0]!.driftEventIds[0]!)!;
    expect(event.diff.typeChanged).toEqual([{ field: "amount_cents", from: "integer", to: "string" }]);
    expect(event.proposal!.operations).toEqual([{ op: "cast_field", stream: "invoices", field: "amount_cents", to: "integer" }]);

    service.drift.approve(event.id, "reviewer");
    const run = await service.syncNow("mock_billing", { streams: ["invoices"] });
    expect(run.streams[0]!.status).toBe("succeeded");
    expect(db.prepare(`SELECT COUNT(*) AS n FROM mock_billing__invoices WHERE typeof(amount_cents) != 'integer'`).get()).toEqual({ n: 0 });
  });

  it("reject: accepts the new shape as the baseline without changing the spec", async () => {
    env = await setup();
    const { mock, service, count } = env;
    await service.syncNow("mock_billing", { streams: ["payments"] });
    mock.control.setSchema("payments", { rename: { method: "payment_method" } });
    const paused = await service.syncNow("mock_billing", { streams: ["payments"] });
    const id = paused.streams[0]!.driftEventIds[0]!;
    service.drift.reject(id, "reviewer");
    expect(() => service.drift.reject(id, "reviewer")).toThrow(/already rejected/);

    const run = await service.syncNow("mock_billing", { streams: ["payments"] });
    expect(run.streams[0]).toMatchObject({ status: "succeeded", driftEventIds: [] });
    expect(service.spec("mock_billing").version).toBe(1);
    expect(count("payments")).toBe(33);
  });

  it("onBreakingDrift=continue loads data and still records the event", async () => {
    env = await setup({ spec: { onBreakingDrift: "continue" } });
    const { mock, service } = env;
    await service.syncNow("mock_billing", { streams: ["events"] });
    mock.control.setSchema("events", { remove: ["type"] });
    const run = await service.syncNow("mock_billing", { streams: ["events"] });
    expect(run.streams[0]).toMatchObject({ status: "succeeded", rows: 28 });
    expect(run.streams[0]!.driftEventIds).toHaveLength(1);
    const event = service.meta.getDrift(run.streams[0]!.driftEventIds[0]!)!;
    expect(event.proposal!.unresolved[0]).toMatch(/"type" is no longer returned/);
  });

  it("an invalid proposal from the provider is stored as an error and cannot be approved", async () => {
    const garbage: PatchProvider = { name: "garbage", propose: async () => ({ operations: [{ op: "drop_table" }] }) };
    env = await setup({ provider: garbage });
    const { mock, service } = env;
    await service.syncNow("mock_billing", { streams: ["payments"] });
    mock.control.setSchema("payments", { rename: { method: "payment_method" } });
    const run = await service.syncNow("mock_billing", { streams: ["payments"] });
    const event = service.meta.getDrift(run.streams[0]!.driftEventIds[0]!)!;
    expect(event.proposal).toBeNull();
    expect(event.proposalError).toMatch(/^garbage: proposal failed validation/);
    expect(() => service.drift.approve(event.id, "reviewer")).toThrow(/no valid proposal/);
  });

  it("the mock provider is deterministic", async () => {
    const p = new MockPatchProvider();
    const spec = parseSpec(mockBillingSpec);
    const diff = detectDrift({ id: "string", email: "string" }, { id: "string", email_address: "string" })!;
    const req = { spec, stream: spec.streams[0]!, baseline: {}, observed: {}, diff };
    expect(await p.propose(req)).toEqual(await p.propose(req));
  });
});
