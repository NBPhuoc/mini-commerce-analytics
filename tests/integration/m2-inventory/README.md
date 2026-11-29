# M2 inventory integration

Run from the repository root after `pnpm install --frozen-lockfile` and `pnpm --filter @mec/merchant-api... build`:

```sh
node tests/integration/m2-inventory/run.mjs
```

The test starts and removes its own pinned PostgreSQL container, bootstraps isolated roles and migrations, and uses synthetic fixtures. It exercises the exported `InventoryModule` over HTTP; the integration owner must add it to application composition and the explicit browser proxy allowlist.

M3 writers must serialize operation identity first, reauthorize and lock the actor where applicable, then lock all affected SKU IDs in UUID order and all corresponding balance rows in SKU order. The locked balance carries integer physical/reserved quantities and a decimal-string bigint version. A committed stock effect updates the balance and inserts an immutable movement snapshot, audit, operation result and both source-journal entries in one transaction; `record_changes` must be the final business SQL. Reservation behavior is intentionally not implemented here. Reasons supplied by operators must not contain personal data or secrets; movement history and idempotency responses retain the reason required by the contract.

These tests cover only the inventory portion of FR-07.C/F, T21 and relevant T57/T59 conditions. Full checkout contention, reservation/release/consume, integrated browser journeys, ledger reconciliation over an order lifecycle and S06 release acceptance remain M3/M4/M6 work.
