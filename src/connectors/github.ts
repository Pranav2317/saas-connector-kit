import type { ConnectorSpecInput } from "../spec/schema.js";

/**
 * Example spec for a real public API: GitHub REST v3, unauthenticated.
 * Unauthenticated calls are limited to 60 requests/hour per IP, so the spec keeps
 * pages large and the client throttle low. Not used by tests (they stay offline).
 * Set GITHUB_TOKEN to switch to bearer auth via src/connectors/index.ts.
 */
export const githubSpec: ConnectorSpecInput = {
  id: "github_public",
  name: "GitHub public REST API",
  description: "Repositories of a public org and issues of one repo (link-header pagination, since= incremental).",
  baseUrl: "https://api.github.com",
  auth: { type: "none" },
  headers: { "x-github-api-version": "2022-11-28", "user-agent": "saas-connector-kit-example" },
  rateLimit: { requestsPerSecond: 1 },
  retry: { maxRetries: 3, baseDelayMs: 1_000, maxDelayMs: 30_000, maxRetryAfterMs: 120_000 },
  onBreakingDrift: "pause",
  streams: [
    {
      name: "repos",
      path: "/orgs/expressjs/repos",
      params: { type: "public", sort: "full_name" },
      primaryKey: ["id"],
      pagination: { type: "link_header", sizeParam: "per_page", pageSize: 100 },
    },
    {
      name: "issues",
      path: "/repos/expressjs/morgan/issues",
      params: { state: "all", sort: "updated", direction: "asc" },
      primaryKey: ["id"],
      pagination: { type: "link_header", sizeParam: "per_page", pageSize: 100 },
      incremental: { cursorField: "updated_at", requestParam: "since" },
    },
  ],
};
