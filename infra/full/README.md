# Full analytics graph

`pnpm dev:full --isolated` adds a separate analytics PostgreSQL, its one-shot bootstrap, a Dagster code location, daemon and web UI, and Metabase. Bootstrap requires a fresh local cluster. Dagster's image and dependencies are pinned in [data/Dockerfile](../../data/Dockerfile) and [data/uv.lock](../../data/uv.lock). The code location uses the restricted merchant extractor and analytics loader. Dagster's run storage has a separate database and role.

Open Metabase through the authenticated Aspire dashboard on loopback. Create a local administrator during initial setup and configure the published data source with `analytics_bi`. The analytics bootstrap creates that role with read access to `published`. For the data source host and port, use the values of `MB_DB_HOST` and `MB_DB_PORT` on the Metabase resource. Take the analytics database name from the path of the code resource’s `ANALYTICS_DATABASE_URL`, and use the `analytics-bi-password` parameter. Use a password manager for the operator account. Metabase metadata uses its own database and role. Public sharing and embedding are disabled.

The profile includes a synthetic Dagster job. See [SP-05](../../tests/spikes/analytics/metabase/README.md) for the protected publication fixture and [SP-06](../../docs/evidence/sp06.md) for the integrated runtime checks.
