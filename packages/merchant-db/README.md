# G3-04B OLTP scaffold

Install with `pnpm install --frozen-lockfile`. The package pins Drizzle ORM, Kit and pg.

Set `APP_ENV=development` or `test` and use loopback database URLs without query parameters. Provision a new isolated PostgreSQL 17 cluster, generate five independent high-entropy passwords in a local secret store, and provide `BOOTSTRAP_ADMIN_DATABASE_URL`, `MERCHANT_MIGRATOR_PASSWORD`, `MERCHANT_RUNTIME_PASSWORD`, `MERCHANT_EXTRACTOR_PASSWORD`, `MOCK_MIGRATOR_PASSWORD`, and `MOCK_RUNTIME_PASSWORD` in the process environment. Run `node infra/postgres/oltp/bootstrap.mjs` once. Bootstrap refuses existing role names; it is not a role rotation tool. Keep the admin credential out of app processes. No password defaults are provided.

Run `node scripts/migrate.mjs` with `MERCHANT_MIGRATOR_DATABASE_URL` and `MOCK_MIGRATOR_DATABASE_URL` for the same database. The merchant session holds a database advisory lock across both independent Drizzle transactions and ledgers; a mock failure leaves committed merchant migrations in place, and rerunning resumes. Migrations never run at API startup. Back up both schemas before upgrades; use additive expand/contract, restore a consistent backup for irreversible failures. The merchant config and the API-private mock config use schema filters and separate migration ledgers. Schema definitions and reviewed SQL must evolve together, with generated Drizzle snapshot metadata reviewed when subsequent changes are generated.

Run `node scripts/seed.mjs` with `MERCHANT_DATABASE_URL` as merchant_runtime. The one deterministic scaffold row is not business or analytics data; no source projection is exposed to the extractor. Shared identity bootstrap and journal integration belong to the lead.

Reproduce real PostgreSQL tests from the repository root with Docker running:

```sh
pnpm install --frozen-lockfile
pnpm build
node tests/integration/merchant-db/run.mjs
```

The test generates credentials, starts its own PostgreSQL 17.12 and Redis 8.12.0 containers with a dynamic loopback ports and removes them. It tests fresh/repeat, seed twice, denied privileges and a missing mock schema grant, then retries. The upgrade fixture manually applies the checked-in merchant 0000 SQL and inserts its genuine Drizzle hash/timestamp before running 0001; it verifies preserved data. This is an incremental scaffold migration check, not a historical product-release upgrade or rollback test.

## M1 identity persistence (#28)

`src/schema.ts` exports Drizzle tables in `merchant`; migration `0002_m1_identity` follows the unchanged G3 `0000` and `0001`. The migration seeds the five explicit role codes and the single guard row, but creates no account or credentials. Use the existing serialized two-stream runner, not schema push. Backup both schemas before upgrading; restore the backup on an irreversible failure. The checked-in Drizzle snapshot represents the table/index/constraint model; seed and privilege statements in the SQL must also be retained in future migrations.

Downstream contracts:

- `accounts`: UUID, canonical `email_normalized` (trim/lowercase before insert), Argon2id `password_hash`, `display_name`, `status` (`ACTIVE`, `LOCKED`, `DISABLED`), `authz_version`, `version`, and timestamps. Database enforces lowercase/space trimming and uniqueness; API owns full S10 normalization and validation. Increment version/update timestamp on changes and authz version on status or grant changes; authorize every request against current account, session and explicit grants.
- `roles` and `account_roles`: `CUSTOMER`, `OPERATOR`, `ADMIN`, `ANALYST`, `DATA_OPERATOR`; composite account/role key supports multiple independent grants, not an implicit hierarchy. Runtime may read roles and insert/delete grants, but cannot alter the role catalog.
- For **every** command that can reduce active Admins (status changes, Admin grant removal, or equivalent future command), first begin a transaction and `SELECT id FROM merchant.admin_guard WHERE id = true FOR UPDATE`; then lock affected accounts in deterministic order, count active accounts with the ADMIN grant, reject any transition removing the last one, and write mutation plus redacted audit atomically. Bootstrap/admin-grant and competing status/grant commands must use the same guard. The singleton is a locking primitive, not an automatic last-Admin constraint; an uncooperative writer can violate the invariant.
- `sessions`: one session/family per login, absolute `expires_at` no later than seven days after `created_at`, and `revoked_at`. `refresh_tokens` keeps SHA-256 lowercase hex digests, including consumed tokens, and enforces at most one unconsumed digest per session. In a transaction lock the session, verify account/session/expiry and digest, consume the old digest, insert the new one, and revoke the family on reuse. Do not delete consumed digests while the family can be replayed. `reset_tokens` stores only SHA-256 lowercase hex digest, account, 30-minute maximum expiry and consumption time; atomically consume once and revoke all account sessions on reset. Enforce timing, single-use and revocation in the command, not by a read followed by an unlocked write.
- `addresses`: account owner, recipient, normalized phone, locality, detail, `active`, `is_default`, version and timestamps. Partial unique index allows at most one active default per account; deactivate/delete-default without automatically choosing another. Soft-delete with `active=false`; never expose foreign addresses. Validate S10 and service area in the API.
- `audit_events`: insert-only for runtime (SELECT/INSERT, no UPDATE/DELETE), actor UUID or service ID, action/entity/UTC time, outcome, correlation, optional reason and before/after text. These text columns are **not automatically redacted**: callers must use an explicit safe-field allowlist and exclude passwords, token/digest, email, phone, address, raw payload and other PII/secrets, including from reasons. Insert in the same transaction as critical changes; record rejected commands independently without pretending an effect committed.

The merchant runtime has no access to `mock_payment`; mock runtime and extractor have no access to these merchant tables. The extractor gets no projections here. Merchant runtime permissions are a database boundary, not end-user authorization; API ownership, role checks, input validation, journal/outbox and safe audit construction remain downstream responsibilities. Runtime cannot hard-delete accounts, addresses, sessions or audit, but the migrator/owner is privileged.

### Isolated PostgreSQL acceptance

From the repository root, with Docker available and dependencies installed:

```sh
node packages/merchant-db/acceptance.mjs
```

The script creates a uniquely named pinned PostgreSQL 17 container on a dynamic loopback port with ephemeral random passwords and synthetic rows. It uses the real bootstrap and migration runner, tests a fresh install and a G3 0000/0001 hash-ledger fixture upgrade, reruns the runner, checks uniqueness, token rotation storage, SQL role isolation, audit immutability and guard lock contention, and removes only its own container. It does not test application authorization, reset/refresh command semantics, last-Admin business guard, redaction, journals or integration with dependent issues.
