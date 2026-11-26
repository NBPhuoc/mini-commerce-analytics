# API contracts

`openapi/v1.yaml` is the public OpenAPI 3.1 contract and source of generated
browser types. `openapi/internal-v1.yaml` remains a separate, pathless contract;
do not expose internal provider routes through the browser proxy.

## Browser authentication

Browser apps call the same-origin proxy. Registration/login return a 15-minute
bearer access JWT for memory-only use; never store it in localStorage, cookies,
or URLs. The API sets an opaque rotating refresh token in an HttpOnly, Secure,
SameSite=Lax cookie scoped to /api/v1/auth/refresh. Refresh lifetime is at most
seven days from login. The separate readable SameSite=Lax CSRF cookie is scoped
to /. Copy it into X-CSRF-Token for refresh/logout. Storefront cookies are
mec_shop_refresh and mec_shop_csrf. Admin cookies are mec_admin_refresh and
mec_admin_csrf. Configured STOREFRONT_ORIGIN and ADMIN_ORIGIN select the cookie
pair and must match the browser Origin for register, login, refresh and logout.
Logout authenticates by bearer, checks the session CSRF and clears both cookies.
No wildcard credentialed CORS. Refresh rotation is
serialized, and reuse revokes the session family. Logout, password reset, and
account lock revoke applicable sessions immediately. Local HTTP is an explicit
localhost development exception to Secure cookies; prefer local HTTPS.

Reset requests return the same `202` acknowledgment whether the normalized
email exists. Tokens are single-use and expire after 30 minutes; the raw token
is sent only through local Mailpit and never returned or logged. Passwords are
12–128 characters and are not trimmed or normalized.

## Ownership, permissions, and errors

Every request checks active account/session, current grants, and ownership
server-side. Roles are explicit and additive only as granted: `Customer`,
`Operator`, `Admin`, `Analyst`, `DataOperator`. Public registration creates
Customer only. Admin alone manages account access and reads audit; Operator
does not gain account/role administration. Grants default-deny, and no role
implicitly grants Analyst/DataOperator. Lock, unlock, and role changes require
a reason, idempotency key, audit, and last-active-Admin protection.
Successful account commands return only the account ID, status and grants.
Replays return the same safe result. Reload the account list for the current
profile data.

Own profile/address routes use `/api/v1/me`; foreign address identifiers return
the same generic `404 NOT_FOUND` as absent resources. Authenticated actors
without a required role receive `403 FORBIDDEN`. `401 UNAUTHENTICATED` denotes
missing, expired, or revoked sessions; `400 INVALID_INPUT` includes field
errors; `409 CONFLICT` reports uniqueness/state/last-Admin conflicts; `429`
includes `Retry-After`. Errors contain a stable code, safe localized message,
field errors, correlation ID, and retryable flag; never expose stack traces,
credentials, reset tokens, or unnecessary PII. Audit reads are immutable and
return only whitelisted safe fields.

## M2 catalog and inventory API

All routes are under `/api/v1`. Public routes require no bearer token. All
admin routes require an active bearer session and server-side action-grant
checks on every request; route guards in the UI are not authorization.
`Operator` and `Admin` receive explicit `catalog.manage`, `inventory.read`, and
`inventory.adjust` grants. Other roles receive none by implication. Writes
require `Idempotency-Key` (UUID); mutable state commands require
`expectedVersion` as a decimal string. Replay of the same actor/action/key and
payload returns the original result; key reuse with a different payload is a
409 `IDEMPOTENCY_CONFLICT`. Catalog and inventory mutation, audit, immutable
movement (where applicable), and change-journal entry commit atomically.

| Method    | Endpoint                                       | Access / contract                                                                                                                                                                                               |
| --------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET       | `/categories`                                  | Public active categories; paged.                                                                                                                                                                                |
| GET       | `/products`                                    | Public combined `q`, `categoryId`, `minPrice`, `maxPrice`, `available`, `sort`, `page`, `pageSize`. Price and stock filters qualify the same SKU. Sort is `newest`, `priceAsc`, or `priceDesc`; ID breaks ties. |
| GET       | `/products/{productId}`                        | Active detail with SKU variants, exact VND price/availability, image and available count. Draft is generic 404. Inactive/archived is a safe 200 unavailable projection with no draft fields.                    |
| GET/POST  | `/admin/categories`                            | `catalog.manage`; paged list/create.                                                                                                                                                                            |
| PATCH     | `/admin/categories/{categoryId}`               | `catalog.manage`; update category name.                                                                                                                                                                         |
| PUT       | `/admin/categories/{categoryId}/activation`    | `catalog.manage`; `ACTIVE`/`INACTIVE`, expected version. Cannot deactivate while active products reference it.                                                                                                  |
| GET/POST  | `/admin/products`                              | `catalog.manage`; paged search/list and create draft.                                                                                                                                                           |
| GET/PATCH | `/admin/products/{productId}`                  | `catalog.manage`; retrieve/update product management representation.                                                                                                                                            |
| PUT       | `/admin/products/{productId}/activation`       | `catalog.manage`; activation requires active category, valid image, and valid active SKU.                                                                                                                       |
| POST      | `/admin/products/{productId}/archive`          | `catalog.manage`; terminal archive, reason and expected version; never hard-delete history.                                                                                                                     |
| POST      | `/admin/products/{productId}/skus`             | `catalog.manage`; create SKU with unique code and canonical per-product attributes.                                                                                                                             |
| PATCH     | `/admin/skus/{skuId}`                          | `catalog.manage`; update code, attributes, price, status. Price is a canonical decimal string, 0–1,000,000,000 VND.                                                                                             |
| POST      | `/admin/skus/{skuId}/archive`                  | `catalog.manage`; archive with reason/version, preserving referenced history.                                                                                                                                   |
| POST      | `/admin/products/{productId}/images`           | `catalog.manage`; multipart `file` and `position`; API validates JPEG/PNG/WebP magic bytes, 5 MiB maximum, 8 images maximum. RustFS bucket is private; failed replacement retains the prior valid image.        |
| DELETE    | `/admin/products/{productId}/images/{imageId}` | `catalog.manage`; remove product association, not historical snapshots.                                                                                                                                         |
| GET       | `/catalog/images/{imageId}`                    | Public allowlisted image stream only for an active product; no raw bucket key, listing, or unrestricted signed URL.                                                                                             |
| GET       | `/admin/inventory`                             | `inventory.read`; paged SKU physical/reserved/available/threshold/low-stock balances. `available = physical - reserved`.                                                                                        |
| GET       | `/admin/inventory/{skuId}/movements`           | `inventory.read`; paged immutable movement history, actor, reason and resulting balance.                                                                                                                        |
| POST      | `/admin/inventory/{skuId}/adjustments`         | `inventory.adjust`; signed nonzero `deltaPhysical`, reason, expected version, and idempotency key. Rejects decreases below reserved stock.                                                                      |

List responses use `{items, page, pageSize, total}` with default page 1,
pageSize 20, maximum 100. Money and entity versions are decimal strings;
quantities are integers. SKU status is `ACTIVE`, `INACTIVE`, or `ARCHIVED`;
product status is `DRAFT`, `ACTIVE`, `INACTIVE`, or `ARCHIVED`; category status
is `ACTIVE` or `INACTIVE`. Movement reason codes are
`INITIAL_STOCK`, `RECEIPT`, `CORRECTION`, `DAMAGE`, `LOSS`, and
`RETURN_SELLABLE`. Inventory adjustment failure maps to 409
`INSUFFICIENT_AVAILABLE`; stale version/state to `CONFLICT`; invalid fields to
400 `INVALID_INPUT`; denied action to 403 `FORBIDDEN`. Error envelope remains
`{code, message, fieldErrors, correlationId, retryable}` with safe Vietnamese
message and no storage credentials, object keys, secrets, or unnecessary PII.

M2 extends the public OpenAPI schemas only. The accepted M1 auth/customer
contract and internal provider contract remain in place; there are no
order/cart/payment endpoints added by M2.

## M3 cart, checkout, and order API

All routes below are under `/api/v1`. Guest carts use an opaque `guestCart`
HttpOnly cookie; an authenticated Customer accesses only their own cart.
Cart reads and writes accept either bearer authentication or guest identity.
Cart line writes require `expectedVersion`; quantity is 1–99 per SKU and a
cart is limited to 50 lines. Cart warnings (`INACTIVE`, `OUT_OF_STOCK`,
`PRICE_CHANGED`) are server-derived. Carts do not reserve stock.

| Method     | Endpoint                                   | Access / wire contract                                                                                                                                                                                         |
| ---------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET        | `/cart`                                    | Guest or Customer cart with version, lines, authoritative warnings, and unresolved-merge flag.                                                                                                                 |
| PUT/DELETE | `/cart/lines/{skuId}`                      | Guest or Customer; PUT takes quantity, expectedVersion, optional warning acknowledgment; DELETE takes expectedVersion.                                                                                         |
| POST       | `/cart/merge`                              | Customer; guest cookie, idempotency key, both cart versions. Consumes guest ownership once and returns preserved merge conflicts with original quantities.                                                     |
| PUT        | `/cart/merge/{mergeId}/resolution`         | Customer; idempotency key, expectedVersion, explicit per-conflict choice; unresolved results block checkout.                                                                                                   |
| POST       | `/checkout/quotes`                         | Customer; cart/address versions and optional plain-text note (≤500 chars). Returns server-derived lines, fee, positive total, address snapshot, ONLINE_MOCK, fingerprint and 10-minute expiry. No reservation. |
| POST       | `/orders`                                  | Customer; quote ID/version/fingerprint and `Idempotency-Key`. Revalidates and atomically creates order, obligation, and reservations. Same key/payload replays; mismatch is `IDEMPOTENCY_CONFLICT`.            |
| GET        | `/orders/operations/{key}`                 | Customer-owned lookup of original checkout result after an ambiguous response; absent/foreign result is hidden as `404`.                                                                                       |
| GET        | `/orders`, `/orders/{orderId}`             | Customer-owned paged history and immutable detail; foreign IDs return generic `404`.                                                                                                                           |
| POST       | `/orders/{orderId}/cancel`                 | Owner cancels only an eligible unpaid order; requires expectedVersion and `Idempotency-Key`. Reservation release is applied once.                                                                              |
| GET        | `/admin/orders`, `/admin/orders/{orderId}` | Operator/Admin with explicit `order.readOps`; current permission scope applies to both list and detail.                                                                                                        |
| POST       | `/admin/orders/{orderId}/actions/cancel`   | Scoped administrative unpaid cancellation with reason, expectedVersion, idempotency key, and command-specific authorization.                                                                                   |

Money and versions are canonical decimal strings; quantities are integers and
timestamps UTC ISO 8601. Accepted checkout is ONLINE_MOCK only, strictly
positive VND, initially `AWAITING_PAYMENT`/`UNPAID`, with immutable
`paymentDeadline = createdAt + 15 minutes`. Zero totals and unsupported payment
methods are rejected before business effects. M3 defines no payment-attempt,
confirmation, refund, or fulfillment actions.

Errors retain the existing `{code, message, fieldErrors, correlationId,
retryable}` envelope. Checkout errors include `ZERO_TOTAL_NOT_ALLOWED`,
`INVALID_ADDRESS`, `QUOTE_CHANGED`, `QUOTE_EXPIRED`, `OUT_OF_STOCK`, and
`IDEMPOTENCY_CONFLICT`; foreign owned resources use `NOT_FOUND`.

## Checks

From the repository root:

```sh
pnpm --filter @mec/contracts lint
pnpm --filter @mec/contracts typecheck
pnpm --filter @mec/contracts generate
pnpm --filter @mec/contracts check:generated
```

`src/generated/v1.ts` is generated; edit the OpenAPI source, not generated
output. `src/index.ts` exports generated types and `createApiClient`, a typed
`openapi-fetch` client. Application/runtime wiring is not part of this package.

After starting a real API implementation, run
`CONTRACT_BASE_URL=http://localhost:<port> pnpm --filter @mec/contracts check:runtime`.
The check requests `/health/live` (200, `{"status":"ok"}`) and readiness
(default 200, same body). To exercise an unavailable dependency, set
`HEALTH_READY_EXPECT_STATUS=503`; readiness must then return
`{"status":"unavailable"}`. The check does not start or mock an API.
