# M5 BI browser handoff

Implemented in `apps/admin` on `feat/m5-16-analytics-ui`.

- Existing memory-only Admin session flow now admits Analyst sign-in via `/auth/login`, `/me`, refresh cookies and bearer access tokens. Analysts see analytics only; Admins retain account, catalog, inventory and order tools and gain analytics. Operators retain existing catalog/inventory and order tools. Other roles remain denied. No local storage or alternate authentication path.
- Analytics includes accessible overview, orders, products, customers and inventory tabs. Reports send Vietnam business-day `from` inclusive and `to` exclusive. Product reports/export can filter by SKU and category. The initial range is today through tomorrow in `Asia/Ho_Chi_Minh`.
- Each response displays its returned publication version, cutoff revision and successful publication time. Stale publication and no-data state have explicit labels. No-data is not displayed as zero. Integer VND values remain whole VND with Vietnamese grouping; null monetary values display `N/A`.
- CSV export calls the authenticated `/api/v1/analytics/export` endpoint with the current dates, selected dataset and product filters. Server-side allowlists, role checks, publication binding and spreadsheet escaping remain authoritative.
- Existing commerce/admin screens stay behind their previous Admin/Operator roles. The analytics outage is surfaced without changing those flows.

## Gaps / evidence

- Connected warehouse/API/browser acceptance is not claimed. Project status records connected Full acceptance and real publication proof as pending; no Docker image was pulled.
- The export API exposes separate `cash`, `cancellation`, `products`, `customers` and `inventory` datasets. Orders export uses the cancellation dataset; the API has no combined export for all columns shown by the orders report.
- This handoff does not change publication, status, route permissions, proxy allowlists, analytics serving, external BI or Dashboard sharing.
