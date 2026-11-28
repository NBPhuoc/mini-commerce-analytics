# Issue #17: isolated Full alert fixture at 6b5324e

Baseline CR-001, S06 NFR-06. On 28 November 2026 the coordinator provided an
exclusive Docker/Aspire window; this relies on cooperation from other clients.
The source commit was `6b5324ea7bb43590857208874f8ed77471f2856e` on
`issue/17-alert-live-fixture`. Existing uncommitted evidence was preserved.

Before the run, Aspire CLI 13.6.5 reported no sessions, Docker reported no
running containers, and the current worktree's recovery lock was absent. The
process snapshot found no Aspire, AppHost, dotnet or Docker CLI process. A
cached `alpine:3.19` container run with `--pull never --network none
--read-only` reported 10.1 GiB available on the Docker overlay. The workstation
used Node 24.22.3, pnpm 10.27.0 and Docker server 29.8.2. The prior retained
lock in the other worktree was not touched.

Exactly one invocation used the pinned Aspire directory on the Windows PATH,
`MEC_M6_ALERT_FULL=1` and `MEC_TEST_MEMORY_STORAGE=0`:

```text
node tests/integration/m6-alerts/run-safe.mjs
```

It completed successfully and reported all seven passes:

- M3 cart, quantity race and quote with zero-price SKU and positive fee.
- M3 order creation, original deadline, durable lookup/replay and one reservation.
- Correlated mock-provider outage payment alert.
- Correlated redacted alert for an injected Dagster failure.
- Correlated inventory invariant signal and synthetic redaction.
- Fresh correlated alert for an injected stale publication.
- Fresh Dagster alert for publisher outage while event storage remained running.

The wrapper reported `M6_ALERT_CLEANUP safe`. Postflight Aspire reported no
sessions, Docker no running containers, the current worktree lock was absent,
and no `mec-rustfs-recovery-*` volume was listed. Four stopped containers and
ten pilot-named volumes remained listed; their contents were not inspected.
No manual cleanup, retry, WSL or Gitleaks run was performed. This synthetic
fixture does not by itself close the dashboard/TLS, retention or other NFR-06
release gates.
