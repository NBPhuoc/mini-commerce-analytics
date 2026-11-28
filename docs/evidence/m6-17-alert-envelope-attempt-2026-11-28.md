# Issue #17 · alert envelope Full attempt · 28 November 2026

Baseline CR-001. Source `2061976fe070f1efe102f9d8d0be3b53be74611b` on `issue/17-alert-live-fixture`; the coordinator reported that workspace `pnpm verify` had passed and granted an exclusive Docker/Aspire window. The pre-existing uncommitted `docs/evidence/m6-17-alert-delivery.md` was preserved. Exclusivity depends on other clients respecting the window.

## Preflight

The pinned Aspire directory was prepended to the Windows PATH. Aspire reported 13.6.5, Node 24.22.3, pnpm 10.27.0 and Docker server 29.8.2, matching `infra/versions.lock.json`. Aspire sessions were `[]`; Docker showed no running containers; the worktree recovery lock was absent; and the process snapshot showed no Aspire, dotnet, AppHost or Docker CLI process. Four foreign stopped containers and eleven `mec-` volumes, including pilot-named volumes, were present and preserved; their names do not establish contents or ownership.

A locally available image was used without network, pull or writable root filesystem:

```text
docker run --rm --read-only --network none --pull never alpine:3.19 df -Pk /
overlay: 41,103,680 KiB total, 28,372,468 KiB used, 10,617,728 KiB available
```

Host C had 23,925,477,376 bytes free. Capacity was considered sufficient for this cached attempt, not a guarantee against later consumption. No WSL command was used.

## Single attempt

Exactly one `node tests/integration/m6-alerts/run-safe.mjs` invocation used `MEC_M6_ALERT_FULL=1` and `MEC_TEST_MEMORY_STORAGE=0`. It exited **1**. The sanitized wrapper reported:

- PASS M3 carts, quantity race and quote with zero-price SKU and positive fee.
- PASS M3 order creation, original deadline, durable lookup/replay and one reservation.
- PASS mock-provider outage produced a correlated payment alert.
- PASS injected Dagster failure reached its correlated redacted alert.
- `M6_ALERT_FAILURE`: stage `inventory invariant`, category `assertion failed`.
- `M6_ALERT_CLEANUP safe`.

The failure category does not identify the underlying assertion or cause. The overall fixture did not pass; remaining fixture checks and NFR-06 remain open. No raw logs were captured or reported.

## Postflight

Aspire returned `[]`, Docker showed no running containers, and the worktree recovery lock was absent. The same four stopped container IDs and eleven `mec-` volume names remained; no recovery-named volume was listed. A process snapshot found no Aspire, dotnet, AppHost or Docker CLI process. These observations do not establish resource contents or prevent later activity.

The same read-only, no-network, no-pull probe reported 41,103,680 KiB total, 28,373,112 KiB used and 10,617,084 KiB available. After its automatic removal, only the four original stopped containers were listed. Host C had 23,886,069,760 bytes free. No retry, manual cleanup, force-kill, WSL command or push was performed.
