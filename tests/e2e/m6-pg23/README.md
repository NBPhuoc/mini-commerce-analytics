# PG-23 shared API restart fixture

From a dedicated worktree with built applications, pinned Aspire 13.6.5, Docker and the Full graph dependencies prepared, run:

```sh
node tests/e2e/m6-pg23/run.mjs
```

Do not run while another session owns this worktree's AppHost. The existing isolated Full recovery launcher creates synthetic data and its own resources, verifies ownership, and cleans up only its fixture. The relay rejects the merchant webhook and reconciliation jobs while the API remains available. The test checks a persisted provider capture and 503, same-key payment attempt replay, customer status and unrelated catalog access. Native Aspire resource commands stop and start only the shared merchant API, with worktree, session and PostgreSQL ownership checks. The same fixture database retains the event; after reopening the webhook, the normal scheduler retries without changing the retry clock. Identity, payload hash, amount, delivery and merchant settlement counts are checked against database rows.

The scope is a local webhook-only 503 fixture and restart of its shared API. The run keeps the normal retry clock and original payment deadline. Keep fixture credentials, callback bodies and hosted URLs out of stored evidence.
