# M4 storefront and Admin UI handoff

Branch: `feat/m4-15-ops-exception-ui`. Implementation commit: `27823ae` (`M4-15: Add exception and refund operations UI`).

Scope: Storefront cancellation actions and Admin cancellation, delivery-exception and full-refund operations. Baseline: CR-001; FR-08/09/10/11, S08–S12, ADR-16. UI calls the existing merchant routes and sends the current order/refund version; Admin commands require reasons and use the API client's UUID idempotency key. Return inspection quantities are bounded by current per-line remaining quantities. No proxy/OpenAPI changes; lead must expose the cancellation, return, exception and refund routes through the browser allowlist/contracts.

## Proof and limitations

- `pnpm exec prettier --write apps/storefront/src/app/orders/orders-client.tsx apps/admin/src/main.tsx` — blocked: Prettier executable unavailable (`Command "prettier" not found`).
- `pnpm --filter @mec/storefront build` — blocked: `next` unavailable; pnpm reports the workspace `node_modules` is missing.
- `pnpm --filter @mec/admin build` — blocked: `vite` unavailable; workspace `node_modules` is missing.
- Storefront and Admin typecheck commands also attempted; both blocked because `tsc` is unavailable.
- No dependency installation or Docker pull attempted. No browser runtime checks performed.

## Remaining integration/browser checks

Lead: allowlist and contract the owned cancellation-request, pending/decision, Admin return/exception and refund routes. On the integrated runtime, verify paid pre-confirm cancellation, customer cancellation request/decision, stale-version and same-key replay behavior, exception retry blocked after any inspection, exact cumulative return line limits, fully inspected close and required full-refund workflow. Exercise Vietnamese copy, keyboard/accessible feedback and responsive browser layouts.
