# M4 #15 · Integrated exception acceptance handoff

Baseline: CR-001, S06/S08/S12 1.1 and ADR-16. This script is an acceptance candidate, not evidence of a passed runtime. It imports the existing M3 live fixture, which creates a synthetic customer, zero-price SKU, real catalog/media and ten units of stock through the browser proxies. The configured shipping fee makes each order exactly 20,000 VND.

## Harness contract

The integration owner registers `m4-exceptions` in `tests/e2e/aspire-core.mjs`, starts the actual merchant worker as well as API, storefront, Admin and Mailpit, and enables the provider tester only for this disposable isolated profile. Generate an independent random tester secret; pass the same value to the API as `MOCK_TESTER_SECRET` with `MOCK_TESTER_ENABLED=true` and `APP_ENV=test` or `demo`, and to the script as `MEC_TEST_PROVIDER_SECRET`. It must differ from every provider worker, webhook and session secret. Keep the existing independent transaction reader configured in the API. Do not print secrets, callback payloads or hosted URLs.

The current customer payment response exposes neither provider transaction ID nor provider attempt reference. The tester API requires a transaction ID and the authenticated provider lookup requires one of those same IDs. For fault cases the harness must additionally provide `MEC_TEST_MOCK_READ_URL`, a **loopback-only, read-only** connection to the isolated `mock_payment` schema with SELECT on `mock_payment.transactions`. It is used only to resolve the provider transaction for the synthetic order; the script starts a read-only transaction and never writes either schema. The tester endpoint alone creates the genuine provider receipt and signed event. Do not give this script a superuser or merchant write credential. Without the discovery connection the ordinary flows and Mailpit check run, but the script exits unsuccessfully and explicitly reports PG-11/13/32 and T53 unsatisfied. A narrowly scoped test-only provider discovery interface could remove this harness dependency; no such interface is assumed here.

After harness registration, intended isolated command:

```sh
node tests/e2e/aspire-core.mjs m4-exceptions
```

The harness supplies `STOREFRONT_BASE_URL`, `ADMIN_BASE_URL`, `MERCHANT_API_BASE_URL`, `MAILPIT_BASE_URL`, `MEC_DEMO_ADMIN_PASSWORD`, `MEC_TEST_PROVIDER_SECRET`, and `MEC_TEST_MOCK_READ_URL` to the script. It must also configure the separate API-side provider reader, tester credential and worker SMTP/queue/database connections. Direct invocation is `node tests/integration/m4-live-exceptions/run.mjs` with those same variables and already-running isolated services. URLs must resolve to loopback. The database URL must refer to the same isolated provider database as the API. Do not copy its value into evidence.

## Assertions and limits

- Paid cancellation: signed hosted capture settles 20,000 VND; customer cancellation replay returns the same result, releases the sole reservation once, creates one PAID_CANCELLATION obligation and Admin approval replay leads to one query-confirmed 20,000 VND refund. Customer cannot access Admin refunds.
- E05 / PG-16 / T52 candidate: second order reserves two units; handover moves P/R from 10/2 to 8/0 exactly once; failure and retry leave stock unchanged. A second failure, incomplete-close denial, one sellable and one unsellable inspection, retry denial after inspection, and replayed close leave P/R 9/0 with one RETURN movement. Admin approves the single 20,000 VND FAILED_DELIVERY refund; customer close/refund actions are denied. This uses HTTP through the browser API proxies, not merchant direct writes.
- PG-11/32 / T53 candidate: tester creates an actual 19,999 VND mismatch against a 20,000 VND order. Repeat injection returns the same provider event; customer/Admin/anonymous tester calls are denied. The merchant must remain unpaid, retain the reservation and create exactly one MISMATCH refund for the captured amount, then confirm that full refund.
- PG-13 candidate: cancel the hosted attempt, cancel the merchant order, inject and replay a genuine 20,000 VND late capture. The order stays cancelled/unpaid, stock stays released, and one LATE full refund is confirmed. This does not cover expiry or the exact deadline boundary.
- Mailpit: bounded polling requires an actual worker-generated OrderPlaced email for the synthetic customer. It does not claim delivery deduplication after future retries or queue loss; no fixed sleep is used as proof of absence.

Not covered by this script: PG-14 excess capture; deadline boundary and expiry half of E04/PG-12/13; cancellation/handover race and request approval T51; refund unknown/failure/concurrency PG-17–20/30 and T54; contradictory evidence PG-31; asynchronous notification replay/Redis loss T59; other E01–E04, PG and AX release cases. A successful syntax check does not satisfy any case. Full integrated runtime, expected versus actual evidence, fixture commit and the exact unsatisfied case IDs remain the integration owner's responsibility.
