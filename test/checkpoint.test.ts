import { afterEach, describe, expect, it } from "vitest";
import { setup } from "./helpers.js";

type Env = Awaited<ReturnType<typeof setup>>;
let env: Env | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
});

describe("checkpointing and resume", () => {
  it("resumes a failed stream from the last committed page after the source kept dropping connections", async () => {
    env = await setup();
    const { mock, service, count } = env;
    // Page 3 of invoices fails more times than the retry budget allows.
    mock.control.injectFault({ path: "/invoices", query: { page: "3" }, kind: "drop", times: 50 });

    const failed = await service.syncNow("mock_billing", { streams: ["invoices"] });
    expect(failed.status).toBe("failed");
    expect(failed.streams[0]).toMatchObject({ stream: "invoices", status: "failed", pages: 2, rows: 40 });
    expect(failed.streams[0]!.retries).toBe(3);
    expect(count("invoices")).toBe(40);
    const cp = service.meta.getCheckpoint("mock_billing", "invoices");
    expect(cp?.nextToken.params?.page).toBe("3");

    mock.control.faults = [];
    mock.control.log = [];
    const resumed = await service.syncNow("mock_billing", { streams: ["invoices"] });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.streams[0]).toMatchObject({ resumedFromCheckpoint: true, pages: 1, rows: 5 });
    // Pages 1 and 2 were not fetched again.
    expect(mock.control.requestsTo("/invoices").map((r) => r.query.page)).toEqual(["3"]);
    expect(count("invoices")).toBe(45);
    expect(service.meta.getCheckpoint("mock_billing", "invoices")).toBeNull();
  });

  it("survives a process crash between pages (cursor pagination + incremental)", async () => {
    let crash = true;
    env = await setup({
      hooks: {
        afterPageCommitted: (stream, pagesDone) => {
          if (crash && stream === "customers" && pagesDone === 2) throw new Error("simulated crash");
        },
      },
    });
    const { mock, service, count } = env;

    const first = await service.syncNow("mock_billing", { streams: ["customers"] });
    expect(first.status).toBe("failed");
    expect(count("customers")).toBe(40);
    // The incremental cursor only advances once the whole stream completes.
    expect(service.meta.getStreamState("mock_billing", "customers").cursor).toBeNull();
    const cp = service.meta.getCheckpoint("mock_billing", "customers");
    expect(cp?.pagesDone).toBe(2);
    expect(cp?.cursorMax).not.toBeNull();

    crash = false;
    mock.control.log = [];
    const second = await service.syncNow("mock_billing", { streams: ["customers"] });
    expect(second.status).toBe("succeeded");
    expect(second.streams[0]).toMatchObject({ resumedFromCheckpoint: true, rows: 17, pages: 1 });
    expect(mock.control.requestsTo("/customers")).toHaveLength(1);
    expect(mock.control.requestsTo("/customers")[0]!.query.cursor).toBeTruthy();
    expect(count("customers")).toBe(57);

    const maxUpdated = mock.control.data.customers.map((c) => String(c.updated_at)).sort().at(-1);
    expect(service.meta.getStreamState("mock_billing", "customers").cursor).toBe(maxUpdated);
  });

  it("fullRefresh ignores an existing checkpoint", async () => {
    env = await setup();
    const { mock, service, count } = env;
    mock.control.injectFault({ path: "/payments", query: { offset: "20" }, kind: "status", status: 500, times: 50 });
    await service.syncNow("mock_billing", { streams: ["payments"] });
    expect(service.meta.getCheckpoint("mock_billing", "payments")).not.toBeNull();

    mock.control.faults = [];
    mock.control.log = [];
    const run = await service.syncNow("mock_billing", { streams: ["payments"], fullRefresh: true });
    expect(run.streams[0]!.resumedFromCheckpoint).toBe(false);
    expect(mock.control.requestsTo("/payments")[0]!.query.offset).toBe("0");
    expect(count("payments")).toBe(33);
  });
});
