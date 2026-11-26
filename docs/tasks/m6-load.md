# M6 #17 · NFR-03 load harness

Baseline: CR-001, S06 1.1 NFR-03, A07 1.2, SC03/SC05, S09 and ADR-16. The driver is implemented at `tests/integration/m6-load/run.mjs`. A one-second loopback HTTP protocol fixture checked scope preflight, canonical versions, all four workload operations and sanitized output. The NFR-03 release performance run remains open.

## Run contract

The driver makes requests only to HTTP loopback origins declared in a protected fixture manifest. It requires the per-run `M6_LOAD_RUN_TOKEN` (minimum 32 characters) to match the manifest's SHA-256 identity and requires a distinct `runId` and `fixtureId`. Create fresh synthetic sessions immediately before preparing the manifest. Keep it, the generated account credentials and output outside Git. Credentials are read from the protected file. Preflight checks current roles and distinct synthetic account identities before the workload issues mutations. Runs longer than five minutes renew bearer access using the generated fixture passwords.

Manifest schema version 1:

```json
{
  "schemaVersion": 1,
  "fixtureId": "synthetic-fixture-identity",
  "runId": "unique-run-identity",
  "runTokenSha256": "sha256-of-M6_LOAD_RUN_TOKEN",
  "seed": "reproducible-seed",
  "cardinalities": {
    "skus": 10000,
    "customers": 10000,
    "historicalOrders": 100000
  },
  "endpoints": {
    "storefront": "http://127.0.0.1:3000",
    "admin": "http://127.0.0.1:3000"
  },
  "operatorSession": {
    "email": "m6-operator@example.test",
    "accessToken": "fixture-operator-token",
    "password": "generated-fixture-password"
  },
  "customerSessions": [
    {
      "email": "m6-customer-01@example.test",
      "accessToken": "fixture-customer-token",
      "password": "generated-fixture-password",
      "addressId": "00000000-0000-4000-8000-000000000001",
      "addressVersion": "1"
    }
  ],
  "stock": {
    "controlled": true,
    "stockedSkuIds": ["00000000-0000-4000-8000-000000000002"],
    "availableUnitsBySku": { "00000000-0000-4000-8000-000000000002": 100000 }
  }
}
```

The abbreviated example is intentionally rejected: provide 30 customer sessions. A 900-second run requires declared cardinalities of at least 10,000 SKUs, 10,000 customers and 100,000 historical orders. A shorter diagnostic needs 30 customers and one stocked SKU. Each workload SKU must declare positive stock. The declarations are trusted pre-seed evidence, not independent database counts; actual counts, stock/ledger balances and pre/post invariants still need the owning fixture's database assertions. This worktree does not own merchant schemas or a safe bulk-seed contract, so it does not fabricate historical order rows or mutate databases. Missing/undersized fixture data fails before any API request.

Generate a fresh run token before producing the fixture; the seed/fixture owner writes only its SHA-256 digest into `runTokenSha256`. For example, in PowerShell:

```powershell
$env:M6_LOAD_RUN_TOKEN = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
$env:M6_LOAD_FIXTURE = 'D:\m6-private\fixture.json'
node tests/integration/m6-load/run.mjs --smoke --out 'D:\m6-private\smoke-evidence.json'
node tests/integration/m6-load/run.mjs --out 'D:\m6-private\load-evidence.json'
```

The default is 30 workers for 900 seconds. `--smoke` runs 30 seconds; `--duration-seconds` accepts 1–900. `--out` is mandatory and must resolve outside the repository. Create the private output directory first. An existing output path is rejected. Every API request is bounded by a 10-second timeout and the run deadline; no process, container, volume or AppHost startup/cleanup is attempted. URLs must be plain HTTP loopback origins (`localhost`, `127.0.0.1` or `[::1]`), with no URL credentials, path, query or fragment.

The driver uses real API routes: public catalog list; operator order list; customer cart read/write; checkout cart update, positive `ONLINE_MOCK` quote and idempotent order placement. It preserves S09/ADR-16 by refusing non-positive quote/order totals and validating new orders begin `UNPAID`/`AWAITING_PAYMENT`. It does not mark payment, fulfill orders, or call any provider route. Account sessions and SKU inventory must already be synthetic and seeded for the isolated graph.

## Evidence boundaries

Output identifies the fixture/run/seed and reports selected 60/20/10/10 operation counts, client round-trip histograms, checkout and order-placement timing separately, error classifications and correctness errors. Server-side p95 is explicitly null/unavailable until a safe correlation and telemetry collector is composed. Client timings are not a substitute for S06 server latency thresholds.

The manifest's row counts and stock declarations are not independently queried. The driver does not capture before/after database counts, ledger/stock reconciliation, or correctness assertions beyond API response shape and online-positive order invariants. Its JSON says `nfr03Acceptance: false` and records these limitations. Evidence still needs exact database assertions, host resources, image digests, cache warmup, concurrent ELT interval/outcome, server telemetry, and owner review. The full S06/A07 gate additionally requires 15 minutes, 30 concurrent users, p95 reads ≤500 ms, p95 order creation ≤1.5 s excluding external provider delay, internal errors <1%, and zero correctness errors. Smoke is not acceptance.

## Integration dependencies

- `infra/apphost/apphost.mts` composes analytics only in `APP_PROFILE=full`; a concurrent ELT run must use the same isolated synthetic OLTP graph.
- `apps/merchant-api/src/telemetry.ts` emits spans without route/URL. Server measurements need a safe request-to-span correlation approach that does not expose credentials or personal data.
- `scripts/seed.mjs` is not the 10k/10k/100k controlled load fixture. A future seed step must use owning schemas and preserve quote/order/line/obligation/reservation/stock/journal invariants.
- The next release run requires the real scale fixture, data checks and the owning Aspire Full graph during concurrent ELT.
