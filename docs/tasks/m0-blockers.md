# M0 · Blocker handoffs

Baseline CR-001 at main 2bb7dc8. Read AGENTS.md, docs/evidence/g3-exit.md and issue brief before editing. Integration owner owns package manifests, CI, shared docs and source integration. The six prior worktrees are historical. Use disposable pinned Docker resources and finite waits. Windows Docker disk is shared. Avoid unscoped cleanup, real data, secrets in logs, overlapping writes and milestone feature work. Commit only your scope. Give exact test results, changed paths and residual gaps. Never push, merge or delegate further.

## m0-07-timestamp · #7

Model gpt-6.1-terra, high. Exclusive write paths tests/spikes/oltp/sp01/**.

Extend SP-01 with real PostgreSQL 17 commit-timestamp retention-loss and durable materialization proof. Use a disposable pinned container. Test an originally observable real committed XID whose metadata becomes unavailable via supported maintenance or disable/re-enable tracking across restart. Explicitly distinguish administrative history loss from natural VACUUM/XID wraparound unless actually demonstrated. Prove a timestamp persisted before loss still decides strict-before exactly once after restart; a real unmaterialized missing timestamp fails closed, repeat recovery cannot settle, release or emit twice. Keep it scoped to the fixture. No pg_resetwal, no fake timestamp, no product changes.

## m0-07-journal · #7

Model gpt-6-luna, high. Exclusive write paths tests/spikes/oltp/sp02/**.

Extend SP-02 with actual transactional bulk changes, tombstones, concurrent old-row update, and rollback; consume distinct (previous, cutoff] journal in a repeatable-read snapshot, with independent count/sum exact reconciliation, deterministic rebuild/idempotence, rollback and later writes not visible. Reuse existing fixture, retain contention evidence, quantify actual scope. Use pinned disposable PostgreSQL.

## m0-07-queue · #7

Model gpt-6.1-terra, high. Exclusive write paths tests/spikes/provider/**.

Extend SP-04 with real BullMQ on pinned disposable Redis. Prove queued dispatch is unavailable/lost (disposable container restart/loss or explicit queue loss), automatic sweep of durable outbox schedules stable job IDs without manual HTTP trigger, and worker signed callback recovery after same fixture API restart with stable IDs and no duplicate merchant effect. Keep pure G3 fixture, reuse PostgreSQL/Redis role isolation. Validate repeat recovery, stop/cleanup timer/job resources. No production payment routes.

## m0-09-auth · #9

Model gpt-6-luna, high. Exclusive write paths tests/spikes/analytics/merchant-access/**.

Implement a test-only merchant aggregate and CSV/export HTTP fixture with real isolated PostgreSQL data and DB-backed merchant-scoped permissions queried per request. Same valid session must immediately lose both permissions after revoke, wrong merchant and guessed publication cannot read, operator baseline is separate and legacy fixture unchanged. Pin publication within one read transaction; exclude raw/PII. Document tests and fixture vs M1/M5 boundary. Do not touch SP05 files.

## m0-09-cutoff · #9

Model gpt-6.1-terra, high. Exclusive write paths tests/spikes/analytics/sp05/**.

Extend SP-05 with separate real source and analytics Postgres/source and analytics schemas under separate minimal roles, a consistent repeatable-read cutoff and independent source count/sum/hash, then exact candidate reconciliation before atomic switch. Demonstrate failed candidate and concurrent source write leave last published stable, positive same-cutoff run and independent pinned CSV reads. Reuse existing fixture with minimal extra schema/data, avoid production ELT. No merchant-access or data runtime files.

## m0-10-proxy · #10

Model gpt-6.1-terra, high. Exclusive write paths tests/e2e/**.

Prove allowlist forwarding and deny-before-upstream in the existing real Chromium shell harness. Keep product routing scope at G3 by exercising a reusable minimal HTTP proxy fixture on isolated loopback or a prod-preview wrapper only within tests/e2e. Only reviewed GET health routes with fixed upstream path may forward; no browser secrets, dynamic destinations, pass-through query/headers or `/api/v1` business placeholders. Test positive forwarding plus wrong method, internal/provider/callback, arbitrary/unencoded and normalized evasive inputs through browser or raw loopback HTTP without touching real network. Document fixture limits. No changes to frontend packages or locks.

## m0-10-recovery · #10

Model gpt-6.1-terra, high. Exclusive write paths scripts/recovery/**; tests/integration/recovery/**; docs/runbooks/recovery.md.

Advance canonical G3 backup/restore/reset with executable safe local fixture commands. Cover both OLTP schemas together, analytics data plus Dagster/Metabase metadata, role definitions/grants without passwords, and actual RustFS object content checksums. Manifest includes schema/digest/time/source commit/checksum; mandatory verification before restore. Logical fixture-owned fresh targets, restore source independence, validate data and role denials. Reset must refuse omitted/mismatched env/confirmation/non-fixture target; only explicit synthetic target allowed and no caller-named Docker resource adopted. Orchestrate an isolated end-to-end fixture with real pinned PostgreSQL and RustFS, no global prune, no real volumes, controlled cleanup. Reuse infra/object-storage helpers via read if helpful. Root may expose aliases; tell lead exact commands. Report any full environment gaps without asserting production restore or RPO/RTO. Prioritize a small coherent implementation and cite evidence.

