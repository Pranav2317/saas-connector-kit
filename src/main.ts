import { resolve } from "node:path";
import { createApi } from "./api/app.js";
import { connectorsFromEnv } from "./connectors/index.js";
import { patchProviderFromEnv } from "./drift/llm.js";
import { startMockSaas } from "./mock-saas/server.js";
import { ConnectorService } from "./service.js";
import { openDb } from "./store/db.js";

try {
  process.loadEnvFile();
} catch {
  // no .env file: defaults below apply
}

const env = process.env;
const apiPort = Number(env.API_PORT ?? 4000);
const mockPort = Number(env.MOCK_SAAS_PORT ?? 4010);
const dbPath = resolve(env.DATABASE_PATH ?? "./data/warehouse.db");

const mock = await startMockSaas(
  { users: { [env.MOCK_SAAS_USERNAME ?? "demo"]: env.MOCK_SAAS_PASSWORD ?? "demo-secret" } },
  mockPort,
);
const db = openDb(dbPath);
const provider = patchProviderFromEnv(env);
const service = new ConnectorService(db, connectorsFromEnv(env, mock.url), provider);
const app = createApi(service, { staticDir: resolve("public") });

const server = app.listen(apiPort, "127.0.0.1", () => {
  console.log(`mock SaaS      ${mock.url}  (control plane at ${mock.url}/__control)`);
  console.log(`API + status   http://127.0.0.1:${apiPort}`);
  console.log(`warehouse db   ${dbPath}`);
  console.log(`patch provider ${provider.name}`);
  console.log(`connectors     ${service.connectorIds().join(", ")}`);
});

const shutdown = async () => {
  server.close();
  await service.idle();
  await mock.close();
  db.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
