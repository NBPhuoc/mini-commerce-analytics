# G3-E exit review · 26 November 2026

The project owner approved G3-E on 26 November 2026 using the evidence recorded here, including the [isolated live Aspire full drill](aspire-full-recovery.md). M0 is closed and [M1](https://github.com/NBPhuoc/mini-commerce-analytics/issues/12) is ready for implementation. [Deployment proxy authentication](https://github.com/NBPhuoc/mini-commerce-analytics/issues/26) and [the M6 timed RPO/RTO and rollback drill](https://github.com/NBPhuoc/mini-commerce-analytics/issues/27) have independent acceptance criteria. [Owner decision](https://github.com/NBPhuoc/mini-commerce-analytics/issues/11) This review covers scaffolding and feasibility under CR-001. The [blocker evidence](m0-blockers.md) records the latest tests and their scope. Product acceptance and the M1–M6 traceability rows retain their existing states. The [starting audit](g3-exit-audit.md) describes the evidence at dispatch. [SC05](../baseline/scaffolding/sc05.md) and [SC06](../baseline/scaffolding/sc06.md) define the criteria.

## Scaffold smoke

| Check                                  | Status         | Proof and next check                                                                                                                                                                                                                                                            |
| -------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SC-T01 · Frozen setup                  | Pass           | The pinned toolchain, frozen installs and build passed from a clean checkout. The browser-to-database import was intentionally rejected by the boundary rule.                                                                                                                   |
| SC-T02 · Aspire profiles               | Pass           | Core and full both started, stopped and restarted on owned volumes. The graph stayed on loopback with no standalone gateway. Both restarts preserved S3 bytes and rejected the old app secret. [SP-06](sp06.md)                                                                 |
| SC-T03 · Migrations and roles          | Pass           | Fresh and repeated migrations, schema and role denials, seed twice and retained data on migration. [Bootstrap evidence](bootstrap.md)                                                                                                                                           |
| SC-T04 · Contract and browser boundary | Pass · fixture | Redocly and generated checks passed. Chromium forwarded two fixed GET health routes through an isolated allowlist and denied 19 inputs before upstream. Frontend shell coverage ran at 360 px and 1440 px. [Browser proof](m0-blockers.md#issue-10--browser-proxy-and-recovery) |
| SC-T05 · Dependencies and telemetry    | Pass           | Both profiles delivered a synthetic SMTP message to Mailpit and passed scoped RustFS round-trip, restore and redacted OTLP. The clean merchant integration suite ran the real Redis and BullMQ job.                                                                             |
| SC-T06 · Data and BI                   | Pass · fixture | Actual dbt candidate build, pinned Dagster synthetic job, protected Metabase, same-cutoff two-instance reconciliation and merchant-session revocation all passed. [BI proof](m0-blockers.md#issue-9--warehouse-and-merchant-bi-boundary)                                        |
| SC-T07 · Sample recovery and CI        | Pass · fixture | Durable archive checks and isolated reset passed. A running Aspire full source was backed up, reset and recovered into a second full graph with verified service metadata. The M6 timed RPO/RTO drill remains open. [Live recovery proof](aspire-full-recovery.md)              |
| SC-T08 · Traceability and handoff      | Pass           | Baseline verification covers 33 exported documents. Traceability verification covers 558 mappings and excludes retired T18/PG-21/22. The read-only OMP handoff dry-run verified the owner, exact permitted write scope, test intent, and expected deliverables.                 |

## Mandatory spikes and issue owners

| Issue                                                                       | Status and next check                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [#4 · G3-03](https://github.com/NBPhuoc/mini-commerce-analytics/issues/4)   | SP-06 accepted for local. ADR-17 records approval of the pinned RustFS provenance. The new profile checks cover dependency upgrades and full restart. The image signature remains unverified.                                                                                                                                        |
| [#7 · G3-05](https://github.com/NBPhuoc/mini-commerce-analytics/issues/7)   | SP-01–04 fixture criteria proved administrative loss and durable timestamp recovery, bulk/tombstone reconciliation, signed scoped provider access and automatic BullMQ lost-job replay. Natural retention/wraparound and production M4 integration remain separate. [Proof](m0-blockers.md#issue-7--postgresql-and-provider-spiking) |
| [#9 · G3-06B](https://github.com/NBPhuoc/mini-commerce-analytics/issues/9)  | SP-05 fixture proved same-cutoff count/sum/hash, pinned read/export, protected BI and immediate merchant endpoint revocation. Source cutoff crosses the JavaScript boundary losslessly. M1/M5 application wiring stays planned. [Proof](m0-blockers.md#issue-9--warehouse-and-merchant-bi-boundary)                                  |
| [#10 · G3-07](https://github.com/NBPhuoc/mini-commerce-analytics/issues/10) | The browser proxy boundary and live isolated Aspire full recovery passed. Deployment proxy authentication is tracked in [#26](https://github.com/NBPhuoc/mini-commerce-analytics/issues/26). [Proxy proof](m0-blockers.md#issue-10--browser-proxy-and-recovery) · [Live recovery proof](aspire-full-recovery.md)                     |
| [#11 · G3-08](https://github.com/NBPhuoc/mini-commerce-analytics/issues/11) | Owner approved the G3-E evidence and closed M0. The decision is recorded in the [Project Hub](https://app.notion.com/p/424eca0ebecb8195b0dbd3488f5b0b6d) and [Roadmap](https://app.notion.com/p/424eca0ebecb812a9a77d42c36509dbc).                                                                                                   |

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
- At the G3 exit, Gitleaks 8.30.1 scanned Git history with redacted output. The one exact historical fingerprint then in `.gitleaksignore` identified an environment-property reference, verified at commit `8864fca`. The subsequent scan reported zero leaks, and the workflow then scanned a normal checkout with full Git history. Issue #10 later removed this scanner and its ignore file from current tooling and CI.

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

## Pre-close estimates

These were draft remaining-effort ranges in person-days before M0 closed. They assume one experienced developer and parallel agents for independent evidence. The repo records run durations and commits. It does not contain actual person-day timesheets for the work already completed.

- M0 remaining · **2–4 person-days**. Allow 1–2 for durable receipt and queue recovery fixtures, 0.5–1 for merchant-boundary and source reconciliation evidence, and 0.5–1 for closure review and roadmap updates.
- M4 · **8–13 person-days**. Allow 2–3 each for provider flow, durable settlement/reconciliation, and fulfillment/refunds, and 2–4 for integrated acceptance and fixes. Evidence on the payment recovery gates may change this range.
- Remaining V1 · **40–66 person-days**. This retains M1/M2/M3/M5/M6 ranges and combines them with the revised M0 and M4 ranges. These are planning ranges pending owner review. [Roadmap baseline](../baseline/roadmap.md)

The owner approved the evidence and recorded the gate decision. The estimates above remain planning inputs. [Deployment proxy authentication](https://github.com/NBPhuoc/mini-commerce-analytics/issues/26) and [the M6 timed RPO/RTO and rollback drill](https://github.com/NBPhuoc/mini-commerce-analytics/issues/27) have independent acceptance criteria.

## M0 checklist

- [x] Evidence for SC-T01–08 and SP-01–06 recorded at G3 fixture scope.
- [x] Pinned dependencies and clean setup timing recorded. CR-001 and the 558 traceability mappings verified.
- [x] Protected resource access and no standalone gateway demonstrated in the isolated Aspire preview.
- [x] Evidence for the new fixture boundaries and recovery options recorded in Git.
- [x] Issue #10 live isolated Aspire full backup, reset and recovery evidence recorded. [SC-T07](aspire-full-recovery.md)
- [x] Owner approved G3-E on the recorded evidence and accepted separate tracking for #26 and #27.
- [x] Recorded the decision in the [Project Hub](https://app.notion.com/p/424eca0ebecb8195b0dbd3488f5b0b6d) and [Roadmap](https://app.notion.com/p/424eca0ebecb812a9a77d42c36509dbc).
- [x] Closed [M0 · #11](https://github.com/NBPhuoc/mini-commerce-analytics/issues/11) and prepared the [M1 handoff](../tasks/m1.md).
