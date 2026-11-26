# Issue #26 · local browser-proxy authentication proof

## Topology and trust boundaries

This is a local-only verification recipe. It does not deploy services, edit AppHost configuration, publish ports, or authorize a public deployment.

```text
Aspire-owned integration test
  ├─ STOREFRONT_BASE_URL → Next.js Storefront → /api/v1 route handler
  │                                      └→ Merchant API
  └─ ADMIN_BASE_URL → infra/apphost/preview-admin.mjs middleware
                                      └→ Merchant API
```

Both handlers call `proxyBrowserRequest` from `packages/contracts/src/browser-proxy.ts`; the API remains the authentication and authorization authority. `preview-admin.mjs` serves the built Admin frontend and proxies same-origin `/api/v1` requests. The test uses the existing Aspire E2E runtime and both published origins; it starts no servers and inserts no recording tap.

The integration test does not observe requests inside Merchant API. `tests/integration/m1-browser-proxy/run.mjs` exercises the same shared proxy function through a real local HTTP fixture and verifies denied requests do not arrive upstream. Runtime denial responses are checked for exact `{"code":"NOT_FOUND"}` and for credential leakage. The test emits only pass labels; it does not capture Aspire service logs.

AppHost and launcher wiring remain lead-owned. The lead supplies both origins, the seeded demo Admin password, and a per-run `MEC_PROXY_TEST_JWT_KEY`; the API's `JWT_SECRET` must be that same hex key. The test verifies an issued session token's HMAC against the key before signing an expired token using the API helper's verified HS256/hex-key interpretation and the issued token's issuer/audience. Logout uses the refresh/CSRF cookie returned by registration, not a synthesized cookie.

The API identity controller accepts only configured `STOREFRONT_ORIGIN` and `ADMIN_ORIGIN` values. Aspire must configure both actual origins as trusted browser origins.

## Browser-proxy route inventory

The proxy allows only the method/path entries in `browser-proxy.ts`; it matches the exact pathname and forwards query strings only for an allowed route. The proxy is routing, not authorization: Merchant API session, ownership, role and permission checks remain authoritative on every protected operation.

| Exposed method/path family | Upstream authority / exception |
| --- | --- |
| `POST /auth/register`, `/auth/login`, `/auth/refresh`, `/auth/logout`, `/auth/password-reset/request`, `/auth/password-reset/confirm` | Identity API; register/login/reset request/confirm are intended unauthenticated flows; refresh uses scoped refresh/CSRF cookies; logout validates bearer session and CSRF. |
| `GET /categories`, `/products`, `/products/:uuid`, `/catalog/images/:uuid` | Public active catalog/media reads. |
| `GET|PATCH /me`; `GET|POST /me/addresses`; `PATCH|DELETE /me/addresses/:uuid`; `POST /me/addresses/:uuid/default` | Customer session and account/ownership checks by Identity/Customer modules. |
| `GET /cart`; `PUT|DELETE /cart/lines/:uuid`; `POST /cart/merge`; `PUT /cart/merge/:uuid/resolution` | Customer or guest-cart ownership rules in Cart; mutations also require trusted Origin. |
| `POST /checkout/quotes`; `GET|POST /orders`; `GET /orders/operations/:uuid`; `GET /orders/:uuid`; `POST /orders/:uuid/cancel`; `POST /orders/:uuid/cancellation-requests`; `POST /orders/:uuid/payment-attempts`; `GET /orders/:uuid/payment-status` | Checkout/Orders enforce authenticated owner and state/command rules; mutations require trusted Origin. |
| `GET|POST /admin/categories`, `PATCH /admin/categories/:uuid`, `PUT /admin/categories/:uuid/activation`; `GET|POST /admin/products`, `GET|PATCH /admin/products/:uuid`, `POST /admin/products/:uuid/archive`, `POST /admin/products/:uuid/skus`, `PUT /admin/products/:uuid/activation`; `POST /admin/products/:uuid/images`, `DELETE /admin/products/:uuid/images/:uuid`; `PATCH /admin/skus/:uuid`, `POST /admin/skus/:uuid/archive` | Catalog/Admin checks current Admin or Operator permissions per action; upload validation is server-side. |
| `GET /admin/inventory`, `GET /admin/inventory/:uuid/movements`, `POST /admin/inventory/:uuid/adjustments` | Inventory checks current Admin/Operator permissions and audit requirements. |
| `GET /admin/orders`, `GET /admin/orders/:uuid`, `GET /admin/orders/:uuid/return`, `GET /admin/orders/cancellation-requests/pending`, `POST /admin/orders/:uuid/actions/{cancel,confirm,prepare,pack,handover,deliver,fail,retry,inspect,close}`, `POST /admin/orders/:uuid/cancellation-requests/:uuid/{approve,reject}` | Fulfillment/order command-specific Operator/Admin permission and state checks. |
| `GET /admin/refunds`, `POST /admin/refunds/:uuid/actions/{approve,retry}` | Refund-specific Admin/Operator checks in Merchant API. |
| `GET /admin/accounts`, `GET /admin/audit`, `GET /admin/settings`, `PATCH /admin/settings` | Access-admin/config policy checks; Admin-only actions stay upstream-enforced. |
| `GET /analytics/{status,overview,orders,products,customers,inventory,export}` | Analytics API checks Admin/Analyst grants; Data Operator receives only explicit job permissions on routes that are not in this browser allowlist. |

Paths under the table are relative to `/api/v1`. The exact UUID patterns, methods, static paths, body/header policy and route matcher are maintained in `packages/contracts/src/browser-proxy.ts`; update this inventory with any allowlist change. Public API exceptions outside this browser allowlist include the hosted payment page and signed provider callback; neither is browser-proxy access. The internal Mock Payment Gateway routes and `/mock-payment/test/scenarios/:id` tester controls are never browser-proxy routes. Diagnostics/health and arbitrary paths are also denied. The mock provider remains an embedded API module with its separate service secret and database role, not a public service.

## Focused verification

Prerequisites: Node 24, built contracts/Storefront/Admin assets, and the lead-owned Aspire E2E runtime with its seeded `admin@example.test` account. Use an isolated Aspire graph with synthetic data; never point this check at shared or production services.

The lead-owned AppHost supplies these process-only variables to the integration test:

- `STOREFRONT_BASE_URL`: Aspire-published Storefront origin.
- `ADMIN_BASE_URL`: Aspire-published Admin origin served by `infra/apphost/preview-admin.mjs`.
- `MEC_DEMO_ADMIN_PASSWORD`: password for the seeded synthetic Admin account.
- `MEC_PROXY_TEST_JWT_KEY`: unique per-run 32–64-byte hex key, also configured as the API's `JWT_SECRET`.

The test registers one synthetic Customer and logs in as that Customer and the seeded Admin. This performs one registration and one login per identity, within the API's limits. It checks public catalog, absent sessions, valid Customer and Admin sessions, Customer denial on an Admin route, an expired access token, and a revoked registration session on both origins. It logs out the registration-issued session using its actual CSRF cookie. It checks exact `{"code":"NOT_FOUND"}` responses for private mock-provider, tester, diagnostics, health, internal, and callback routes. No servers or taps are started by the test.

Run `node tests/integration/m6-proxy-auth/run.mjs` from the repository root inside the existing Aspire E2E runtime. The test prints only pass labels and checks that response bodies do not contain the supplied password, signing key, or issued tokens. It does not capture Aspire service logs. Upstream non-arrival is evidenced separately by `tests/integration/m1-browser-proxy/run.mjs`, which exercises the same shared proxy handler and checks the upstream request count for each denied route.

This check exercises the handlers and backend on both configured origins; it does not prove TLS, external ingress/WAF behavior, public deployment, or server-log redaction. It does not alter AppHost configuration or launch/stop the Aspire runtime.
