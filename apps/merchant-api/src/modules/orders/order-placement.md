# Order placement integration (#14)

Import `OrderPlacementModule` into the application composition to expose `POST /api/v1/orders` and `GET /api/v1/orders/operations/:key`. Composition is owned by the integration lead. The module uses `IdentityModule` and `calculateCheckoutSnapshot`; migrations 0007 and 0008 and configured store settings are required.

`originalOrder(client, accountId, orderId)` projects the original successful placement response from immutable order and line fields. It deliberately reports initial status, payment status and version, even after later lifecycle changes. It requires an already-authorized account ID and checks order ownership; it is not a current-order read projection. Success operation keys contain only an order reference. Failed business results contain only the safe error envelope and status. Callers must not store address, note or other order PII in operation keys.

The command serializes actor/action/key, rechecks the session and Customer grant under locks, then delegates catalog/cart/settings/address/balance locking and quote comparison to the checkout snapshot helper. Placement, stock movements, audit, outbox and one final source journal batch commit together. The PostgreSQL acceptance test is `node tests/integration/m3-order-placement/run.mjs` after building the merchant API and its workspace dependencies; it provisions disposable synthetic resources.

Placement retries a confirmed rolled-back PostgreSQL deadlock or serialization failure up to three times with 10–30 ms jitter, retaining the operation key and rechecking authorization on every attempt. Errors after COMMIT starts, failed rollbacks, and business conflicts are not retried; resolve an unknown outcome using the original key.
