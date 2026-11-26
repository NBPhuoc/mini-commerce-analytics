# M5 BI serving handoff

`AnalyticsModule` serves read-only aggregates from the dedicated `ANALYTICS_BI_DATABASE_URL` connection. Import it from the Merchant API composition root when integrating; this issue's exclusive path does not include `app.module.ts`. It requires `IdentityModule` for per-request live session and role checks. Do not reuse the merchant OLTP pool for BI.

The reader uses one read-only `REPEATABLE READ` transaction per request, including `published.status` and every selected stable view. It references only fixed `published` relation names and fixed column allowlists. The database role must have `CONNECT`, `USAGE` on `published`, and `SELECT` on approved views only; never grant it `ops`, candidate, raw, staging, core, or mart access. A database connection/query failure maps to 503; invalid date/filter input is 400. Each route requires a `from` date inclusive and `to` date exclusive, both Vietnam business-day strings (`YYYY-MM-DD`); product filters are SKU/category only. CSV applies spreadsheet-formula escaping and reports the same publication version and date range.

## Published relation contract

The verified dbt relations are `mart_daily_orders_cash`, `mart_daily_cancellation_cohort`, and `mart_daily_delivered_sku`; the publisher installs those as same-named views in `published`. Cash/order aggregates are not filtered by product. Product results include only historical SKU/category labels and merchandise aggregates. Column allowlists intentionally exclude order/customer identities.

The pipeline owner must align these provisional aggregate relations before publication:

- `published.mart_customers_daily(business_date date, new_customers bigint, repeat_customers bigint, history_complete boolean)`. Daily counts only; no pseudonym, account/customer key, contact, or other row-level identity.
- `published.mart_inventory(business_date date, sku_id text, sku_name text, category_id text, category_name text, physical bigint, reserved bigint, available bigint, low_stock_threshold bigint, low_stock boolean)`. One row per SKU per successful publication snapshot. No order/customer identity. The pipeline must retain the selected cutoff and must not backdate a current snapshot.

Inventory fields are explicitly assumptions pending Dagster alignment. The API contract uses the shared `business_date` date key for bounded filtering; adapt the view contract and server together if the agreed inventory snapshot key differs. `ANALYTICS_BI_DATABASE_URL` is a deployment secret and must not be committed or logged.
