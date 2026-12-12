import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuthenticator } from "../src/engine/auth.js";
import { backoffDelay, HttpClient, HttpError, parseRetryAfter, type RetryEvent } from "../src/engine/http.js";
import { startMockSaas } from "../src/mock-saas/server.js";
import { FAST_RETRY, recordingSleep } from "./helpers.js";

const basic = `Basic ${Buffer.from("demo:demo-secret").toString("base64")}`;

describe("backoffDelay", () => {
  const policy = { baseDelayMs: 100, maxDelayMs: 1_000 };

  it("grows exponentially with equal jitter bounds [d/2, d]", () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const d = 100 * 2 ** attempt;
      expect(backoffDelay(attempt, policy, () => 0)).toBe(d / 2);
      expect(backoffDelay(attempt, policy, () => 0.999999)).toBe(d);
    }
  });

  it("is capped at maxDelayMs", () => {
    expect(backoffDelay(10, policy, () => 0.999999)).toBe(1_000);
    expect(backoffDelay(10, policy, () => 0)).toBe(500);
  });
});

describe("parseRetryAfter", () => {
  it("parses delta-seconds and HTTP dates", () => {
    expect(parseRetryAfter("2")).toBe(2_000);
    expect(parseRetryAfter("0.5")).toBe(500);
    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:30 GMT", now)).toBe(30_000);
  });

  it("returns null for missing or garbage values", () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter("soon")).toBeNull();
  });
});

describe("HttpClient against the mock SaaS", () => {
  let mock: Awaited<ReturnType<typeof startMockSaas>>;
  beforeAll(async () => {
    mock = await startMockSaas({ rateLimit: null });
  });
  afterAll(() => mock.close());
  beforeEach(() => mock.control.reset());

  function client(extra: { onRetry?: (e: RetryEvent) => void; maxRetries?: number } = {}) {
    const rec = recordingSleep();
    const http = new HttpClient({
      retry: { ...FAST_RETRY, maxRetries: extra.maxRetries ?? FAST_RETRY.maxRetries },
      sleep: rec.sleep,
      random: () => 0.5,
      timeoutMs: 2_000,
      onRetry: extra.onRetry,
    });
    return { http, delays: rec.delays };
  }
  const get = (http: HttpClient, path: string) =>
    http.request({ url: `${mock.url}${path}`, headers: { authorization: basic } });

  it("retries transient 5xx with growing backoff and then succeeds", async () => {
    mock.control.injectFault({ path: "/invoices", kind: "status", status: 503, times: 2 });
    const events: RetryEvent[] = [];
    const { http, delays } = client({ onRetry: (e) => events.push(e) });
    const res = await get(http, "/invoices");
    expect(res.status).toBe(200);
    expect(res.attempts).toBe(3);
    expect(events.map((e) => e.reason)).toEqual(["HTTP 503", "HTTP 503"]);
    expect(delays[1]!).toBeGreaterThan(delays[0]!);
  });

  it("waits at least Retry-After on 429", async () => {
    mock.control.injectFault({ path: "/invoices", kind: "status", status: 429, retryAfterSeconds: 2, times: 1 });
    const { http, delays } = client();
    const res = await get(http, "/invoices");
    expect(res.attempts).toBe(2);
    expect(delays[0]).toBeGreaterThanOrEqual(2_000);
  });

  it("gives up when Retry-After exceeds what the policy allows", async () => {
    mock.control.injectFault({ path: "/invoices", kind: "status", status: 429, retryAfterSeconds: 3600, times: 1 });
    const { http } = client();
    await expect(get(http, "/invoices")).rejects.toMatchObject({ status: 429, attempts: 1 });
  });

  it("retries dropped connections and malformed JSON", async () => {
    mock.control.injectFault({ path: "/payments", kind: "drop", times: 1 });
    mock.control.injectFault({ path: "/payments", kind: "malformed", times: 1 });
    const { http } = client();
    const res = await get(http, "/payments");
    expect(res.attempts).toBe(3);
    expect((res.body as { results: unknown[] }).results.length).toBeGreaterThan(0);
  });

  it("stops after maxRetries and reports a retryable error", async () => {
    mock.control.injectFault({ path: "/invoices", kind: "status", status: 500, times: 100 });
    const { http } = client({ maxRetries: 2 });
    const err = (await get(http, "/invoices").catch((e) => e)) as HttpError;
    expect(err).toBeInstanceOf(HttpError);
    expect(err.attempts).toBe(3);
    expect(err.retryable).toBe(true);
    expect(mock.control.requestsTo("/invoices")).toHaveLength(3);
  });

  it("does not retry client errors such as 401", async () => {
    const { http } = client();
    const err = (await http
      .request({ url: `${mock.url}/invoices`, headers: { authorization: `Basic ${Buffer.from("demo:wrong").toString("base64")}` } })
      .catch((e) => e)) as HttpError;
    expect(err.status).toBe(401);
    expect(err.retryable).toBe(false);
    expect(mock.control.requestsTo("/invoices")).toHaveLength(1);
  });

  it("recovers from real token-bucket rate limiting by honoring Retry-After", async () => {
    const limited = await startMockSaas({ rateLimit: { capacity: 2, refillPerSecond: 20 } });
    try {
      let retries = 0;
      // Real (but shortened) waits so the bucket actually refills.
      const http = new HttpClient({
        retry: { ...FAST_RETRY, maxRetries: 5 },
        sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 150))),
        onRetry: () => retries++,
      });
      for (let i = 0; i < 6; i++) {
        const res = await http.request({ url: `${limited.url}/events`, headers: { authorization: basic } });
        expect(res.status).toBe(200);
      }
      expect(retries).toBeGreaterThan(0);
      expect(limited.control.log.some((l) => l.status === 429)).toBe(true);
    } finally {
      await limited.close();
    }
  });

  it("OAuth client-credentials auth fetches and reuses a token", async () => {
    const { http } = client();
    const auth = createAuthenticator(
      { type: "oauth2_client_credentials", tokenUrl: "{{config.base}}/oauth/token", clientId: "demo-client", clientSecret: "{{config.secret}}" },
      { base: mock.url, secret: "demo-client-secret" },
      http,
    );
    const a1 = await auth.apply();
    const a2 = await auth.apply();
    expect(a1.headers.authorization).toMatch(/^Bearer tok_/);
    expect(a2.headers.authorization).toBe(a1.headers.authorization);
    const res = await http.request({ url: `${mock.url}/events`, headers: a1.headers });
    expect(res.status).toBe(200);
  });

  it("fails fast on a missing config value instead of sending an empty secret", () => {
    const { http } = client();
    expect(() =>
      createAuthenticator({ type: "bearer", token: "{{config.token}}" }, {}, http),
    ).toThrow(/Missing connector config value "token"/);
  });
});
