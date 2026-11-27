# NFR-06 trace diagnostic (#17)

Baseline CR-001, S06/S12. Starting commit `5b73ced`, including the untested Aspire TLS follow-up `f2756b7`. No Aspire graph was started; the integration owner owns the active graph and load window.

## Findings

- The checkout transaction stores the active API span as `OrderPlaced.traceparent`; the worker extracts it after claiming the durable delivery. Existing migrated checkout and worker OTLP fixtures exercise this path, but were not rerun here.
- The signed provider outcome stores a separate active context, and its dispatcher propagates it on the signed callback. Existing provider integration fixtures exercise signed retries and receiver ancestry, but were not rerun here. The hosted payment action is a separate request from checkout; neither a common trace nor an automatic checkout-to-provider span link is established.
- Dagster queries a restricted projection of OrderPlaced journal revisions and exports at most 100 links for the extracted window. The previous exporter discarded each returned revision. Links now include the corresponding revision and the span records its window. The separate database and exporter fixtures do not prove the complete real checkout-to-Dagster chain on Full.
- The Full dashboard test checks candidate span names, matching trace IDs for some API spans, and a nonzero Dagster link count. It does not identify the actual checkout, verify a worker parent or specific callback, or match a Dagster link to a journal revision. Its result is not NFR-06 end-to-end evidence.
- The pinned Python HTTP exporter uses requests/certifi by default; adding an Aspire developer CA to the system store alone does not make that CA available to it. Full now points `SSL_CERT_FILE` at the Debian system bundle; explicit OTLP certificate settings retain precedence. Whether Aspire actually installs its developer CA in that bundle, and whether the worker's system trust works with the real dashboard, remain unverified.

## Focused checks

Dependencies installed from local caches with `pnpm install --offline --frozen-lockfile --ignore-scripts` and `python -m uv sync --offline --locked --package mec-elt` in `data/`. Node 24.22.3, pnpm 10.27.0, Python 3.12.16 and uv 0.13.10 match the pins.

- In `data/`, `./.venv/Scripts/python.exe -m pytest -q elt/tests/test_tracing.py elt/tests/test_tracing_tls.py`: **3 passed**. This covers revision/link OTLP encoding, bounded test input, failure isolation and a real loopback HTTPS collector rejecting an untrusted self-signed certificate and accepting it via `SSL_CERT_FILE`. The CA is generated temporarily; no Aspire certificate or shared service is touched.
- `node --check tests/e2e/aspire-core.mjs && node --check infra/full/register.mts`: **passed**. Syntax only, not AppHost execution.

Historical note: at the time of this diagnostic, no live OTLP, application, database, Dagster, signed payment callback or dashboard had been exercised. The subsequent completed persistent Full connected fixture is recorded below. Dashboard/TLS export, alert delivery and live-log redaction remain open; NFR-06 is not complete. Do not retain callback payloads, credentials, headers or personal data as evidence.

## Persistent Full connected fixture · 27 November 2026

At merge commit `a7f351a` (branch `issue/17-order-trace-link`), the pinned
Aspire 13.6.5 CLI reported no running Aspire sessions before the run. Existing
unrelated Docker services were left running and were not stopped. Node 24.22.3,
pnpm 10.27.0 and Docker 29.8.2 matched `infra/versions.lock.json`. The frozen
offline pnpm install and `pnpm build` passed; Aspire SDK restore passed.

An initial `pnpm test:m5:acceptance` attempt failed before graph startup because
Node could not spawn the Windows `aspire.cmd` shim. Putting the pinned CLI's
`aspire.exe` directory on PATH resolved that invocation issue. With
`MEC_TEST_MEMORY_STORAGE=0`, the subsequent `pnpm test:m5:acceptance` passed
on an isolated standard persistent Full graph. The fixture stopped its own
graph after the run. The output included the M3 checkout, 360px hosted payment
and Admin fulfillment, exact same-cutoff BI, failure and recovery, replay,
backfill and protected Metabase checks.

The final connected assertion passed using the fixture's synthetic order:
exactly one persisted `OrderPlaced` event and matching order journal revision
selected the checkout API span. The captured worker notification was its child;
the payment-attempt span linked to it; the hosted outcome linked to that
attempt; callback dispatch was a child of the outcome and authenticated
callback receive was a child of dispatch. A Dagster extraction span linked to
the same checkout span with the exact journal revision. These are comparisons
of collected span and link identities, not merely matching span names. No raw
identifiers, callback bodies, credentials or headers are retained here.

This fixture uses its scoped test collector, not an inspection of the Aspire
dashboard or proof of its TLS export. It does not independently demonstrate
alert delivery or inspect all live logs for secrets. Existing separate signal
evidence is summarized in [M6 readiness](m6.md); the remaining dashboard,
alert-delivery and live-log redaction checks remain open. NFR-06 is not marked
complete.

## Actual Aspire dashboard and TLS · 27 November 2026

At `6c04076`, a separately owned, isolated Full graph used persistent
PostgreSQL and RustFS storage (`MEC_TEST_MEMORY_STORAGE=0`), random fixture
credentials and the ordinary Aspire OTLP exporters. No `MEC_LOAD_OTLP_ORIGIN`
or scoped test collector was configured. The available CLI was **17.0.0**,
not the pinned **13.6.5**; the AppHost SDK configuration remained at 13.6.5.
This version difference limits the result to this mixed-toolchain run.
Node 24.22.3, pnpm 10.27.0 and Docker 29.8.2 matched the pins.

Setup used `pnpm install --offline --frozen-lockfile --ignore-scripts`,
`pnpm build`, and `aspire restore --apphost infra/apphost/apphost.mts`.
There were no Aspire sessions before launch. An owned
`aspire run --detach --isolated --no-build --format Json` Full graph reached
healthy API, worker, Dagster, Metabase, storage and browser resources; the
initialization jobs finished. Existing unrelated Docker containers were not
stopped. The graph was stopped by its exact AppHost path; its randomly named
RustFS volume was removed only after its container detached.

The actual dashboard URL used HTTPS and a browser token. A system-trusted HTTPS
request without credentials to `/api/telemetry/resources` returned 401.
`dotnet dev-certs https --check --trust` reported a trusted development
certificate. The three producer resources' Aspire environment metadata
reported HTTPS OTLP endpoints and configured OTLP headers. In the Dagster code
container, a Python `requests` probe using its default CA failed with a
self-signed certificate verification error; the same unauthenticated OTLP
request with the configured `SSL_CERT_FILE` explicitly passed as `verify`
completed TLS and returned 401. The exporter explicitly selects that bundle.
This proves the distinction between requests' default trust and the configured
exporter trust; it does not justify disabling certificate verification.

The existing `tests/integration/m6-load/full-trace-fixture.mjs` ran on this
graph and exited zero, reporting 14 PASS lines and one synthetic order over
IPC. The durable `OrderPlaced` event and its joined order journal row selected
exactly one candidate. `aspire otel spans --apphost <apphost> --format Json`
read the actual dashboard, not a test collector. Its JSON includes link IDs
but omits link attributes. `aspire export --apphost <apphost> --output
<temporary-zip>` supplied the dashboard's OTLP JSON, including link
attributes; the temporary export was deleted after in-memory inspection.
Exports can contain sensitive resource data and must not be committed.

Comparing identities in that export against the one persisted candidate found
one checkout API span, one child worker notification, two linked payment
attempt spans, one linked hosted outcome, one child callback dispatch, one
child authenticated callback receive, and two Dagster extraction spans linking
to the same checkout span with the exact persisted journal revision. The
Dagster link revision was represented as an OTLP `stringValue` in this export;
the first comparison incorrectly assumed `intValue` and returned zero matches.
Comparing its value independently of that representation produced both exact
matches. The CLI-only span query also matched the identities and both
extraction windows contained the revision, but cannot independently check the
link attribute. The fixture's authenticated callback and business assertions,
not the presence of a span name alone, establish the exercised path.

No auth tokens, exported telemetry, callback bodies or raw identifiers were
retained in this evidence. This closes only the observed dashboard/TLS trace
path for this synthetic graph. Independent alert delivery and comprehensive
live-log redaction remain unverified; **NFR-06 remains open**.

## Reproduction and comparison boundaries

The runnable connected-trace assertion uses a scoped test collector; it is not
an Aspire dashboard check. To rerun that assertion on a disposable Full graph:

```powershell
$env:APP_PROFILE = 'full'
$env:MEC_TEST_MEMORY_STORAGE = '0'
pnpm test:m5:acceptance
```

`tests/e2e/aspire-core.mjs` sets `APP_PROFILE=full` for the launched AppHost
(the runner sets it itself; the shell assignment makes the requested profile
explicit), creates the isolated graph and credentials, and tears the graph down
afterward. It forks `tests/integration/m6-load/full-trace-fixture.mjs` with
Node IPC. That fixture runs the existing M5 journey and sends its order ID only
over IPC; it does not print or persist the ID. The parent uses that ID to select
the persisted `OrderPlaced` event joined to its order journal row, requires
exactly one `traceparent`/revision candidate, and compares the collector spans
with `connectedTrace`. This verifies the application path, not dashboard export
or dashboard TLS. The above test was not run for this documentation change.

The dashboard/TLS section above records a separate manual observation, not a
check performed by `pnpm test:m5:acceptance`. In that observed run the graph
used `APP_PROFILE=full`, `MEC_TEST_MEMORY_STORAGE=0`, ordinary Aspire OTLP
exporters, and no test collector. The fixture was forked with IPC on that same
graph; the parent used the received order ID to query the durable event and
matching journal revision. The observed Aspire CLI was **17.0.0** while the
AppHost SDK was **13.6.5**; this mixed-version result does not establish
equivalent behavior with the pinned CLI 13.6.5.

For a repeat, use an isolated graph and private temporary directory; do not use
a shared running graph. While that graph is running, capture the CLI query and
actual Aspire export to files under the private directory (not the terminal or
repository):

```powershell
$private = Join-Path $env:TEMP ("mec-otel-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $private | Out-Null
aspire otel spans --apphost infra/apphost/apphost.mts --format Json `
  *> (Join-Path $private 'spans.json')
aspire export --apphost infra/apphost/apphost.mts `
  --output (Join-Path $private 'dashboard-export.zip') `
  *> (Join-Path $private 'export-command.txt')
```

Keep all CLI output, the export archive, the fixture IPC message, and database
query results private. Compare in memory; do not paste, print, or commit their
contents. Use the single persisted event/journal candidate selected by the
fixture's IPC order ID. In the dashboard export, match the checkout API span
to that candidate's trace ID and span ID; check the worker notification's
parent IDs; then follow the payment-attempt link, hosted-outcome link, callback
dispatch parent, and authenticated callback-receive parent. Check that each
of the two Dagster extraction spans links to the same checkout trace/span and
to that exact journal revision. The recorded dashboard run found two payment
attempt spans and two Dagster extraction spans.

The parent selects that candidate with this logical query, binding the
fixture's IPC order ID as `$1`:

```sql
SELECT e.traceparent, j.revision::text
FROM merchant.business_events AS e
JOIN merchant.change_journal AS j
  ON j.entity = 'order'
 AND j.entity_key = e.order_id::text
 AND j.version = e.aggregate_version
WHERE e.event_type = 'OrderPlaced'
  AND e.traceparent IS NOT NULL
  AND e.order_id = $1::uuid;
```

The harness requires exactly one row. Its SQL result stays in memory and is
compared against exported span/link identities; never print or retain it.

For OTLP link comparison, compare `traceId` and `spanId` as the link identity.
The journal revision is a custom link attribute, not part of the OpenTelemetry
link identity; normalize its value to a string and accept the OTLP JSON
`stringValue` representation (the observed export used `stringValue`, not
`intValue`). A link is correlation, not a parent-child edge: verify parent
relationships using the span's trace ID and `parentSpanId`. OpenTelemetry
allows a link to target a span in the same or a different trace
([Tracing API: specifying links](https://opentelemetry.io/docs/specs/otel/trace/api/#specifying-links)).

After comparison, stop only the isolated graph and remove its private artifacts:

```powershell
aspire stop --apphost infra/apphost/apphost.mts --non-interactive --nologo
Remove-Item -Recurse -Force $private
```

CLI output and exports can contain identifiers and other resource data. Do not
retain them as evidence. The manual dashboard observation above is historical;
no Aspire Full graph or export was run for this issue update.

## Persistent Full signal repeat · 27 November 2026

At `6c04076`, the pinned Aspire CLI 13.6.5 reported `[]` from
`aspire ps --format Json --non-interactive --nologo` before the run. Other
Docker services were already running and were not stopped or accessed. Node
24.22.3, pnpm 10.27.0 and Docker client/server 29.8.2 matched the lock. The
installed default Aspire CLI was 17.0.0, so the 13.6.5 Windows x64 release was
downloaded separately from `microsoft/aspire`, checked against its published
SHA-512, and placed first on PATH for this run. The frozen offline pnpm install,
`pnpm build`, and pinned `aspire restore --apphost infra/apphost/apphost.mts
--non-interactive --nologo` succeeded.

With `MEC_TEST_MEMORY_STORAGE=0`, `pnpm test:m5:full` passed on its isolated
persistent Full fixture. The fixture creates random credentials and its own
RustFS volume and stops its graph on exit. It exercised a synthetic prepaid
order, signed callback, fulfillment and same-cutoff BI. A deliberately broken
pipeline retained the previous stale publication; the fixture asserted a
`pipeline_failure` signal and absence of the injected connection string in its
captured failure diagnostics. Its explicit freshness-sensor evaluation reported
the stale publication and cleared after recovery. These are scoped signal and
redaction checks, not proof of an independently delivered notification or of
redaction across all runtime logs.

This run did not inspect the Aspire dashboard, establish the collected span
identities, or verify TLS export. It did not exercise payment-exception or
inventory-inconsistency alert delivery, nor inspect all live log sinks. The
earlier connected assertion used a separate test collector. Dashboard/TLS,
end-to-end alert delivery and broader live-log redaction remain open; NFR-06
is not complete.
