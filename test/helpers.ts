import { mockBillingSpec } from "../src/connectors/mock-billing.js";
import { MockPatchProvider, type PatchProvider } from "../src/drift/llm.js";
import type { HttpClientOptions } from "../src/engine/http.js";
import type { SyncHooks } from "../src/engine/sync.js";
import { type MockSaasOptions, startMockSaas } from "../src/mock-saas/server.js";
import { ConnectorService } from "../src/service.js";
import type { ConnectorSpecInput } from "../src/spec/schema.js";
import { openDb } from "../src/store/db.js";

/** Fast retry policy so fault-injection tests take milliseconds, not seconds. */
export const FAST_RETRY = { maxRetries: 3, baseDelayMs: 5, maxDelayMs: 20, maxRetryAfterMs: 5_000 };

/** Sleep that records requested delays but waits at most a few ms. */
export function recordingSleep() {
  const delays: number[] = [];
  return {
    delays,
    sleep: (ms: number) => {
      delays.push(ms);
      return new Promise<void>((r) => setTimeout(r, Math.min(ms, 5)));
    },
  };
}

export async function setup(
  opts: {
    mock?: MockSaasOptions;
    spec?: Partial<ConnectorSpecInput>;
    provider?: PatchProvider;
    http?: Partial<HttpClientOptions>;
    hooks?: SyncHooks;
  } = {},
) {
  const mock = await startMockSaas({ rateLimit: null, ...opts.mock });
  const db = openDb(":memory:");
  const spec: ConnectorSpecInput = { ...mockBillingSpec, retry: FAST_RETRY, rateLimit: undefined, ...opts.spec };
  const service = new ConnectorService(
    db,
    [{ spec, config: { baseUrl: mock.url, username: "demo", password: "demo-secret" } }],
    opts.provider ?? new MockPatchProvider(),
    { http: { timeoutMs: 3_000, sleep: recordingSleep().sleep, ...opts.http }, hooks: opts.hooks },
  );
  return {
    mock,
    db,
    service,
    count: (stream: string) => service.destination.count(`mock_billing__${stream}`),
    close: async () => {
      await mock.close();
      db.close();
    },
  };
}
