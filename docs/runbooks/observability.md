# NFR-06 observability runbook

Use synthetic data on an isolated graph for demonstrations. Signals are diagnostic, not a replacement for the payment and stock ledgers. Restrict dashboard and database access to operators; do not paste connection strings, request URLs, headers, bodies, callbacks, contact data, notes or credentials into logs or evidence.

## Payment exception

`payment.outcome_unknown` warns when an attempt newly enters VERIFYING after an unknown provider outcome; repeated observations do not create another warning. `payment.capture_late` warns when a late capture is newly recorded, not on replay. Process warnings contain valid order/attempt UUIDs and an active trace ID when available; the selected pilot sink also receives these fields but is best effort and may be disabled or drop records. Locate the attempt and associated receipts/refund obligations by these IDs. Reconcile against the provider's authoritative state before retrying or changing an order; a late capture requires full-refund handling, not fulfillment. Signals are emitted after commit and the ledger remains authoritative.

`payment.webhook_signature_rejected` records a signature rejection before the callback is parsed. Its warning and selected diagnostic may contain a platform trace ID. They omit the signature, payload, and any claimed business IDs. Check the configured signing key and the provider delivery record before investigating payment state. Process stderr retention is unbounded and unverified; O-11 remains open.

## Inventory invariant

`inventory.invariant_violation` is an error when an inventory adjustment reads an invalid physical/reserved balance. It includes the SKU UUID, correlation UUID and, when an active span exists, trace ID. The transaction is rolled back. Investigate the balance and immutable stock movements for that SKU using a privileged, read-only session; stop conflicting writes and follow the recovery procedure rather than editing ledger rows. This signal does not continuously scan stock and does not cover all inventory write paths or database constraint failures.

## Pipeline failure or stale

Dagster logs `pipeline_failure` with its run UUID on an operational pipeline failure. `pipeline_stale` reports a stale publication or missing first publication; `pipeline_freshness_check_failed` means the publication status could not be read. The freshness sensor checks every five minutes and emits on state changes, not every poll. `published.status` marks the cutoff stale after 30 minutes or a publication failure. Check the identified Dagster run and the last published status; restore the analytics database or correct the pipeline before running it again. The last successful publication remains visible. The sensor cannot alert when the Dagster daemon is down; monitor daemon health independently. dbt output is suppressed to avoid leaking connection data.

The failure-delivery sensor reads persisted run failures in bounded pages and
logs safe run UUIDs from the code location. `event_timestamp` is the original
Dagster event time in Unix seconds. `delivery_context` is `historical_replay`
for events timestamped before the sensor's persisted initialization boundary,
or `new_failure` for later events, even if delivery was delayed. A cursor reset
establishes a new boundary; legacy cursors establish one on the next successful
tick. Classification assumes synchronized clocks. A 1,000-storage-ID overlap
reduces missed out-of-order database commits but cannot guarantee delivery when
a commit is delayed beyond that window. Duplicate delivery remains possible:
the local log is not a durable notification queue. Failure of Dagster event
storage or the daemon can prevent delivery.
Inspect `pipeline_failure_delivery_check_failed` and restore storage when the
sensor cannot read its cursor or event records.

## Order to notification job

An order's `merchant.business_events.order_id` links to its immutable event and `correlation_id`. The same event ID is the delivery/job identity in `merchant.business_event_deliveries` and joins `merchant.notifications.event_id`; `merchant.notification_attempts.notification_id` identifies each send attempt. Inspect only these IDs, statuses, attempt numbers and timestamps. A PENDING or UNKNOWN notification attempt must not be resent without investigation.

OrderPlaced stores the active API traceparent and the worker uses it as the consumer parent. Dagster exports a separate snapshot span with up to 100 links to OrderPlaced contexts in the extracted revision window; each link records `merchant.journal.revision`. This is a sampled link, not a child span, and an order can be omitted. Provider outcome and signed callback dispatch have their own trace ancestry; checkout and the later hosted payment action are separate requests and are not automatically one trace. Use the durable order/attempt/event IDs to investigate that gap without exporting sensitive fields.

The Full acceptance dashboard check only detects candidate spans and a nonzero link count; it does not match the specific order, revision, provider event, or callback. It cannot establish end-to-end correlation. The development-CA changes in `f2756b7` have not been proven against Aspire Full; the Python exporter needs the system CA bundle explicitly because its default is certifi.

## Pilot retention inventory (issue #27)

O-11 requires 30-day application/worker operational logs and webhook diagnostics without secrets or PII; durable business receipts, events and audit are not diagnostic logs and must remain for the demo dataset. Do not use blanket database, Docker, OS, volume or directory deletion to enforce it.

| Sink                                | Repository evidence and status                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API and worker stdout/stderr        | `infra/apphost/apphost.mts` starts local executables; Nest and selected explicit console messages flow to the process streams. Their capture, redaction, persistence and expiry by Aspire, the OS or any external collector have not been verified.                                                                                                                                                                                                                                         |
| Selected application signals        | PR #37 stores selected allowlisted signals in PostgreSQL with a bounded best-effort purge; see the [recovery runbook](recovery.md#pilot-diagnostics). It does not establish retention of process streams, traces or other sinks.                                                                                                                                                                                                                                                            |
| Dagster schedule/sensor ticks       | `infra/full/dagster-start.py` configures shared PostgreSQL storage. The startup configuration sets 30 days for finished schedule and sensor ticks; started ticks remain untouched. Dagster evaluates purge for an active instigator, and expired eligible ticks can actually be deleted during that evaluation. A stopped daemon or disabled instigator can leave expired ticks. Tick records are not the same as run event logs or compute logs, and may contain diagnostic error details. |
| Dagster run events and compute logs | PostgreSQL instance storage and container-local `DAGSTER_HOME` are configured in `infra/full/register.mts`; exact persistence, redaction and purge of every run event and compute log are unverified. Do not delete Dagster runs or rows by age: run metadata may be needed for investigation and its deletion effects have not been established.                                                                                                                                           |
| Containers and dashboard            | Docker logging driver, rotation and its underlying storage; Aspire dashboard logs and traces; and OS journals have not been inspected on the pilot host. Container and dashboard retention must be independently inventoried and verified; no 30-day or redaction claim is made.                                                                                                                                                                                                            |
| Webhook delivery                    | Provider delivery payload is used for dispatch; business event/delivery records and receipt identities must not be treated as disposable raw diagnostics. The complete runtime inventory of transient/raw callback diagnostics and any copies remains open.                                                                                                                                                                                                                                 |

The tick policy is a narrow configuration, not a complete O-11 solution. Dagster can include exception details in tick and framework logs. Do not assume the application's safe pipeline signals sanitize framework errors. Restrict operator access and use synthetic data only. A secure pilot still needs sink-specific redaction, owned storage, restart and age-boundary purge verification, and monitoring of purge failures for each actual sink. Review retention of backups and external copies separately before any deletion.

From `data/`, run the workspace-pinned pytest entry point:

```sh
uv run --locked --package mec-elt --group dev pytest -c elt/pyproject.toml ../tests/integration/retention/test_dagster_ticks.py
```

The test is collected by pytest and covers both schedule and sensor tick statuses, the exact 30-day boundary, started ticks, and a separate instigator selector. It uses temporary SQLite and explicitly invokes Dagster's purge API after reopening the store. It does not start Aspire, test the daemon, PostgreSQL or the Full runtime, validate redaction, or prove wall-clock scheduled purge.

On 27 November 2026, the workspace-pinned Python 3.12.16 / Dagster 1.13.31 / pytest 9.0.3 verification passed with 19 passed and 8 skipped, including this test. This is isolated SQLite/API evidence only, not Full-pilot verification.

Do not treat successful tick cleanup as proof that run event logs, compute logs, durable business receipts, events, audit, provider delivery records, or backups were purged.

## Evidence and limitations

Local dashboard proof, real alert delivery, end-to-end order/attempt/job/run tracing, log redaction inspection on a running graph, and failure/stale simulations remain release checks. Do not mark NFR-06 passed on unit or source evidence alone. After the performance run, the lead can use the isolated Full diagnostic procedure in `docs/evidence/m6.md`, enable the Dagster schedule, and inspect the Aspire and Dagster dashboards for the synthetic order, its event/delivery and the associated pipeline run. Do not run the Full graph against shared or production data. Record the commit, fixture, exact commands, safe IDs and observed results; retain no raw payloads or secrets.

After the dedicated performance run ends, with the pinned toolchain and a separate isolated worktree and resources, use:

```sh
pnpm install --frozen-lockfile
pnpm dev:full
```

Open the Aspire dashboard shown by the local command and the Dagster resource, enable the operational schedule and freshness sensor, and follow the synthetic fixture instructions in `docs/evidence/m6.md`. For the scheduled fixture separately, stop the graph first and run `pnpm test:m5:schedule`. The commands start local infrastructure and are not executed during the performance run. Confirm alert and redaction behavior using controlled synthetic failures, then stop the isolated graph with `pnpm dev:stop`.
