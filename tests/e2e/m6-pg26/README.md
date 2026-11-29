# PG-26 isolated excess-capture analytics fixture

Baseline CR-001, S08 PG-14/26 and S12 T60/62. Run from the repository root after building the existing application and preparing the pinned Full dependencies:

```sh
pnpm test:m6:pg26
```

The launcher starts an isolated, memory-backed Aspire Full graph with its own random tester credential and resource name. It stops that graph on exit. It needs Docker, Aspire, the built application, and the Full Dagster image/dependencies. Do not run concurrently with another Aspire session for the same AppHost. Existing diagnostic Full configuration, if needed, must be supplied as for the standard Full harness.

The M3 synthetic fixture creates one 20,000 VND order. A declined hosted attempt is followed by a real hosted payment; the restricted provider tester then captures the declined attempt. The fixture approves and replays the excess refund, waits for confirmation, and replays the same capture scenario. Independent order-scoped queries count the merchant and provider receipts and refunds, check identities and exact values, then the actual Dagster operational job publishes twice. The published daily cash and independent cutoff reconciliation controls must agree, with the same journal revision and values on the no-change rerun. The elapsed snapshot timestamp may change on a no-change rerun.

This fixture is not evidence until executed successfully. It does not replace the M4 commerce or M5 suites, exercise the S05 multi-day golden fixture, prove concurrent pipeline behavior, or establish production/persistent-storage performance.
