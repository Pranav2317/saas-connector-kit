# SaaS Connector Kit

A TypeScript framework for building **reliable SaaS-to-warehouse connectors** from a declarative spec: auth, pagination, retries with backoff, resumable checkpointed syncs, idempotent upserts into SQLite, and **schema-drift detection** that proposes a spec patch and waits for a human to approve it.

**Why:** writing a connector is the easy part. Keeping it correct for months while the source API rate-limits you, drops connections and renames fields, with nobody watching, is the hard part. This project is a small, tested model of that problem.

Everything runs offline: a bundled mock SaaS (Express) serves the data, with switches for rate limiting, injected faults and schema changes.

## Features

- **Declarative connector spec** (validated with zod): auth (`none`, `basic`, `bearer`, `api_key` in header or query, `oauth2_client_credentials`), streams, record path, primary key, incremental cursor, field mappings and casts. Secrets are not stored in the spec. They are referenced as `{{config.key}}` and resolved at sync time.
- **Four pagination strategies**: page number (with optional `total_pages`), offset/limit, cursor (`next_cursor` in the body) and RFC 8288 `Link` header. A loop guard stops a source that keeps returning the same page.
- **HTTP engine**: retries on 408/425/429/5xx, network errors, timeouts and malformed JSON. Exponential backoff with equal jitter, `Retry-After` support (delta-seconds or HTTP date, with a cap), a client-side request throttle, and no retries on other 4xx errors.
- **Checkpointing**: each page's rows and the next-page token are committed in **one SQLite transaction**. If a sync crashes or the source fails, the next run resumes from the last committed page. The incremental cursor only advances after the whole stream completes.
- **Normalization and loading**: nested objects are flattened to `parent__child` columns, arrays are stored as JSON, and booleans as 0/1. Each stream gets one table, upserted on its primary key (composite keys work too). New fields become new columns automatically.
- **Schema drift**: each stream keeps a baseline schema.
  - *Additive* changes (new fields) are auto-applied and logged.
  - *Breaking* changes (field removed, renamed or retyped) are caught on the **first page, before anything is loaded**. The stream pauses (configurable), a drift event is recorded, and a **patch provider** proposes a spec patch (`map_field` / `cast_field`). Renames are detected using **value evidence**: does the new field hold the same values the warehouse already has in the old column for the same primary keys?
  - Proposals are validated (zod plus a dry-run apply) and only take effect when a human **approves** them, which creates a new spec version. **Rejecting** accepts the new shape as-is.
- **Patch providers**: a deterministic mock by default. An optional OpenAI-compatible provider can be enabled through env vars. Its output is treated as untrusted input.
- **REST API and status page**: list connectors, trigger syncs (async `202` or `?wait=true`), view runs (rows, pages, retries, duration, per-stream status), and review drift events. A single static HTML page polls the API.
- **Example real connector**: a GitHub public REST API spec (link-header pagination, `since=` incremental). It is off by default and not used by tests.

## Architecture

```mermaid
flowchart LR
  subgraph Source
    M[Mock SaaS<br/>Express<br/>basic auth / OAuth<br/>rate limit, faults,<br/>schema changes]
  end

  subgraph Engine
    A[Authenticator] --> H[HttpClient<br/>retry + backoff + jitter<br/>Retry-After, throttle]
    H --> P[Paginator<br/>page / offset / cursor / link]
    P --> N[Normalizer<br/>flatten, fieldMap, casts,<br/>schema inference]
    N --> D{Drift check<br/>first page vs baseline}
    D -- ok / additive --> L[SqliteDestination<br/>ALTER ADD COLUMN, upsert by PK]
    D -- breaking --> DS[DriftService]
  end

  DS --> LLM[PatchProvider<br/>mock or OpenAI-compatible]
  DS --> MS
  L -- same transaction --> CP[(checkpoint)]

  subgraph SQLite file
    T[(stream tables)]
    MS[(_meta_ tables:<br/>spec versions, runs,<br/>checkpoints, state, drift)]
  end
  L --> T
  CP --> MS

  API[REST API + status page] --> SVC[ConnectorService]
  SVC --> Engine
  SVC --> DS
  M <-- HTTP --> H
```

Sync flow for one stream:

```
load state (cursor, baseline schema) + checkpoint
start token = checkpoint.next ?? first page (+ updated_since=cursor)
for each page:
    fetch (retries) -> records -> normalize -> infer page schema
    if first page and breaking drift vs baseline: record event (+ proposal), pause stream, stop
    ensure table columns
    BEGIN; upsert rows; save checkpoint(next token, max cursor so far); COMMIT
on completion: clear checkpoint, advance cursor, record any additive drift
```

## Project layout

```
src/
  spec/schema.ts          connector spec (zod), validation, {{config.x}} templates
  engine/http.ts          HttpClient: retry, backoff+jitter, Retry-After, throttle
  engine/auth.ts          basic / bearer / api key / OAuth client credentials
  engine/pagination.ts    page / offset / cursor / link-header paginators
  engine/schema.ts        flatten, fieldMap/casts, type inference
  engine/sync.ts          readPages() + SyncEngine (checkpoints, incremental, drift hook)
  destination/sqlite.ts   table creation, additive evolution, upserts
  drift/detector.ts       pure diff: added / removed / type changes / rename candidates
  drift/patch.ts          patch operations, validation, apply
  drift/llm.ts            PatchProvider interface, mock + OpenAI-compatible
  drift/service.ts        drift events, approve / reject workflow
  store/                  SQLite setup (node:sqlite) and metadata repository
  connectors/             mock billing spec, GitHub example spec
  mock-saas/              offline fake SaaS with control plane
  api/app.ts              Express REST API
  main.ts                 starts mock SaaS + API
public/index.html         status page (no build step)
scripts/demo.ts           scripted end-to-end walkthrough
test/                     Vitest suites (all run against the mock SaaS)
```

## Running it

Requires Node 22.13+ (uses the built-in `node:sqlite`). Developed on Node 24.

```bash
npm install
cp .env.example .env      # optional, defaults work without it
npm run dev               # mock SaaS on :4010, API + status page on :4000
```

Open http://localhost:4000 and press **Sync now**.

To see drift and faults, change the mock source in another terminal:

```bash
# upstream renames a field and adds another
curl -X POST localhost:4010/__control/schema/customers -H 'content-type: application/json' \
     -d '{"rename":{"email":"email_address"},"add":{"loyalty_tier":"gold"}}'
curl -X POST localhost:4010/__control/touch/customers -H 'content-type: application/json' -d '{"count":3}'

# make invoices flaky for two requests
curl -X POST localhost:4010/__control/faults -H 'content-type: application/json' \
     -d '{"path":"/invoices","kind":"status","status":503,"times":2}'
```

Sync again. The customers stream pauses and a drift event with a proposed patch appears. Approve it on the page (or `POST /api/drift-events/:id/approve`) and sync once more.

Other commands:

```bash
npm run demo        # scripted walkthrough in memory: faults, crash/resume, incremental, drift -> approve
npm run build       # tsc -> dist/
npm start           # run the built version
npm run mock-saas   # only the mock SaaS
```

### REST API

| Method | Path | Notes |
|---|---|---|
| GET | `/api/connectors` | connectors, streams, row counts, cursors, pending drift count |
| GET | `/api/connectors/:id` | plus current spec and spec version history (no secrets) |
| POST | `/api/connectors/:id/sync` | body `{streams?, fullRefresh?}`. Returns `202 {runId}`, or the run with `?wait=true`. Returns `409` if a sync is already running |
| GET | `/api/connectors/:id/streams/:stream/rows?limit=` | preview loaded rows |
| GET | `/api/runs?connector=&limit=` / `/api/runs/:id` | rows, pages, retries, duration, per-stream stats |
| GET | `/api/drift-events?connector=&status=` / `/api/drift-events/:id` | diff, rename evidence, proposal |
| POST | `/api/drift-events/:id/approve` / `reject` | body `{reviewer}`. Approve creates a new spec version |

### Mock SaaS

| Resource | Pagination | Notes |
|---|---|---|
| `/customers` | cursor (keyset on `updated_at,id`) | `updated_since` filter (inclusive), nested `company`, `tags` array |
| `/invoices` | page + `total_pages` | integer ids, `line_items` array |
| `/payments` | offset/limit | records under `results` |
| `/events` | `Link: <...>; rel="next"` | body is a bare array |

Auth: basic (`demo` / `demo-secret`) or a bearer token from `POST /oauth/token` (client credentials). The token bucket rate limiter returns `429` with `Retry-After`. The `/__control` endpoints inject faults (`status`, `drop` connection, `malformed` JSON), apply schema changes (`rename`, `add`, `remove`, `stringify`), touch records, and reset the source.

## Tests

```bash
npm test
```

There are 57 tests in 7 files, all run against a real mock SaaS on an ephemeral port with an in-memory SQLite database:

- `http.test.ts`: backoff bounds, `Retry-After` parsing, retries on 5xx, 429, dropped connections and malformed JSON, giving up after the retry budget, no retry on 401, recovery from real token-bucket rate limiting, OAuth token caching.
- `pagination.test.ts`: all four strategies return every record exactly once, page counts are as expected (including an exact-multiple offset that ends on an empty page), the incremental filter param is sent, and Link-header parsing works.
- `checkpoint.test.ts`: the source drops page 3 beyond the retry budget, then the next run resumes at page 3 without refetching pages 1 and 2. A simulated process crash mid-stream on cursor pagination resumes correctly, and the cursor is not advanced on failure. `fullRefresh` ignores checkpoints.
- `upsert.test.ts`: normalization, idempotent upserts, composite keys, added columns, a repeated full sync creates no duplicates, and incremental syncs pick up only changed rows.
- `drift.test.ts`: the pure detector, patch application, and end-to-end flows: rename leads to pause, proposal, approve and recovery; additive changes are auto-applied; a type change leads to a cast; reject accepts the new shape; `onBreakingDrift=continue` loads anyway; a malformed provider output cannot be approved.
- `api.test.ts`: endpoints, `202`/`409` behaviour, the drift review over HTTP, validation errors, and that the API never echoes credentials.
- `spec.test.ts`: spec validation messages and the OpenAI-compatible provider with a stubbed `fetch`.

## Design decisions and trade-offs

- **Checkpoint and data in the same database and transaction.** A page's rows and the token for the next page are committed atomically, so a crash can at worst re-fetch one page, and the upsert makes that replay harmless. The cost is that the destination must support transactions alongside the metadata. A real warehouse would need staging tables or idempotent merge keys to get the same guarantee.
- **Pause on breaking drift, before loading.** Loading half-renamed data quietly is worse than loading nothing. Pausing keeps the cursor and checkpoint untouched, so after approval the sync continues exactly where it stopped. It can be switched to `continue` for each connector.
- **Patches are a closed set of operations, not free-form spec rewrites.** `map_field` and `cast_field` cover the common upstream changes and are easy to review. The proposal (from a rule-based or LLM provider) is schema-validated and dry-run applied before it is stored, and it only takes effect after a human approves it. Every approval creates a new spec version with a reason.
- **Rename detection prefers evidence over names.** It compares the values of the candidate new field with the values already in the warehouse for the same primary keys. Name similarity is only a fallback.
- **Inclusive incremental filter (`>=`) plus upserts.** Records sharing the boundary timestamp are never skipped. The cost is that each incremental run re-reads a few boundary rows.
- **`node:sqlite` instead of a native addon.** No native build step on any OS. It is synchronous, which is fine for a single-process engine.
- **Equal-jitter backoff** keeps a minimum wait (half the window) so retries really back off, while still spreading out clients that failed together.

## Known limitations

- Drift detection uses the records it sees. A field that is absent (not just null) from every record in the first page is reported as removed, and an incremental sync that returns zero records checks nothing. Sources that omit null fields would need per-field "seen in N runs" tracking.
- Flattening creates one wide table per stream. There are no child tables for arrays.
- Schema evolution is additive only. Columns are never dropped or retyped automatically.
- Streams within a connector sync sequentially, and there is one sync per connector at a time (checked in memory, so it covers a single process only).
- The OAuth support is client credentials only. There is no authorization-code flow or refresh tokens.
- Link-header parsing splits on commas, so URLs that themselves contain commas are not supported.
- The API has no authentication. It is meant to run on localhost.

## What's next

- Per-stream concurrency with a shared rate-limit budget.
- Contract tests that replay recorded real-API fixtures through a spec.
- A drift "canary": periodically fetch one page of each stream to catch changes before the scheduled sync.
- More patch operations (`extract_path` for nested moves, `split`/`merge` fields).
- A Postgres or DuckDB destination behind the same interface.
