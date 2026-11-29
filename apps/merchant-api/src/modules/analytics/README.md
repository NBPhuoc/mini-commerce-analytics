# M5 BI serving handoff

`AnalyticsModule` serves read-only aggregates from the dedicated `ANALYTICS_BI_DATABASE_URL` connection. The Merchant API composition root imports it. It requires `IdentityModule` for per-request live session and role checks. Do not reuse the merchant OLTP pool for BI.

The reader uses one read-only `REPEATABLE READ` transaction per request, including `published.status` and every selected stable view. It references only fixed `published` relation names and fixed column allowlists. The database role must have `CONNECT`, `USAGE` on `published`, and `SELECT` on approved views only; never grant it `ops`, candidate, raw, staging, core, or mart access. A database connection/query failure maps to 503; invalid date/filter input is 400. Each route requires a `from` date inclusive and `to` date exclusive, both Vietnam business-day strings (`YYYY-MM-DD`); product filters are SKU/category only. CSV applies spreadsheet-formula escaping and reports the same publication version and date range.

## Published relation contract

The verified dbt relations are `mart_daily_orders_cash`, `mart_daily_cancellation_cohort`, and `mart_daily_delivered_sku`; the publisher installs those as same-named views in `published`. Cash/order aggregates are not filtered by product. Product results include only historical SKU/category labels and merchandise aggregates. Column allowlists intentionally exclude order/customer identities.

Two additional published views back the customer and inventory reports.

- `published.mart_customers_daily(business_date date, new_customers bigint, repeat_customers bigint, history_complete boolean)`. Daily counts only; no pseudonym, account/customer key, contact, or other row-level identity.
- `published.mart_inventory(business_date date, cutoff_at timestamptz, sku_id text, physical bigint, reserved bigint, available bigint, low_stock_threshold bigint, is_low_stock boolean, age_seconds_at_publication bigint)`. One row per SKU per successful publication snapshot. No order/customer identity. The pipeline must retain the selected cutoff and must not backdate a current snapshot.

Inventory rows use the valid snapshot at the end of the selected range and carry the exact cutoff. A range before the first available snapshot returns the no-data state. `ANALYTICS_BI_DATABASE_URL` is a deployment secret and must not be committed or logged.
