# Merchant API scaffold

Build workspace dependencies first, then run `pnpm --filter @mec/merchant-api build` and `pnpm --filter @mec/merchant-api start`. The API listens on `HOST` (default `127.0.0.1`) and `PORT` (default `4000`). `MERCHANT_DATABASE_URL` supplies the merchant runtime PostgreSQL connection; absent or unreachable PostgreSQL does not prevent startup. Readiness requires SELECT access to `merchant.scaffold_items`, owned by G3-04B. No migrations or business routes run at startup.

After building, run `pnpm --filter @mec/merchant-api test` with `TEST_MERCHANT_DATABASE_URL` pointing to a disposable, empty database. The integration test creates and drops its `merchant` schema; never use a development database. Tests skip the database cases when the URL is absent.
