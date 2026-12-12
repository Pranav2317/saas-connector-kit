import type { PaginationSpec } from "../spec/schema.js";
import { getPath } from "./util.js";

/**
 * A page token fully describes the next request. It is JSON-serializable so it can be
 * written to the checkpoint table and used to resume a crashed sync.
 *  - `params`: query params merged over the stream's base params
 *  - `url`: an absolute URL to fetch as-is (link-header pagination)
 */
export interface PageToken {
  params?: Record<string, string>;
  url?: string;
}

export interface PageContext {
  body: unknown;
  headers: Headers;
  records: unknown[];
  token: PageToken;
}

export interface Paginator {
  first(): PageToken;
  /** Token for the following page, or null when the stream is exhausted. */
  next(ctx: PageContext): PageToken | null;
}

/** Parse an RFC 8288 Link header and return the rel="next" target, if any. */
export function parseLinkNext(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const m = part.match(/<([^>]+)>(.*)/);
    if (!m) continue;
    const rel = (m[2] ?? "").match(/rel\s*=\s*(?:"([^"]*)"|([^;\s]+))/i);
    const rels = (rel?.[1] ?? rel?.[2] ?? "").toLowerCase().split(/\s+/);
    if (rels.includes("next")) return m[1] ?? null;
  }
  return null;
}

export function createPaginator(spec: PaginationSpec): Paginator {
  switch (spec.type) {
    case "none":
      return { first: () => ({ params: {} }), next: () => null };

    case "page":
      return {
        first: () => ({
          params: { [spec.pageParam]: String(spec.startPage), [spec.sizeParam]: String(spec.pageSize) },
        }),
        next: ({ body, records, token }) => {
          const current = Number(token.params?.[spec.pageParam] ?? spec.startPage);
          if (spec.totalPagesPath) {
            const total = Number(getPath(body, spec.totalPagesPath));
            if (Number.isFinite(total) && current >= total) return null;
          }
          if (records.length < spec.pageSize) return null;
          return { params: { ...token.params, [spec.pageParam]: String(current + 1) } };
        },
      };

    case "offset":
      return {
        first: () => ({ params: { [spec.offsetParam]: "0", [spec.limitParam]: String(spec.limit) } }),
        next: ({ records, token }) => {
          if (records.length < spec.limit) return null;
          const offset = Number(token.params?.[spec.offsetParam] ?? 0) + records.length;
          return { params: { ...token.params, [spec.offsetParam]: String(offset) } };
        },
      };

    case "cursor": {
      const size = spec.sizeParam && spec.pageSize ? { [spec.sizeParam]: String(spec.pageSize) } : {};
      return {
        first: () => ({ params: { ...size } }),
        next: ({ body, records, token }) => {
          const cursor = getPath(body, spec.nextCursorPath);
          if (cursor === null || cursor === undefined || cursor === "" || records.length === 0) return null;
          return { params: { ...token.params, [spec.cursorParam]: String(cursor) } };
        },
      };
    }

    case "link_header": {
      const size = spec.sizeParam && spec.pageSize ? { [spec.sizeParam]: String(spec.pageSize) } : {};
      return {
        first: () => ({ params: { ...size } }),
        next: ({ headers }) => {
          const url = parseLinkNext(headers.get("link"));
          return url ? { url } : null;
        },
      };
    }
  }
}
