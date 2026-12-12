import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mockBillingSpec } from "../src/connectors/mock-billing.js";
import { createAuthenticator } from "../src/engine/auth.js";
import { HttpClient } from "../src/engine/http.js";
import { parseLinkNext } from "../src/engine/pagination.js";
import { initialToken, readPages } from "../src/engine/sync.js";
import { startMockSaas } from "../src/mock-saas/server.js";
import { parseSpec, type StreamSpec } from "../src/spec/schema.js";
import { FAST_RETRY } from "./helpers.js";

describe("parseLinkNext", () => {
  it("finds rel=next among several relations", () => {
    const h = '<https://x.test/a?page=1>; rel="prev", <https://x.test/a?page=3>; rel="next", <https://x.test/a?page=9>; rel="last"';
    expect(parseLinkNext(h)).toBe("https://x.test/a?page=3");
  });
  it("handles unquoted and multi-valued rel", () => {
    expect(parseLinkNext("<https://x.test/b>; rel=next")).toBe("https://x.test/b");
    expect(parseLinkNext('<https://x.test/c>; rel="next last"')).toBe("https://x.test/c");
  });
  it("returns null when there is no next page", () => {
    expect(parseLinkNext('<https://x.test/a?page=1>; rel="prev"')).toBeNull();
    expect(parseLinkNext(null)).toBeNull();
  });
});

describe("pagination strategies against the mock SaaS", () => {
  // Sizes chosen so offset hits an exact multiple of the page size (an empty last page).
  const sizes = { customers: 57, invoices: 40, payments: 30, events: 28 };
  let mock: Awaited<ReturnType<typeof startMockSaas>>;
  const spec = parseSpec(mockBillingSpec);
  const http = new HttpClient({ retry: FAST_RETRY });

  beforeAll(async () => {
    mock = await startMockSaas({ rateLimit: null, sizes });
  });
  afterAll(() => mock.close());

  async function readAll(stream: StreamSpec) {
    const auth = createAuthenticator(spec.auth, { username: "demo", password: "demo-secret" }, http);
    const ids: unknown[] = [];
    let pages = 0;
    for await (const page of readPages({ baseUrl: mock.url, stream, http, auth, start: initialToken(stream, null) })) {
      pages++;
      ids.push(...page.records.map((r) => (r as { id: unknown }).id));
    }
    return { ids, pages };
  }
  const stream = (name: string) => spec.streams.find((s) => s.name === name)!;
  const expectAllUnique = (ids: unknown[], n: number) => {
    expect(ids).toHaveLength(n);
    expect(new Set(ids).size).toBe(n);
  };

  it("cursor: follows next_cursor until null", async () => {
    const { ids, pages } = await readAll(stream("customers"));
    expectAllUnique(ids, 57);
    expect(pages).toBe(3); // 20 + 20 + 17
  });

  it("page number: stops at total_pages without requesting an empty page", async () => {
    const { ids, pages } = await readAll(stream("invoices"));
    expectAllUnique(ids, 40);
    expect(pages).toBe(2);
    expect(mock.control.requestsTo("/invoices").map((r) => r.query.page)).toEqual(["1", "2"]);
  });

  it("offset: advances by records received and stops on a short (here empty) page", async () => {
    const { ids, pages } = await readAll(stream("payments"));
    expectAllUnique(ids, 30);
    expect(pages).toBe(4); // 10 + 10 + 10 + 0
    expect(mock.control.requestsTo("/payments").map((r) => r.query.offset)).toEqual(["0", "10", "20", "30"]);
  });

  it("link header: follows absolute rel=next URLs", async () => {
    const { ids, pages } = await readAll(stream("events"));
    expectAllUnique(ids, 28);
    expect(pages).toBe(3);
  });

  it("incremental: sends the stored cursor as a filter param", async () => {
    const s = stream("customers");
    const token = initialToken(s, "2026-01-10T00:00:00.000Z");
    expect(token.params).toMatchObject({ updated_since: "2026-01-10T00:00:00.000Z", limit: "20" });
    const auth = createAuthenticator(spec.auth, { username: "demo", password: "demo-secret" }, http);
    const seen: string[] = [];
    for await (const page of readPages({ baseUrl: mock.url, stream: s, http, auth, start: token })) {
      seen.push(...page.records.map((r) => (r as { updated_at: string }).updated_at));
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.length).toBeLessThan(57);
    expect(seen.every((u) => u >= "2026-01-10T00:00:00.000Z")).toBe(true);
  });
});
