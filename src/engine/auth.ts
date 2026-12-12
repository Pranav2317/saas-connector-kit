import type { AuthSpec } from "../spec/schema.js";
import { resolveTemplate } from "../spec/schema.js";
import type { HttpClient } from "./http.js";

export type ConnectorConfig = Record<string, string | undefined>;

/** What auth contributes to each request. */
export interface AuthApplication {
  headers: Record<string, string>;
  query: Record<string, string>;
}

export interface Authenticator {
  apply(): Promise<AuthApplication>;
}

/**
 * Builds an authenticator for a spec. Secrets are only resolved here, at sync time,
 * from runtime config; they never live in the stored spec or in logs.
 */
export function createAuthenticator(auth: AuthSpec, config: ConnectorConfig, http: HttpClient): Authenticator {
  const r = (v: string) => resolveTemplate(v, config);
  switch (auth.type) {
    case "none":
      return { apply: async () => ({ headers: {}, query: {} }) };
    case "basic": {
      const token = Buffer.from(`${r(auth.username)}:${r(auth.password)}`).toString("base64");
      return { apply: async () => ({ headers: { authorization: `Basic ${token}` }, query: {} }) };
    }
    case "bearer": {
      const token = r(auth.token);
      return { apply: async () => ({ headers: { authorization: `Bearer ${token}` }, query: {} }) };
    }
    case "api_key": {
      const value = r(auth.value);
      return {
        apply: async () =>
          auth.in === "header"
            ? { headers: { [auth.name]: value }, query: {} }
            : { headers: {}, query: { [auth.name]: value } },
      };
    }
    case "oauth2_client_credentials":
      return new ClientCredentialsAuthenticator(auth, r, http);
  }
}

/**
 * OAuth2 client-credentials grant. Minimal on purpose: fetches a token, caches it
 * until shortly before expiry. No refresh tokens (the grant does not issue them).
 */
class ClientCredentialsAuthenticator implements Authenticator {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly auth: Extract<AuthSpec, { type: "oauth2_client_credentials" }>,
    private readonly r: (v: string) => string,
    private readonly http: HttpClient,
  ) {}

  async apply(): Promise<AuthApplication> {
    if (!this.token || Date.now() > this.token.expiresAt - 30_000) {
      const form = new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.r(this.auth.clientId),
        client_secret: this.r(this.auth.clientSecret),
      });
      if (this.auth.scope) form.set("scope", this.auth.scope);
      const res = await this.http.request({
        url: this.r(this.auth.tokenUrl),
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
      const body = res.body as { access_token?: string; expires_in?: number } | null;
      if (!body?.access_token) throw new Error("OAuth token endpoint returned no access_token");
      this.token = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
    }
    return { headers: { authorization: `Bearer ${this.token.value}` }, query: {} };
  }
}
