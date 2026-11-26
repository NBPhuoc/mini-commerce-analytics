# Issue #26 · local browser-proxy authentication proof

## Topology and trust boundaries

This is a local-only verification recipe. It does not deploy services, edit AppHost configuration, publish ports, or authorize a public deployment.

```text
Browser/test client
  ├─ http://127.0.0.1:3100  Next.js production Storefront
  │    └─ /api/v1/* → Storefront route handler → local recording tap → isolated Merchant API
  └─ http://127.0.0.1:3101  Vite production preview-admin (static shell only)
```

The Next route handler calls `proxyBrowserRequest` from `packages/contracts/src/browser-proxy.ts`. The local tap forwards requests to the actual isolated Merchant API and records only method/path, allowing a denial to assert no upstream arrival. The script starts the already-built production servers; it does not start the API or its database. The API must be an isolated local test profile with synthetic accounts and the same test JWT key/issuer/audience as the script.

**Admin topology limitation:** `apps/admin/vite.config.ts` configures a static MPA preview and contains no `/api/v1` server proxy. This proof starts and checks the production Admin shell but exercises authenticated requests through the implemented Storefront proxy. A deployment serving Admin must provide its same-origin `/api/v1` edge route; that edge integration is not present in this repository and is not claimed as verified here. Integration hooks: configure both browser origins as trusted in the isolated API, then run an edge-to-API proxy check for the Admin origin as part of the lead-owned deployment/AppHost integration. No edits to lead-owned files are included.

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

Prerequisites: Node 24, pnpm 10, built `@mec/config`, contracts, Storefront and Admin; an already running isolated Merchant API with migrations and disposable synthetic fixture accounts. Do not point this runner at a shared, demo, or production API. The fixture origins must be `http://127.0.0.1:3100` (Storefront) and `http://127.0.0.1:3101` (Admin), and its `APP_ENV` must permit loopback HTTP. The API JWT key, issuer and audience supplied to the runner must match that API process.

Set these process-only variables without echoing them:

- `MEC_PROXY_API_URL`: loopback URL of isolated Merchant API.
- `MEC_PROXY_CUSTOMER_TOKEN`: active synthetic Customer access token.
- `MEC_PROXY_ADMIN_TOKEN`: active synthetic Admin access token.
- `MEC_PROXY_REVOKE_TOKEN`: separate active synthetic Customer token/session; the test logs this session out.
- `MEC_PROXY_JWT_SECRET`, `MEC_PROXY_JWT_ISSUER`, `MEC_PROXY_JWT_AUDIENCE`: isolated API test signing configuration. The test uses this key only to create a correctly signed expired token and CSRF proof; production configuration is unchanged.

Build and run from repository root:

```sh
pnpm --filter @mec/config build
pnpm --filter @mec/contracts build
pnpm --filter @mec/storefront build
pnpm --filter @mec/admin build
node tests/integration/m6-proxy-auth/run.mjs
```

The script starts `next start` and `vite preview`, then checks a public catalog read, absent bearer, authorized Customer `/me`, authorized Admin account listing, Customer-vs-Admin 403, correctly signed expired token, actual logout/revocation, and proxy 404 for provider transaction, tester scenario, callback, readiness, internal provider and diagnostics paths. It asserts all denials leave the tap's upstream request count unchanged. It captures server output in memory and checks for fixture JWTs/key; test output contains only pass labels. The proxy's generic error body is checked for exact `NOT_FOUND` and credential absence. The recording tap never records request headers, bodies, cookies or tokens.

The exercise proves real API authorization only when run against that isolated API and real seeded synthetic sessions. The script has not been run against a live API in this worktree; no runtime result is claimed. This local topology does not test TLS, external ingress/WAF behavior, an Admin edge proxy, full redaction in an API's separately managed logs, or public deployment.
