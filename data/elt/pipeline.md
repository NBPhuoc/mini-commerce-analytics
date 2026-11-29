# Operational Dagster pipeline (#16)

`operational_pipeline_job` acquires the publisher advisory lease, reads the current published revision, extracts a repeatable-read merchant snapshot or journal window, merges it into a new run-specific schema, builds the pinned dbt project, checks controls and atomically publishes five aggregate marts. The `operational_pipeline_schedule` ticks every 15 minutes UTC; enable it in Dagster. `synthetic_runtime_job` remains available. A run with op config `full_refresh: true` requests a fresh full source snapshot, not a reconstructed historical snapshot. Retain all candidate schemas: they are the incremental baseline and published versions.

## Aspire interface

Set these environment variables on the Dagster process (never commit or log their values):

- `MEC_MERCHANT_EXTRACT_DSN`: libpq connection string to the merchant database as the existing read-only extractor role with SELECT on all views listed in `extract.md`, including journal, with migrations through 0012 installed. No provider schema or base-table grants.
- `MEC_ANALYTICS_DBT_DSN`: libpq connection string to the analytics database as `analytics_dbt`. Include explicit `host`, `port`, `dbname`, `user`, and `password`; the dbt profile is generated temporarily. This role owns run-specific schemas, staging data and dbt objects. It requires CONNECT and CREATE on the analytics database, and must retain access to its previous schemas. The role performs both raw loading and dbt construction; a separate loader role is not currently used.
- `MEC_ANALYTICS_PUBLISHER_DSN`: libpq connection string to the same analytics database as `analytics_publisher`; the role must own `ops` and `published` as in `publication.md`, and have CONNECT. The dbt owner grants USAGE and SELECT on each new candidate schema to `analytics_publisher`; role name must be exactly `analytics_publisher`. The publisher needs its existing default grants for `analytics_bi` on published views. BI must not have access to candidate schemas.
- `MEC_CUSTOMER_HMAC_KEY`: persistent high-entropy secret, identical across runs. Changing it requires a full rebuild and invalidates pseudonym continuity. Provision through a secret store, not an image or source file.

The image includes `data/dbt` and the locked `mec-elt` workspace. dbt uses a private temporary profile and target directory, and tables are retained in the analytics database. Use separate credentials and PostgreSQL databases for source and analytics. Candidate schema names are generated from random run IDs, not user SQL.

Optional telemetry requires both `OTEL_EXPORTER_OTLP_ENDPOINT` (HTTP OTLP base URL)
and `MEC_ELT_TRACING_DSN` (a separate `merchant_tracing` login with only the
0015 function grant). Without both, no tracing connection or export is attempted.
The dedicated connection queries at most 100 non-NULL OrderPlaced contexts in
the actual extracted revision window, with two-second connection, statement and
export timeouts. Each validated link carries its actual journal revision; the span
also records the extracted revision bounds and Dagster run ID. The sample is bounded
and may omit an order when more than 100 qualifying revisions exist.
Contexts are never part of analytics data or manifests. After successful publication
and release of the publisher lease and connection, tracing failures are ignored.
The synchronous OTLP export suppresses its own exporter logger on the exporting
thread to avoid logging untrusted collector responses and exceptions.
Configure TLS through the normal libpq and OTLP settings; do not disable
certificate verification. The Full container sets `SSL_CERT_FILE` to its system CA
bundle because the pinned Python HTTP exporter otherwise uses the requests/certifi
bundle. Aspire must install its development CA into that system bundle. This has not
been proven on a running Full graph.

## Boundaries and outstanding acceptance

Source controls are independent global and per-Vietnam-business-day counts and exact sums captured by `extract_snapshot` in the same repeatable-read transaction. They are compared with merged safe raw entities and candidate fact relations before publication; the daily controls do not directly query the derived mart tables. Five aggregate marts are published: daily order/cash, delivered SKU, cancellation cohort, customer-day and inventory. The cursor is the publication pointer and moves only in the successful publication transaction; a failed candidate retains the last-good version and marks it stale.

The immutable run schemas preserve complete input state for incremental merges. Same-revision replay is idempotent, journal tombstones remove deleted mutable entities, and the controlled full backfill re-extracts retained source rows without changing their revision. `full_refresh` means a fresh complete source snapshot at its captured cutoff; it is not an arbitrary historical-time query. The 15-minute schedule, failure retention, same-cutoff reconciliation and protected publication are covered by the connected acceptance evidence in [M5](../../docs/evidence/m5.md) and [M6](../../docs/evidence/m6.md).

Remaining release gates are not M5 feature gaps: representative-scale freshness and load, clean-checkout setup, full P0/release coverage, candidate retention policy, and owner sign-off are tracked in M6 readiness. The measured scheduled M5 fixture published in 563.523 seconds, below the 30-minute normal freshness bound; this is fixture evidence, not representative-scale evidence.
