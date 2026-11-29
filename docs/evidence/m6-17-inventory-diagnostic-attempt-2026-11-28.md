# Issue #17 · inventory diagnostic Full attempt · 28 November 2026

Baseline CR-001. Source `c545f54c486eb711dbcfb4bea276412ca5eb8ea1` on `issue/17-alert-live-fixture`. The coordinator reported review and `pnpm verify` passed at this commit, including the workspace build, and established an exclusive Docker/Aspire window. The build was not rerun. Exclusivity depends on other clients respecting that window. The pre-existing uncommitted `docs/evidence/m6-17-alert-delivery.md` was preserved.

## Preflight

Node 24.22.3, pnpm 10.27.0 and Docker server 29.8.2 were available. The default Aspire executable was 17.0.0; prepending the dedicated Windows directory selected Aspire 13.6.5. Aspire reported no sessions, Docker no running containers, and the worktree recovery lock was absent. The process snapshot found no Aspire, dotnet or Docker CLI process. Four stopped containers and eleven `mec-` volumes, including pilot-named volumes, were present; their names do not establish contents or ownership.

The cached read-only, no-network, no-pull probe `docker run --rm --pull never --network none --read-only alpine:3.19 df -Pk /` reported 41,103,680 KiB total and 10,617,080 KiB available. Host C had 24,173,195,264 bytes free. The Docker availability was comparable to the prior cached Full attempt and was considered sufficient, not a guarantee against consumption during the run. No WSL command was used.

## Single attempt

Exactly one `node tests/integration/m6-alerts/run-safe.mjs` invocation used `MEC_M6_ALERT_FULL=1` and `MEC_TEST_MEMORY_STORAGE=0`. It exited **1**. The sanitized wrapper reported:

- PASS M3 carts, quantity race and quote with zero-price SKU and positive fee.
- PASS M3 order creation, original deadline, durable lookup/replay and one reservation.
- PASS mock-provider outage produced a correlated payment alert.
- PASS injected Dagster failure reached its correlated redacted alert.
- `M6_ALERT_FAILURE`: stage `inventory alert deadline`, category `assertion failed`.
- `M6_ALERT_CLEANUP safe`; child exit status 1.

The diagnostic does not establish the cause of the inventory alert deadline failure. The overall fixture failed; inventory alert delivery and subsequent checks are not claimed. NFR-06 remains open. No raw logs or secrets were retained in this evidence.

## Postflight

Aspire returned `[]`, Docker showed no running containers, the worktree recovery lock was absent, and no recovery-named volume was listed. The same four stopped container IDs and eleven `mec-` volume names remained; this does not establish their contents. A process snapshot found no Aspire, dotnet or Docker CLI process. The same probe reported 10,616,444 KiB available; after automatic removal, only the original four stopped containers were listed. Host C had 24,150,339,584 bytes free. An initial host free-space query failed due to an invalid filter; the subsequent filesystem-drive query succeeded.

No retry, manual cleanup, force-kill, WSL command, Gitleaks scan or push was performed.
