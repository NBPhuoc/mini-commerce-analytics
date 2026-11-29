# M6 #17 · NFR-03 load harness

Baseline CR-001, S06 1.1 NFR-03, A07 1.2, SC03/SC05, S09 and ADR-16. The Full harness starts its own isolated Aspire graph, seeds PostgreSQL, warms the Storefront and Admin read paths, runs the client and executes the operational Dagster job within the load interval. It also reconciles a new publication against the source after the load ends. [Current release evidence](../evidence/m6.md) records the verified scope.

## Full graph execution

Run `pnpm verify` first to build the host services. Set an absolute path to a fresh results file outside the repository. Use `--smoke` for 30 seconds with 100 SKUs, 30 Customers and 1,000 orders, or omit it for 30 concurrent users over 15 minutes with 10,000 SKUs, 10,000 Customers and 100,000 historical orders.

```powershell
pnpm test:m6:load --smoke --out "$env:TEMP\mec-m6-smoke.json"
pnpm test:m6:load --out "$env:TEMP\mec-m6-full.json"
```

The harness supplies short-lived credentials and deletes its temporary manifest. The database name and Docker labels bind SQL seeding and Dagster execution to the run. Use `MEC_TEST_MEMORY_STORAGE=0` in the launch environment to measure ordinary database and object storage. The reported image IDs and storage mode distinguish the standard build from diagnostic runs. Thresholds are 500 ms read p95, 1,500 ms order placement p95, below 1% internal errors, zero correctness errors and exact PostgreSQL and published ledger reconciliation. Server timings cover the catalog and admin/order reads and use order-placement spans for creation. [Synthetic seed and ledger contract](../../tests/integration/m6-load/scale-seed.md)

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

Provide 30 customer sessions. The example abbreviates the array. A 900-second run requires declared cardinalities of at least 10,000 SKUs, 10,000 customers and 100,000 historical orders. A shorter diagnostic needs 30 customers and one stocked SKU. Each workload SKU must declare positive stock. The standalone client validates the manifest before any API request. The Full harness separately queries PostgreSQL for source counts and balances.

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

The standalone client file reports the run identity, selected and completed 60/20/10/10 operation counts, client latency histograms and error classifications. For server p95, database invariants and Dagster overlap, use the Full evidence file. The loopback collector accepts only its run credential and KPI traces registered by the workload. It records durations and counts without raw request or response content. Smoke executes the same checks at reduced volume and duration.
