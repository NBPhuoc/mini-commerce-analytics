# API contracts

`openapi/v1.yaml` is the public OpenAPI 3.1 wire contract. The internal contract is intentionally pathless until internal routes are reviewed; never export it to the browser client. Admin and business routes are pending milestone DTOs.

From the repository root:

```sh
pnpm --filter @mec/contracts lint
pnpm --filter @mec/contracts generate
pnpm --filter @mec/contracts check:generated
```

`src/generated/v1.ts` is generated; edit the OpenAPI source, not generated output. `src/index.ts` exports generated types and `createApiClient`, a typed `openapi-fetch` client. Application/runtime wiring is not part of this package.

After starting a real API implementation, run `CONTRACT_BASE_URL=http://localhost:<port> pnpm --filter @mec/contracts check:runtime`. The check requests `/health/live` (200, `{"status":"ok"}`) and readiness (default 200, same body). To exercise an unavailable dependency, set `HEALTH_READY_EXPECT_STATUS=503`; readiness must then return `{"status":"unavailable"}`. The check does not start or mock an API.
