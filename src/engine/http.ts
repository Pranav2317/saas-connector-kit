import type { RetryPolicy } from "../spec/schema.js";
import { sleep as realSleep } from "./util.js";

export interface HttpRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  headers: Headers;
  body: unknown;
  /** Total attempts, including the successful one. */
  attempts: number;
}

export class HttpError extends Error {
  constructor(
    message: string,
    public readonly status: number | null,
    public readonly attempts: number,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface RetryEvent {
  url: string;
  attempt: number;
  reason: string;
  delayMs: number;
}

export interface HttpClientOptions {
  retry: RetryPolicy;
  /** Client-side throttle so we stay under the source's limit instead of bouncing off 429s. */
  requestsPerSecond?: number;
  timeoutMs?: number;
  /** Injected for deterministic tests. */
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
  onRetry?: (e: RetryEvent) => void;
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * Exponential backoff with "equal jitter": half the window is fixed, half is random.
 * Keeps a guaranteed minimum wait (so we actually back off) while still spreading
 * out clients that failed at the same moment.
 */
export function backoffDelay(
  attempt: number,
  policy: Pick<RetryPolicy, "baseDelayMs" | "maxDelayMs">,
  random: () => number = Math.random,
): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
  const half = exp / 2;
  return Math.round(half + random() * half);
}

/** Retry-After is either delta-seconds or an HTTP date. Returns ms, or null if absent/invalid. */
export function parseRetryAfter(header: string | null, now: number = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - now);
}

export class HttpClient {
  private nextSlot = 0;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: HttpClientOptions) {
    this.random = opts.random ?? Math.random;
    this.sleep = opts.sleep ?? realSleep;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** Simple spacing limiter: requests are released at most every 1000/rps ms. */
  private async throttle(): Promise<void> {
    const rps = this.opts.requestsPerSecond;
    if (!rps) return;
    const interval = 1000 / rps;
    const now = Date.now();
    const slot = Math.max(now, this.nextSlot);
    this.nextSlot = slot + interval;
    if (slot > now) await this.sleep(slot - now);
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    let attempt = 0;
    for (;;) {
      attempt++;
      await this.throttle();
      let failure: { reason: string; status: number | null; retryAfterMs: number | null };
      try {
        const res = await this.fetchImpl(req.url, {
          method: req.method ?? "GET",
          headers: { accept: "application/json", ...req.headers },
          body: req.body,
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
        });
        if (res.ok) {
          const text = await res.text();
          let body: unknown;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            // A truncated/garbled 200 is a transient fault from the pipeline's point of view.
            failure = { reason: "invalid JSON in response body", status: res.status, retryAfterMs: null };
            if (!(await this.shouldRetry(req, attempt, failure))) {
              throw new HttpError(`${req.url}: ${failure.reason}`, res.status, attempt, true);
            }
            continue;
          }
          return { status: res.status, headers: res.headers, body, attempts: attempt };
        }
        const detail = (await res.text().catch(() => "")).slice(0, 200);
        if (!RETRYABLE_STATUS.has(res.status)) {
          throw new HttpError(`${req.url}: HTTP ${res.status} ${detail}`.trim(), res.status, attempt, false);
        }
        failure = {
          reason: `HTTP ${res.status}`,
          status: res.status,
          retryAfterMs: parseRetryAfter(res.headers.get("retry-after")),
        };
      } catch (err) {
        if (err instanceof HttpError) throw err;
        const e = err as Error & { cause?: { code?: string } };
        failure = {
          reason: e.name === "TimeoutError" ? "timeout" : `network error (${e.cause?.code ?? e.message})`,
          status: null,
          retryAfterMs: null,
        };
      }
      if (!(await this.shouldRetry(req, attempt, failure))) {
        throw new HttpError(
          `${req.url}: ${failure.reason} after ${attempt} attempt(s)`,
          failure.status,
          attempt,
          true,
        );
      }
    }
  }

  /** Decide whether to retry; if so, wait the right amount and return true. */
  private async shouldRetry(
    req: HttpRequest,
    attempt: number,
    failure: { reason: string; retryAfterMs: number | null },
  ): Promise<boolean> {
    const { retry } = this.opts;
    if (attempt > retry.maxRetries) return false;
    let delayMs = backoffDelay(attempt - 1, retry, this.random);
    if (failure.retryAfterMs !== null) {
      // The server told us when to come back; trust it (within reason) over our own guess.
      if (failure.retryAfterMs > retry.maxRetryAfterMs) return false;
      delayMs = Math.max(delayMs, failure.retryAfterMs);
    }
    this.opts.onRetry?.({ url: req.url, attempt, reason: failure.reason, delayMs });
    await this.sleep(delayMs);
    return true;
  }
}
