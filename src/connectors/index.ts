import type { ConnectorConfig } from "../engine/auth.js";
import type { ConnectorSpecInput } from "../spec/schema.js";
import { githubSpec } from "./github.js";
import { mockBillingSpec } from "./mock-billing.js";

export interface ConnectorDefinition {
  spec: ConnectorSpecInput;
  /** Runtime config (base URLs, credentials). Kept out of the spec and never returned by the API. */
  config: ConnectorConfig;
}

export function connectorsFromEnv(env: NodeJS.ProcessEnv, mockSaasUrl: string): ConnectorDefinition[] {
  const defs: ConnectorDefinition[] = [
    {
      spec: mockBillingSpec,
      config: {
        baseUrl: mockSaasUrl,
        username: env.MOCK_SAAS_USERNAME ?? "demo",
        password: env.MOCK_SAAS_PASSWORD ?? "demo-secret",
      },
    },
  ];
  if (env.ENABLE_GITHUB_CONNECTOR === "true") {
    const spec: ConnectorSpecInput = env.GITHUB_TOKEN
      ? { ...githubSpec, auth: { type: "bearer", token: "{{config.token}}" } }
      : githubSpec;
    defs.push({ spec, config: { token: env.GITHUB_TOKEN } });
  }
  return defs;
}
