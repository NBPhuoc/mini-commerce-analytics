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

No live OTLP, application, database, Dagster, signed payment callback or dashboard was exercised in this diagnostic. NFR-06 remains open. The lead must run an isolated Full fixture after the load window and match the synthetic checkout's persisted context and journal revision to the worker parent and Dagster link, independently verify the actual signed callback trace, and inspect redaction and alerts. Do not retain callback payloads, credentials, headers or personal data as evidence.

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
