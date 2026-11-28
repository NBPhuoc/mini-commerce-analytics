# Issue #17 · alert Full freshness attempt · 28 November 2026

Baseline CR-001. Source `2997a11dcae8d2f46f36dc660a15c61788510138` on `issue/17-alert-live-fixture`. The coordinator authorized one isolated Full invocation and an exclusive Docker/Aspire window; exclusivity depends on other clients respecting it. The pre-existing dirty `docs/evidence/m6-17-alert-delivery.md` was preserved.

## Preflight

Node 24.22.3, pnpm 10.27.0 and Docker server 29.8.2 matched `infra/versions.lock.json`. Prepending the dedicated Windows Aspire directory selected 13.6.5. Aspire reported `[]`, Docker reported no running containers, the worktree recovery lock was absent, and the process snapshot showed no Aspire, dotnet, AppHost or Docker CLI process. Contracts and merchant API build artifact directories were present; their contents were not rebuilt or independently verified. Four stopped containers and eleven `mec-` volumes, including pilot-named volumes, were listed; names do not establish contents or ownership.

The authorized cached probe `docker run --rm --pull never --network none --read-only alpine:3.19 df -Pk /` reported 41,103,680 KiB total and 10,616,436 KiB available. Host C had 24,094,420,992 bytes free. This was comparable to the earlier cached Full attempt and considered sufficient, not a guarantee against consumption during the run.

## Single invocation

Exactly one `node tests/integration/m6-alerts/run-safe.mjs` invocation used `MEC_M6_ALERT_FULL=1` and `MEC_TEST_MEMORY_STORAGE=0`, with pinned Aspire on PATH. It exited **1** after 354.38 seconds. The sanitized wrapper reported:

- PASS M3 carts, quantity race and quote with zero-price SKU and positive fee.
- PASS M3 order creation, original deadline, durable lookup/replay and one reservation.
- PASS mock-provider outage produced a correlated payment alert.
- PASS injected Dagster failure reached its correlated redacted alert.
- PASS correlated inventory invariant signal and synthetic redaction.
- `M6_ALERT_FAILURE`: stage `freshness baseline`, category `assertion failed`.
- `M6_ALERT_CLEANUP safe`; child exit status 1.

The failure category does not establish the cause of the freshness baseline failure. The overall fixture failed; subsequent checks and NFR-06 remain open. No raw logs or secrets are included here.

## Postflight

Aspire returned `[]`, Docker showed no running containers, the worktree recovery lock was absent, and no recovery-named volume was listed. The same four stopped container IDs and eleven `mec-` volume names were listed; this does not establish their contents. A process snapshot showed no Aspire, dotnet, AppHost or Docker CLI process. The same auto-removing probe reported 10,615,688 KiB available; host C had 24,032,296,960 bytes free.

No retry, image pull, WSL command, manual cleanup, force-kill, Gitleaks scan or push was performed. Foreign resources and the pre-existing dirty evidence were not intentionally modified.
