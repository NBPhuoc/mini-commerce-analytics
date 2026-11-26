# M6 #17 · NFR-03 load harness handoff

Baseline: CR-001, S06 1.1 NFR-03, A07 1.2 and SC03/SC05. **Not implemented or executed; the NFR-03 gate remains open.** This note is not load evidence.

The required acceptance run uses 10,000 SKUs, 10,000 customers and 100,000 historical orders, followed by 30 concurrent users for 15 minutes. The workload is 60% catalog reads, 20% operator/order reads, 10% cart writes and 10% quote/place checkout. S06 requires server-side latency: p95 reads at most 500 ms, p95 order creation at most 1.5 s excluding external provider delay, internal errors strictly below 1%, and no correctness errors. A07 additionally requires hardware, image versions, seed, cache warmup, latency histograms and a concurrent ELT run. SC03 requires a seeded, controlled-stock generator without unrepeatable random results. A short smoke run is not acceptance.

## Integration constraints discovered

- `infra/apphost/apphost.mts` enables the analytics resources only for `APP_PROFILE=full`; Core alone does not run ELT. A concurrent ELT run must consume the same isolated synthetic OLTP graph, not a second unrelated fixture. Its timing and outcome must be recorded.
- `apps/merchant-api/src/telemetry.ts` emits HTTP server spans with method and status but intentionally no route or URL. Exact per-workload server latency therefore requires a safe correlation scheme between generated requests and those spans, and a collector that does not leak credentials or personal data. Client round-trip timing is not a substitute.
- The existing Core test runner in `tests/e2e/aspire-core.mjs` refuses an existing session and generates a unique volume, but its cleanup is coupled to its own launched session. A load runner and any separate stop command need ownership proof for their exact generated session and resources; loopback addresses or name prefixes alone do not prove ownership. Never use a broad Docker prune, remove arbitrary volumes, or stop a pre-existing AppHost.
- Historical order fixtures need coherent quote, order, line, obligation, reservation, stock and journal state under the merchant schema. `scripts/seed.mjs` only seeds a scaffold item; it is not a load-data generator. Checkout must retain positive `ONLINE_MOCK` totals and preserve the order and stock invariants in S09 and ADR-16.
- The current Docker storage is reported small. No images were built, pulled or run for this task. Runtime capacity, data generation cost, cleanup after interruption, and the actual quality gate are unverified.

## Required implementation and evidence

Create the isolated harness in `tests/integration/m6-load/`, with generated credentials and only synthetic data, bounded startup/request/run timeouts, safe expiration and cleanup. Record exact counts and stock/ledger/correctness assertions before and after the run; report operation mix, sample counts, error classification, latency histograms and server-side p95 separately for reads and order placement. Preserve sanitized output outside Git. Verify the smoke and full commands on the dedicated graph only after the integration owner provides sufficient storage and the M1–M5 runtime is accepted. Record the commit, pinned tools and image digests, host resources, fixture seed, warmup, concurrent ELT interval and results. Do not claim a pass without the complete measured run and owner review.
