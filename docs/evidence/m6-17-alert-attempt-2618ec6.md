# Issue #17 isolated alert fixture attempt · 28 November 2026

Baseline CR-001, S06 NFR-06, A06 and SC05. Source commit
`2618ec603348c60c20ef4ccf99bbdd4ce90f318e`, branch
`issue/17-alert-live-fixture`. This is diagnostic evidence, not acceptance.

The coordinator granted an exclusive Docker/Aspire window and instructed other
agents not to use Docker or Aspire. This is an operational assumption, not an
isolation mechanism against non-cooperating clients. Before launch, Node
24.22.3, pnpm 10.27.0, Docker server 29.8.2 and Aspire 13.6.5 matched the
pins. The pinned Aspire directory was prepended with the Windows `;` separator.
Aspire reported no sessions, Docker reported no running containers, and the
alert fixture lock was absent. No Aspire, Docker CLI or dotnet process was
present; the observed Node processes had no command line matching the alert
fixture, apphost, Aspire, Docker or recovery. Four stopped containers and ten
pilot-named volumes existed. The earlier frozen install and full build at
`4f9b298` are recorded in [the investigation](m6-17-alert-delivery.md#full-preflight-blocked--28-november-2026);
the subsequent source changes before this attempt were confined to the alert
fixture and its documentation.

Exactly one invocation of `node tests/integration/m6-alerts/run-safe.mjs` used
`MEC_M6_ALERT_FULL=1` and `MEC_TEST_MEMORY_STORAGE=0`. The safe wrapper
reported the M3 cart/quote and order/reservation checks passed and a correlated
payment alert from the mock-provider outage. It then reported
`M6_ALERT_FAILURE {"stage":"pipeline alert deadline","category":"assertion failed"}`,
`M6_ALERT_CLEANUP safe`, and child exit status 1. The overall fixture failed.
The sanitized diagnostic does not establish the underlying cause, and no
pipeline failure delivery or subsequent alert checks are claimed.

Afterward Aspire reported no sessions, Docker reported no running containers,
the alert lock was absent and no recovery-named RustFS volume remained. The
same four stopped container IDs and ten pilot-named volumes were present; the
total volume count was 85. No manual cleanup, adoption, retry, broad prune or
Gitleaks scan was performed. Existing uncommitted evidence was preserved.
NFR-06 remains open, including the remaining alert checks and dashboard/TLS
and retention requirements.
