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
