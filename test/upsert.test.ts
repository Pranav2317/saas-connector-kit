import { afterEach, describe, expect, it } from "vitest";
import { SqliteDestination } from "../src/destination/sqlite.js";
import { flatten, inferSchema, normalizeRecord } from "../src/engine/schema.js";
import { openDb } from "../src/store/db.js";
import { setup } from "./helpers.js";

describe("normalization", () => {
  it("flattens nested objects, keeps arrays, sanitizes names", () => {
    const flat = flatten({ id: 1, Company: { name: "Acme", geo: { country: "IN" } }, tags: ["a"], "Weird-Key": true });
    expect(flat).toEqual({ id: 1, company__name: "Acme", company__geo__country: "IN", tags: ["a"], weird_key: true });
  });

  it("applies fieldMap and casts after flattening", () => {
    const rec = normalizeRecord({ id: 1, contact: { mail: "a@x" }, amount: "12" }, {
      fieldMap: { contact__mail: "email" },
      casts: { amount: "integer" },
    });
    expect(rec).toEqual({ id: 1, email: "a@x", amount: 12 });
  });

  it("infers and widens types", () => {
    expect(inferSchema([{ a: 1, b: null, c: true }, { a: 1.5, b: "x", c: false }])).toEqual({ a: "number", b: "string", c: "boolean" });
  });
});

describe("SqliteDestination upserts", () => {
  it("is idempotent by primary key and updates changed values", () => {
    const db = openDb(":memory:");
    const dest = new SqliteDestination(db);
    dest.ensureTable("t", ["id"], { id: "string", v: "integer" });
    dest.upsert("t", ["id"], [{ id: "a", v: 1 }, { id: "b", v: 2 }], 1);
    dest.upsert("t", ["id"], [{ id: "a", v: 1 }, { id: "b", v: 2 }], 2);
    expect(dest.count("t")).toBe(2);
    dest.upsert("t", ["id"], [{ id: "a", v: 10 }], 3);
    expect(dest.rows("t").find((r) => r.id === "a")).toMatchObject({ v: 10, _run_id: 3 });
    db.close();
  });

  it("adds columns for new fields and supports composite keys", () => {
    const db = openDb(":memory:");
    const dest = new SqliteDestination(db);
    dest.ensureTable("t", ["org", "id"], { org: "string", id: "integer" });
    dest.upsert("t", ["org", "id"], [{ org: "x", id: 1 }, { org: "y", id: 1 }], 1);
    dest.ensureTable("t", ["org", "id"], { org: "string", id: "integer", note: "string" });
    dest.upsert("t", ["org", "id"], [{ org: "x", id: 1, note: "hi" }], 2);
    expect(dest.count("t")).toBe(2);
    expect(dest.rows("t").find((r) => r.org === "x")).toMatchObject({ note: "hi" });
    db.close();
  });

  it("rejects records without a primary key", () => {
    const db = openDb(":memory:");
    const dest = new SqliteDestination(db);
    dest.ensureTable("t", ["id"], { id: "string" });
    expect(() => dest.upsert("t", ["id"], [{ v: 1 }], 1)).toThrow(/missing primary key/);
    db.close();
  });
});

describe("end-to-end sync idempotency", () => {
  let env: Awaited<ReturnType<typeof setup>> | null = null;
  afterEach(async () => {
    await env?.close();
    env = null;
  });

  it("re-running a full sync does not duplicate rows; incremental picks up only changes", async () => {
    env = await setup();
    const { mock, service, count, db } = env;

    const first = await service.syncNow("mock_billing");
    expect(first.status).toBe("succeeded");
    const counts = { customers: 57, invoices: 45, payments: 33, events: 28 };
    for (const [s, n] of Object.entries(counts)) expect(count(s)).toBe(n);
    expect(first.rowsSynced).toBe(57 + 45 + 33 + 28);

    const second = await service.syncNow("mock_billing");
    expect(second.status).toBe("succeeded");
    for (const [s, n] of Object.entries(counts)) expect(count(s)).toBe(n);
    // Incremental stream: only the boundary record(s) at the stored cursor come back (inclusive filter).
    const customers2 = second.streams.find((s) => s.stream === "customers")!;
    expect(customers2.incrementalFrom).not.toBeNull();
    expect(customers2.rows).toBeLessThan(5);

    const touched = mock.control.touchCustomers(3);
    const third = await service.syncNow("mock_billing", { streams: ["customers"] });
    const customers3 = third.streams[0]!;
    expect(customers3.rows).toBeGreaterThanOrEqual(3);
    expect(customers3.rows).toBeLessThan(10);
    expect(count("customers")).toBe(57);
    const row = db.prepare(`SELECT lifetime_value, updated_at FROM mock_billing__customers WHERE id = ?`).get(touched[0]!) as {
      lifetime_value: number;
      updated_at: string;
    };
    const source = mock.control.data.customers.find((c) => c.id === touched[0])!;
    expect(row.lifetime_value).toBe(source.lifetime_value);
    expect(row.updated_at).toBe(source.updated_at);
  });

  it("stores nested objects as flattened columns and arrays as JSON", async () => {
    env = await setup();
    await env.service.syncNow("mock_billing", { streams: ["customers"] });
    const row = env.service.destination.rows("mock_billing__customers", 1)[0]!;
    expect(row).toHaveProperty("company__name");
    expect(row).toHaveProperty("company__country");
    expect(JSON.parse(String(row.tags))).toBeInstanceOf(Array);
    expect([0, 1]).toContain(row.is_active);
  });
});
