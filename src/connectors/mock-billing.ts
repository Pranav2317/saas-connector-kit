import type { ConnectorSpecInput } from "../spec/schema.js";

/** Connector for the bundled mock billing SaaS. Exercises all four pagination styles. */
export const mockBillingSpec: ConnectorSpecInput = {
  id: "mock_billing",
  name: "Mock Billing SaaS",
  description: "Local mock billing API (basic auth). Customers sync incrementally on updated_at.",
  baseUrl: "{{config.baseUrl}}",
  auth: { type: "basic", username: "{{config.username}}", password: "{{config.password}}" },
  rateLimit: { requestsPerSecond: 50 },
  retry: { maxRetries: 4, baseDelayMs: 200, maxDelayMs: 5_000, maxRetryAfterMs: 30_000 },
  onBreakingDrift: "pause",
  streams: [
    {
      name: "customers",
      path: "/customers",
      recordsPath: "data",
      primaryKey: ["id"],
      pagination: { type: "cursor", cursorParam: "cursor", sizeParam: "limit", pageSize: 20, nextCursorPath: "next_cursor" },
      incremental: { cursorField: "updated_at", requestParam: "updated_since" },
    },
    {
      name: "invoices",
      path: "/invoices",
      recordsPath: "data",
      primaryKey: ["id"],
      pagination: { type: "page", pageParam: "page", sizeParam: "per_page", pageSize: 20, totalPagesPath: "total_pages" },
    },
    {
      name: "payments",
      path: "/payments",
      recordsPath: "results",
      primaryKey: ["id"],
      pagination: { type: "offset", offsetParam: "offset", limitParam: "limit", limit: 10 },
    },
    {
      name: "events",
      path: "/events",
      recordsPath: "",
      primaryKey: ["id"],
      pagination: { type: "link_header", sizeParam: "per_page", pageSize: 10 },
    },
  ],
};
