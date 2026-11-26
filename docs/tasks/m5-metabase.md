# M5 #16 · Protected Metabase provisioning

`node infra/full/metabase-setup.mjs` provisions the local authenticated Metabase instance already started by Aspire Full. It logs in with an existing Metabase operator account, registers `analytics_bi` as the source, creates the `M5 Protected Demo` collection and `M5 Analytics Overview` dashboard, and upserts four questions against only `published.mart_daily_orders_cash`, `published.mart_daily_cancellation_cohort`, `published.mart_daily_delivered_sku`, and `published.status`.

The fixed names make replay idempotent. A pre-existing data source with the same name is accepted only when host, port, database, and `analytics_bi` username match; existing M5 dashboard/cards must remain in the named M5 collection. Other objects are never modified. The dashboard includes daily orders/merchandise/receipts/refunds, cancellation cohort, delivered category/SKU rank, and publication freshness/error state. Current customer and inventory published relations are not guaranteed by the M5 candidate contract; neither is queried. Add those cards only after the integration owner confirms their published relation names and columns.

## Environment contract

All values are process environment; credentials are never command-line arguments or emitted in output. The setup API origin is restricted to HTTP loopback.

| Variable                  | Value                                                                |
| ------------------------- | -------------------------------------------------------------------- |
| `METABASE_BASE_URL`       | `http://127.0.0.1:<Metabase host endpoint port>`                     |
| `METABASE_ADMIN_EMAIL`    | Existing local Metabase operator email                               |
| `METABASE_ADMIN_PASSWORD` | Existing local operator password, secret                             |
| `ANALYTICS_BI_HOST`       | Analytics PostgreSQL host reachable from the setup executable        |
| `ANALYTICS_BI_PORT`       | Analytics PostgreSQL host endpoint port                              |
| `ANALYTICS_BI_DBNAME`     | Analytics database name from Dagster code's `ANALYTICS_DATABASE_URL` |
| `ANALYTICS_BI_PASSWORD`   | Aspire `analytics-bi-password` parameter, secret                     |

The current `infra/full/register.mts` owns the Metabase and analytics resources. Root wiring should register this setup as a one-shot Node executable after Metabase and the published pipeline are ready, pass its host-mapped Metabase endpoint and analytics host/port/database, and resolve only the two passwords from Aspire secret parameters. Do not put secrets in executable arguments, checked-in env files, logs, or the public dashboard. Avoid AppHost root or merchant-auth changes in this scoped handoff; the integration owner owns resource dependencies and environment references. Existing Metabase configuration must keep `MB_ENABLE_PUBLIC_SHARING=false`, `MB_ENABLE_EMBEDDING=false`, and local session authentication enabled.

Before running the setup, start the connected Full graph and execute the operational Dagster job at least once so the stable published views exist. Use synthetic demo rows only. An empty but valid publication is acceptable; a missing view is surfaced by Metabase query execution when a card is opened. Initial Metabase administrator creation remains a manual local setup step. The Metabase metadata database is distinct from the analytics source; this setup never connects to it directly.

## Checks

`node --test tests/integration/m5-metabase/run.mjs` exercises the executable provisioning API against a loopback fake Metabase server, including first provision, authorized replay, view allowlisting, source credential scope, and no duplicate dashboard cards. For a controlled real test, use the credentials from the local Aspire dashboard/secret store, run the pinned Full profile with synthetic data, invoke the script in its local environment, then open the dashboard through Aspire's authenticated loopback endpoint. Confirm each card reads the current publication and that anonymous metadata/query endpoints remain denied. Never copy the operator or BI password into evidence.
