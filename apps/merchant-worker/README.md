# Merchant worker scaffold

Build workspace dependencies first, then run `pnpm --filter @mec/merchant-worker build` and `pnpm --filter @mec/merchant-worker start`. Health listens on `HOST` (default `127.0.0.1`) and `PORT` (default `4001`). `MERCHANT_DATABASE_URL` and `REDIS_URL` are runtime connections; missing or unreachable services do not prevent startup. Readiness requires access to `merchant.scaffold_items` and a running Redis-backed BullMQ worker. The `merchant-scaffold` queue only accepts harmless `bootstrap` jobs; it has no business processing.

After building, run `pnpm --filter @mec/merchant-worker test` with `TEST_MERCHANT_DATABASE_URL` and `TEST_REDIS_URL` pointing to disposable, empty services. The test creates and drops the `merchant` schema and obliterates the `merchant-scaffold` queue; never use development resources. Tests skip integration cases if either URL is absent.
