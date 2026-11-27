# M0 blocker evidence · 26 November 2026

Baseline CR-001 on main 2bb7dc8. These checks use the project’s pinned images, synthetic data and isolated resources. [SC05](../baseline/scaffolding/sc05.md) and [SC06](../baseline/scaffolding/sc06.md) define the scaffold and feasibility criteria.

## Issue #7 · PostgreSQL and provider spiking

- **SP-01.** PostgreSQL 17.12 exposed two real committed transaction timestamps before tracking was disabled and re-enabled across clean restarts. Both history lookups then returned NULL. A timestamp materialized before loss produced one settlement under the original deadline. The unmaterialized receipt went to manual reconciliation and released once, including after another recovery attempt. The administrative history-loss test does not measure natural vacuum retention or XID wraparound. [Fixture and settings](../../tests/spikes/oltp/sp01/EVIDENCE.md) · [PostgreSQL timestamp semantics](https://www.postgresql.org/docs/17/functions-info.html)
- **SP-02.** A committed bulk transaction produced four distinct changed keys, including a tombstone. The repeatable-read snapshot preserved its cutoff while later writes committed, the rolled-back changes remained absent, and two rebuilds reconciled with the independent source query at three live rows and sum 29. The integration run measured 800 writes by eight writers, p95 14.53 ms and 506 sampled lock-wait observations. These measurements describe the local synthetic fixture. [Journal evidence](../../tests/spikes/oltp/sp02/EVIDENCE.md)
- **SP-03/04.** The provider fixture uses separate roles and pools, an authenticated merchant-scoped worker lookup and a signed callback. It removed a real waiting BullMQ job, restarted the fixture API and observed automatic re-enqueue with the same job/event ID. A simulated lost acknowledgement triggered replay with one merchant inbox effect. After fixing a fixture process shutdown hang, the suite passed three consecutive runs with two tests each. The spike uses explicit lost-job removal and an isolated controlled restart. Production worker/reconnection, relay leases and settlement integration remain M4 validation. [Provider evidence](../../tests/spikes/provider/README.md) · [BullMQ custom job IDs](https://docs.bullmq.io/guide/jobs/job-ids)

## Issue #9 · warehouse and merchant BI boundary

- **Same cutoff.** Independent source count, sum and content hash came from the same read-only PostgreSQL snapshot as extraction. A concurrent write remained outside that snapshot and a candidate with the same count and sum but the wrong hash failed closed. The old publication stayed visible until the correct candidate atomically switched views and pointer. Two independent versions remained exportable. The run carried cutoff 9007199254741093 through publication 9007199254741095 as exact PostgreSQL bigint values, above the JavaScript safe-integer range. [Publication fixture](../../tests/spikes/analytics/sp05/README.md)
- **Immediate revocation.** The HTTP aggregate and CSV fixture read merchant-scoped permissions from the database on each request. The same valid session lost both endpoints after revocation, and merchant/publication guessing was denied. The separate operator baseline stayed available. The existing Metabase test remains the evidence for restricted local operator access and warehouse role isolation. [Merchant access fixture](../../tests/spikes/analytics/merchant-access/README.md) · [Protected Metabase fixture](../../tests/spikes/analytics/metabase/README.md)
- **Data smoke.** An independent local dbt build used dbt Core 1.12.7 and dbt-postgres 1.11.0 with a temporary profile against disposable pinned PostgreSQL. It created the synthetic view in a candidate schema. An independent SQL query returned one row and sum 220000. Earlier Aspire evidence covers the pinned Dagster runtime. These are scaffold checks. [Data workspace](../../data/README.md) · [SP-06](sp06.md)

## Issue #10 · browser proxy and recovery

- **SC-T04.** The live Chromium smoke exercised both UI shells at 360 px and 1440 px. A loopback proxy fixture forwarded two allowlisted GET health responses and denied 18 raw requests and one browser-normalized request before upstream. The fixture exposes health only. The deployment adapter and authenticated business proxy remain feature scope. [Browser evidence](../../tests/e2e/README.md)
- **SC-T07.** An exclusive-create file contains a checksummed archive from one OLTP dump, separate analytics/Dagster/Metabase databases, a password-free role plus grants, and actual RustFS bytes. Separate CLI processes proved source independence, two fresh restores, cutoff/reference and role checks, corruption rejection and explicit synthetic reset safeguards. Cleanup validates owner labels, including the supervisor fallback for an interrupted child. The full-profile inputs in this drill are synthetic. The [subsequent live Aspire full drill](aspire-full-recovery.md) records backup/reset using two running graphs. The production-like M6 RPO/RTO drill remains open. [Recovery runbook](../runbooks/recovery.md)

## Reproduce

These commands record the original procedure at the time of the M0 checks. The secret-scan command was subsequently removed under issue #10 and is not reproducible from the current checkout. Use the historical commit for that procedure. Use pinned prerequisites and a frozen install for the remaining commands.

```sh
pnpm verify
pnpm test:integration
pnpm test:e2e
pnpm test:recovery
pnpm scan:secrets
node tests/spikes/oltp/sp01/run.mjs
node tests/spikes/oltp/sp02/journal.mjs
node --test tests/spikes/provider/provider.test.mjs
node tests/spikes/analytics/sp05/run.mjs
node tests/spikes/analytics/merchant-access/run.mjs
```

The workspace CI also validates the recovery and browser fixtures. The spike workflow includes the new merchant authorization test and the existing protected Metabase runtime.

## OMP and reviews

| Issue | Exclusive path or scope                                                       | Handoff |
| ----- | ----------------------------------------------------------------------------- | ------- |
| #7    | tests/spikes/oltp/sp01/**                                                     | 25371d7 |
| #7    | tests/spikes/oltp/sp02/**                                                     | 48e3372 |
| #7    | tests/spikes/provider/**                                                      | 3f78079 |
| #9    | tests/spikes/analytics/merchant-access/**                                     | 2736628 |
| #9    | tests/spikes/analytics/sp05/**                                                | a2f4acd |
| #10   | tests/e2e/**                                                                  | c3ee834 |
| #10   | tests/integration/recovery/**, scripts/recovery/**, docs/runbooks/recovery.md | 24c9584 |

GPT-6.1 Terra and GPT-6 Luna worked in seven separate worktrees. Git confirmed 18 changed paths with zero overlap at handoff. The lead integrated CLI and CI changes after the writers finished.

- **Standards review.** Two findings covered cleanup when a CLI child or Docker client timed out. The integrated code reserves container names before launch, checks ownership on cleanup and tests the independent parent fallback.
- **Spec review.** One finding called out stale evidence status on #7 and #9. The evidence ledger and exit checklist now point to the new fixtures and retain the limits for real service and production acceptance.
