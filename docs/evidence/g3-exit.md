# G3-E exit review · 26 November 2026

M0 remains open. This review covers scaffolding and feasibility under CR-001. Product acceptance and the M1–M6 traceability rows retain their existing states. The [starting audit](g3-exit-audit.md) describes the evidence at dispatch. [SC05](../baseline/scaffolding/sc05.md) and [SC06](../baseline/scaffolding/sc06.md) define the criteria.

## Scaffold smoke

| Check                                  | Status          | Proof and next check                                                                                                                                                                                                                                                                                                        |
| -------------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SC-T01 · Frozen setup                  | Pass            | The pinned toolchain, frozen installs and build passed from a clean checkout. The browser-to-database import was intentionally rejected by the boundary rule.                                                                                                                                                               |
| SC-T02 · Aspire profiles               | Pass            | Core and full both started, stopped and restarted on owned volumes. The graph stayed on loopback with no standalone gateway. Both restarts preserved S3 bytes and rejected the old app secret. [SP-06](sp06.md)                                                                                                             |
| SC-T03 · Migrations and roles          | Pass            | Fresh and repeated migrations, schema and role denials, seed twice and retained data on migration. [Bootstrap evidence](bootstrap.md)                                                                                                                                                                                       |
| SC-T04 · Contract and browser boundary | Partial         | Redocly and generated contract checks passed. Real Chromium checks both Vietnamese shells at 360px and 1440px, no off-origin requests or upstream forwarding, internal JSON paths denied, and real health checked. The same-origin business proxy allowlist is not implemented. [Browser runner](../../tests/e2e/README.md) |
| SC-T05 · Dependencies and telemetry    | Pass            | Both profiles delivered a synthetic SMTP message to Mailpit and passed scoped RustFS round-trip, restore and redacted OTLP. The clean merchant integration suite ran the real Redis and BullMQ job.                                                                                                                         |
| SC-T06 · Data and BI                   | Partial         | Stable cutoff and atomic pointer are checked in SP-05. Separate tests prove Dagster, dbt, protected BI and active-session revocation in Metabase. The source-to-publication reconciliation and merchant access boundary still need feasibility evidence. [SP-05](../../tests/spikes/analytics/sp05/README.md)               |
| SC-T07 · Sample recovery and CI        | Sample verified | Two restores from the same PostgreSQL archive in an independent target and unsafe reset refusal before the destructive callback. The CI workflow now runs the fixture. Canonical full backup/reset, role restore and RPO/RTO remain outstanding. [Recovery fixture](../../tests/integration/recovery/README.md)             |
| SC-T08 · Traceability and handoff      | Pass            | Baseline verification covers 33 exported documents. Traceability verification covers 558 mappings and excludes retired T18/PG-21/22. The read-only OMP handoff dry-run verified the owner, exact permitted write scope, test intent, and expected deliverables.                                                             |

## Mandatory spikes and issue owners

| Issue                                                                       | Status and next check                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#4 · G3-03](https://github.com/NBPhuoc/mini-commerce-analytics/issues/4)   | SP-06 accepted for local. ADR-17 records approval of the pinned RustFS provenance. The new profile checks cover dependency upgrades and full restart. The image signature remains unverified.                                                                                                                                                                                                                                                                                |
| [#7 · G3-05](https://github.com/NBPhuoc/mini-commerce-analytics/issues/7)   | SP-01 covers actual commit comparison and a failed timestamp lookup. Real history retention and durable fallback recovery need evidence. SP-02 covers ordinary serialized writes, consistent cutoff and reconciliation. Bulk/tombstones and extraction remain open. SP-03/04 now exercise scoped worker lookup, abrupt same-fixture API process loss, replay, and one merchant effect. Automatic recovery after BullMQ job loss remains open. [Spike evidence](g3-spikes.md) |
| [#9 · G3-06B](https://github.com/NBPhuoc/mini-commerce-analytics/issues/9)  | SP-05 proves two publications, failed candidate retention, pinned export, protected BI, local operator group revocation in an existing session, and warehouse role denial. Merchant-session revocation through an aggregate/export boundary and same-cutoff source reconciliation remain open. [Metabase fixture](../../tests/spikes/analytics/metabase/README.md)                                                                                                           |
| [#10 · G3-07](https://github.com/NBPhuoc/mini-commerce-analytics/issues/10) | Exit checks add browser, recovery, audit, secret scan and profile commands. Full-environment restore/reset, business browser paths and later observability remain tracked separately.                                                                                                                                                                                                                                                                                        |
| [#11 · G3-08](https://github.com/NBPhuoc/mini-commerce-analytics/issues/11) | Await qualifying evidence or an owner-approved equivalent for the remaining mandatory criteria, then update the Project Hub/Roadmap and record explicit G3-E approval.                                                                                                                                                                                                                                                                                                       |

## Clean checkout and NFR-09

The Windows checkout started clean at [fdf2258](https://github.com/NBPhuoc/mini-commerce-analytics/commit/fdf2258ac723acbfb99b8fa5473d5b5f892ba9d5). Node 24.22.3, pnpm 10.27.0, Python 3.12.16, uv 0.13.10, Aspire 13.6.5 and Docker Desktop 29.8.2 Linux/amd64 were available. Docker had eight logical CPUs and about 8 GiB RAM. The proof used cached host dependencies and built the updated locked Dagster image.

- `pnpm bootstrap` finished in **19.1 s**. `pnpm verify` and generated-AppHost typecheck passed. ESLint rejected a deliberate browser import from the database package.
- `pnpm smoke` reported core ready at **15.9 s** and **15.8 s** on restart, with eight services and three completed jobs. `pnpm smoke:full` reported full ready at **89.7 s** and **74.0 s** on restart, with 13 services and four completed jobs. Dagster discovered the synthetic job via gRPC and shared its successful PostgreSQL run with the daemon. Metabase denied anonymous access.
- Elapsed time from starting bootstrap to finishing both profile smoke commands was **309.6 s** against the NFR-09 limit of 1,800 s. Prerequisite installation was outside the stopwatch. That measurement applies to this workstation and checkout.
- `pnpm test:e2e`, `pnpm test:integration` and `pnpm test:recovery` passed afterwards. Merchant API passed 5/5 tests and worker passed 4/4. Both restores in the sample PostgreSQL test succeeded.
- Root lock SHA-256 `f58aff2e0a95879d448ad05c62d91e8525de154c3a09c1eec9b39160d2146eec`. Data lock SHA-256 `5eae3502345a8310dccb3b8bb9f9fde21089fd381af35fa33a7c567a0580fef6`.
- All four Linux CI jobs passed for this source commit. [Workspace and data](https://github.com/NBPhuoc/mini-commerce-analytics/actions/runs/45834257777) · [PostgreSQL, Redis, BI and protected Metabase](https://github.com/NBPhuoc/mini-commerce-analytics/actions/runs/45834257789). The Windows Aspire profile runs are separate local evidence.

## Dependencies and security

- Node security pins use OpenTelemetry SDK node 0.222.0 and API 1.9.0. The frozen npm audit reported zero known vulnerabilities. The local OTLP collector tests passed 2/2 after the update. [OpenTelemetry releases](https://github.com/open-telemetry/opentelemetry-js/releases/tag/experimental%2Fv0.222.0)
- Python pins use Dagster 1.13.31, dbt Core 1.12.7 and patched dependencies. The locked uv audit reported zero known vulnerabilities across 129 packages. [Data pins and advisories](../../data/README.md)
- Gitleaks 8.30.1 scans Git history with redacted output. The one exact historical fingerprint in .gitleaksignore identifies an environment-property reference, verified at commit 8864fca. The subsequent scan reported zero leaks. The workflow scans a normal checkout with full Git history.

## OMP scopes

| Scope                              | Model selection       | Handoff |
| ---------------------------------- | --------------------- | ------- |
| docs/evidence/g3-exit-audit.md     | GPT-6 Luna, high      | 2f108b0 |
| tests/e2e/**                       | GPT-6.1 Terra, medium | 612f36c |
| tests/integration/recovery/**      | GPT-6 Luna, high      | 0d1eeca |
| tests/spikes/provider/**           | GPT-6.1 Terra, high   | 641431e |
| tests/spikes/analytics/metabase/** | GPT-6.1 Terra, high   | 06751c3 |
| data/**                            | GPT-6 Luna, high      | c32b071 |

The six OMP worktrees changed 15 distinct paths. The lead checked scope and merged the handoffs sequentially, then updated the shared manifests, CI and AppHost smoke. A separate GPT-6 Luna read-only dry-run for SC-T08 identified CR-001, the recovery fixture scope, reset-safety evidence and handoff outputs. Its worktree HEAD and status remained unchanged.

## Re-estimation for review

These are remaining effort ranges in person-days, with one experienced developer and parallel agents used for independent evidence. The repo records run durations and commits. It does not contain actual person-day timesheets for the work already completed.

- M0 remaining · **2–4 person-days**. Allow 1–2 for durable receipt and queue recovery fixtures, 0.5–1 for merchant-boundary and source reconciliation evidence, and 0.5–1 for closure review and roadmap updates.
- M4 · **8–13 person-days**. Allow 2–3 each for provider flow, durable settlement/reconciliation, and fulfillment/refunds, and 2–4 for integrated acceptance and fixes. Evidence on the payment recovery gates may change this range.
- Remaining V1 · **40–66 person-days**. This retains M1/M2/M3/M5/M6 ranges and combines them with the revised M0 and M4 ranges. These are planning ranges pending owner review. [Roadmap baseline](../baseline/roadmap.md)

The live Notion [Project Hub](https://app.notion.com/p/424eca0ebecb8195b0dbd3488f5b0b6d) still describes G3-E as pending. The GitHub issue tracks the current evidence. Update the Hub and Roadmap when recording the G3-E decision.
