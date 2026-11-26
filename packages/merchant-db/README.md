# G3-04B OLTP scaffold

Install with `pnpm install --frozen-lockfile`. The package pins Drizzle ORM, Kit and pg.

Set `APP_ENV=development` or `test` and use loopback database URLs without query parameters. Provision a new isolated PostgreSQL 17 cluster, generate five independent high-entropy passwords in a local secret store, and provide `BOOTSTRAP_ADMIN_DATABASE_URL`, `MERCHANT_MIGRATOR_PASSWORD`, `MERCHANT_RUNTIME_PASSWORD`, `MERCHANT_EXTRACTOR_PASSWORD`, `MOCK_MIGRATOR_PASSWORD`, and `MOCK_RUNTIME_PASSWORD` in the process environment. Run `node infra/postgres/oltp/bootstrap.mjs` once. Bootstrap refuses existing role names; it is not a role rotation tool. Keep the admin credential out of app processes. No password defaults are provided.

Run `node scripts/migrate.mjs` with `MERCHANT_MIGRATOR_DATABASE_URL` and `MOCK_MIGRATOR_DATABASE_URL` for the same database. The merchant session holds a database advisory lock across both independent Drizzle transactions and ledgers; a mock failure leaves committed merchant migrations in place, and rerunning resumes. Migrations never run at API startup. Back up both schemas before upgrades; use additive expand/contract, restore a consistent backup for irreversible failures. The merchant config and the API-private mock config use schema filters and separate migration ledgers. Schema definitions and reviewed SQL must evolve together, with generated Drizzle snapshot metadata reviewed when subsequent changes are generated.

Run `node scripts/seed.mjs` with `MERCHANT_DATABASE_URL` as merchant_runtime. The one deterministic scaffold row is not business or analytics data; no source projection is exposed to the extractor. No business routes or payment tables exist. The placeholder table is not an extractable business entity and needs no journal entry; real seed/migration changes must journal or signal a full rebuild per ADR-07.

Reproduce real PostgreSQL tests from the repository root with Docker running:

```sh
pnpm install --frozen-lockfile
pnpm build
node tests/integration/merchant-db/run.mjs
```

The test generates credentials, starts its own PostgreSQL 17.12 and Redis 8.12.0 containers with a dynamic loopback ports and removes them. It tests fresh/repeat, seed twice, denied privileges and a missing mock schema grant, then retries. The upgrade fixture manually applies the checked-in merchant 0000 SQL and inserts its genuine Drizzle hash/timestamp before running 0001; it verifies preserved data. This is an incremental scaffold migration check, not a historical product-release upgrade or rollback test.
