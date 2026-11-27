# NFR-06 observability runbook

Use synthetic data on an isolated graph for demonstrations. Signals are diagnostic, not a replacement for the payment and stock ledgers. Restrict dashboard and database access to operators; do not paste connection strings, request URLs, headers, bodies, callbacks, contact data, notes or credentials into logs or evidence.

## Payment exception

`payment.outcome_unknown` warns when an attempt newly enters VERIFYING after an unknown provider outcome; repeated observations do not create another warning. `payment.capture_late` warns when a late capture is newly recorded, not on replay. Both include safe order/attempt UUIDs and an active trace ID when available. Locate the attempt and associated receipts/refund obligations by these IDs. Reconcile against the provider's authoritative state before retrying or changing an order; a late capture requires full-refund handling, not fulfillment. These logs are emitted after commit, so a crash in that window can lose a signal; the ledger remains authoritative.

`payment.webhook_signature_rejected` records a signature rejection before the callback is parsed. The signal may contain a platform trace ID. It omits the signature, payload, and any claimed business IDs. Check the configured signing key and the provider delivery record before investigating payment state.

## Inventory invariant

`inventory.invariant_violation` is an error when an inventory adjustment reads an invalid physical/reserved balance. It includes the SKU UUID, correlation UUID and, when an active span exists, trace ID. The transaction is rolled back. Investigate the balance and immutable stock movements for that SKU using a privileged, read-only session; stop conflicting writes and follow the recovery procedure rather than editing ledger rows. This signal does not continuously scan stock and does not cover all inventory write paths or database constraint failures.

## Pipeline failure or stale

Dagster logs `pipeline_failure` with its run UUID on an operational pipeline failure. `pipeline_stale` reports a stale publication or missing first publication; `pipeline_freshness_check_failed` means the publication status could not be read. The freshness sensor checks every five minutes and emits on state changes, not every poll. `published.status` marks the cutoff stale after 30 minutes or a publication failure. Check the identified Dagster run and the last published status; restore the analytics database or correct the pipeline before running it again. The last successful publication remains visible. The sensor cannot alert when the Dagster daemon is down; monitor daemon health independently. dbt output is suppressed to avoid leaking connection data.

## Order to notification job

An order's `merchant.business_events.order_id` links to its immutable event and `correlation_id`. The same event ID is the delivery/job identity in `merchant.business_event_deliveries` and joins `merchant.notifications.event_id`; `merchant.notification_attempts.notification_id` identifies each send attempt. Inspect only these IDs, statuses, attempt numbers and timestamps. A PENDING or UNKNOWN notification attempt must not be resent without investigation.

OrderPlaced stores the active API traceparent and the worker uses it as the consumer parent. Dagster exports a separate snapshot span with up to 100 links to OrderPlaced contexts in the extracted revision window; each link records `merchant.journal.revision`. This is a sampled link, not a child span, and an order can be omitted. Provider outcome and signed callback dispatch have their own trace ancestry; checkout and the later hosted payment action are separate requests and are not automatically one trace. Use the durable order/attempt/event IDs to investigate that gap without exporting sensitive fields.

The Full acceptance dashboard check only detects candidate spans and a nonzero link count; it does not match the specific order, revision, provider event, or callback. It cannot establish end-to-end correlation. The development-CA changes in `f2756b7` have not been proven against Aspire Full; the Python exporter needs the system CA bundle explicitly because its default is certifi.

## Evidence and limitations

Local dashboard proof, real alert delivery, end-to-end order/attempt/job/run tracing, log redaction inspection on a running graph, and failure/stale simulations remain release checks. Do not mark NFR-06 passed on unit or source evidence alone. After the performance run, the lead can use the isolated Full diagnostic procedure in `docs/evidence/m6.md`, enable the Dagster schedule, and inspect the Aspire and Dagster dashboards for the synthetic order, its event/delivery and the associated pipeline run. Do not run the Full graph against shared or production data. Record the commit, fixture, exact commands, safe IDs and observed results; retain no raw payloads or secrets.

After the dedicated performance run ends, with the pinned toolchain and a separate isolated worktree and resources, use:

```sh
pnpm install --frozen-lockfile
pnpm dev:full
```

Open the Aspire dashboard shown by the local command and the Dagster resource, enable the operational schedule and freshness sensor, and follow the synthetic fixture instructions in `docs/evidence/m6.md`. For the scheduled fixture separately, stop the graph first and run `pnpm test:m5:schedule`. The commands start local infrastructure and are not executed during the performance run. Confirm alert and redaction behavior using controlled synthetic failures, then stop the isolated graph with `pnpm dev:stop`.
