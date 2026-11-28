# Issue #17 · Full alert freshness diagnostics at `2add54f`

Baseline CR-001. Source `2add54f82dc3691b939e0d426be57741873431d5` on `issue/17-alert-live-fixture`. The coordinator authorized one isolated Full invocation and an exclusive Docker/Aspire window; exclusivity depends on other clients respecting it. The pre-existing dirty `docs/evidence/m6-17-alert-delivery.md` was left untouched. The coordinator stated that app builds from `6f0ef18` remained valid; subsequent committed changes are test and documentation paths. Contracts and merchant API build artifact directories were present, but their contents were not independently rebuilt or verified.

## Preflight

Node 24.22.3, pnpm 10.27.0 and Docker server 29.8.2 matched `infra/versions.lock.json`. The dedicated Windows Aspire directory selected version 13.6.5. Aspire reported `[]`, Docker reported no running containers, the worktree recovery lock was absent, and the process snapshot showed no Aspire, dotnet, AppHost or Docker CLI process. Four stopped containers and eleven `mec-` volumes, including pilot-named volumes and an existing `mec-rustfs-` volume, were listed; their names do not establish ownership or contents.

The cached `docker run --rm --pull never --network none --read-only alpine:3.19 df -Pk /` probe reported 41,103,680 KiB total and 10,615,688 KiB available. Host C had 23,958,364,160 bytes free. Capacity was comparable to the previous Full attempt and considered sufficient, not a guarantee against subsequent consumption.

## Single invocation

Exactly one `node tests/integration/m6-alerts/run-safe.mjs` invocation used `MEC_M6_ALERT_FULL=1` and `MEC_TEST_MEMORY_STORAGE=0` with the pinned Aspire directory on PATH. It exited **1** after 351.01 seconds. The sanitized wrapper reported:

- PASS M3 carts, quantity race and quote with zero-price SKU and positive fee.
- PASS M3 order creation, original deadline, durable lookup/replay and one reservation.
- PASS mock-provider outage produced a correlated payment alert.
- PASS injected Dagster failure reached its correlated redacted alert.
- PASS correlated inventory invariant signal and synthetic redaction.
- `M6_ALERT_FAILURE`: stage `freshness baseline`, category `assertion failed`.
- `M6_ALERT_CLEANUP safe`; child exit status 1.

No additional freshness diagnostic was emitted. The failure category does not establish the underlying cause. The overall fixture failed; later checks and NFR-06 remain open. No raw logs or secrets are included.

## Offline follow-up

The `freshness baseline` stage also covered the publication run ID assertion,
matching log-record identity assertions, and the publication stale-flag
assertion. No saved diagnostic distinguishes them in this run. PostgreSQL 16
single-user mode on a disposable local cluster showed `false::text` returns
`false`, whereas the fixture expected `f`; the same mismatch affected the
restore verification. The fixture now selects the native boolean, whose
`psql -qAt` representation is `f`, without weakening either assertion. Fixed
stage labels distinguish these checks in a future run. This establishes a
fixture defect, not which assertion caused the recorded failure. No live
alert or NFR-06 acceptance is claimed.

## Postflight

Aspire returned `[]`, Docker showed no running containers, the worktree recovery lock was absent, and the process snapshot showed no Aspire, dotnet, AppHost or Docker CLI process. The same four stopped container IDs and eleven `mec-` volume names were listed, including the pre-existing `mec-rustfs-` volume; this does not establish their contents. The same auto-removing probe reported 10,615,036 KiB available; host C had 24,204,156,928 bytes free.

No retry, image pull, WSL command, manual cleanup, force-kill, Gitleaks scan or push was performed. Pre-existing stopped containers, volumes, locks and dirty evidence were not intentionally modified.
