import { startMockSaas } from "./server.js";

/** Run only the mock SaaS, e.g. to point your own tools at it. */
const port = Number(process.env.MOCK_SAAS_PORT ?? 4010);
const mock = await startMockSaas({}, port);
console.log(`mock SaaS listening on ${mock.url} (user demo / demo-secret)`);
