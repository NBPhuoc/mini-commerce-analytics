# G3-04B OLTP scaffold

Install with `pnpm install --frozen-lockfile`. The package pins Drizzle ORM, Kit and pg.

Set `APP_ENV=development` or `test` and use loopback database URLs without query parameters. Provision a new isolated PostgreSQL 17 cluster, generate five independent high-entropy passwords in a local secret store, and provide `BOOTSTRAP_ADMIN_DATABASE_URL`, `MERCHANT_MIGRATOR_PASSWORD`, `MERCHANT_RUNTIME_PASSWORD`, `MERCHANT_EXTRACTOR_PASSWORD`, `MOCK_MIGRATOR_PASSWORD`, and `MOCK_RUNTIME_PASSWORD` in the process environment. Run `node infra/postgres/oltp/bootstrap.mjs` once. Bootstrap refuses existing role names; it is not a role rotation tool. Keep the admin credential out of app processes. No password defaults are provided.

Run `node scripts/migrate.mjs` with `MERCHANT_MIGRATOR_DATABASE_URL` and `MOCK_MIGRATOR_DATABASE_URL` for the same database. The merchant session holds a database advisory lock across both independent Drizzle transactions and ledgers; a mock failure leaves committed merchant migrations in place, and rerunning resumes. Migrations never run at API startup. Back up both schemas before upgrades; use additive expand/contract, restore a consistent backup for irreversible failures. The merchant config and the API-private mock config use schema filters and separate migration ledgers. Schema definitions and reviewed SQL must evolve together, with generated Drizzle snapshot metadata reviewed when subsequent changes are generated.

Run `node scripts/seed.mjs` with `MERCHANT_DATABASE_URL` as merchant_runtime. The one deterministic scaffold row is not business or analytics data. Shared identity bootstrap and application journal integration belong to the lead.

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

The merchant runtime has no access to `mock_payment`; mock runtime and extractor have no access to identity base tables. Merchant runtime permissions are a database boundary, not end-user authorization; API ownership, role checks, input validation, journal/outbox and safe audit construction remain downstream responsibilities. Runtime cannot hard-delete accounts, addresses, sessions or audit, but the migrator/owner is privileged.

### Isolated PostgreSQL acceptance

From the repository root, with Docker available and dependencies installed:

```sh
node packages/merchant-db/acceptance.mjs
```

The script creates a uniquely named pinned PostgreSQL 17 container on a dynamic loopback port with ephemeral random passwords and synthetic rows. It uses the real bootstrap and migration runner, tests a fresh install and a 0002 hash-ledger fixture upgrade, reruns the runner, checks uniqueness, token rotation storage, SQL role isolation, audit immutability, guard contention, journal rollback and serialization, projection and operation-key permissions, and removes only its own container. It does not test application authorization, reset/refresh command semantics, last-Admin business guard, redaction or integration with dependent issues.

## M1 operation identity and source journal (#28 follow-up)

Migration `0003_m1_journal` follows `0002`; the Drizzle snapshot covers the three table definitions. The reviewed SQL additionally owns the function, grants, views and an atomic initial journal entry per existing CUSTOMER account, all at one revision. Back up both schemas before upgrade and restore a consistent backup on failure. Do not edit historical migrations. No runtime application writer is installed by this package.

### Operation identities

`merchant.operation_keys` has an immutable `(actor_id uuid, action text, key uuid)` primary key, lowercase 64-hex SHA-256 `fingerprint`, nonempty `outcome` and UUID `result_ref`, and `created_at`. Runtime can SELECT/INSERT only; neither runtime nor extractor can update/delete it. Keep rows for the dataset lifetime. `result_ref` is a stable opaque reference to a durable command-specific result, never a token or other secret. Action and outcome must be safe machine codes, never contacts, raw requests or other PII. The command owner must preserve enough immutable safe response data behind that reference to replay the original response for at least 24 hours and resolve the original outcome thereafter; this table alone cannot ensure that. The command owner canonicalizes the semantic payload, compares fingerprints, maps mismatch to `IDEMPOTENCY_CONFLICT`, and authorizes lookup by actor. The database does not perform these checks.

For a command, begin a transaction, serialize the exact actor/action/key before business locks (for example use a namespaced `pg_advisory_xact_lock` on a stable hash; collisions may serialize unrelated keys), then `SELECT fingerprint, outcome, result_ref FROM merchant.operation_keys WHERE actor_id = $1 AND action = $2 AND key = $3`. Replay the existing result only if the fingerprint matches; otherwise reject. For an unclaimed key, perform the command and insert its immutable outcome/reference in the same transaction, including persisted terminal business rejection. Roll back on infrastructure failure. The unique primary key is a final race guard, not a replacement for serialization and fingerprint comparison; never treat age as permission to reuse a key. No provider/network work belongs inside this transaction.

Migration `0005` adds optional `result_body` for commands whose exact response cannot be reconstructed from an immutable result reference. Store only the bounded, client-safe response fields needed for replay, with decimal wire strings for money and versions. Leave credentials, tokens, raw operation payloads, private object keys and personal data out of this field. Existing commands that replay by reference still work with a null body.

### Change capture and extraction

For a single changed customer, after all business mutations, audit and operation result writes, as the final short database operation before commit:

```sql
SELECT merchant.record_change('customer', $1::text, $2::bigint, 'upsert');
```

`$1` is the canonical lowercase customer UUID and `$2` its positive current account version. Registration, status and CUSTOMER-role changes must increment the account version and journal the projection in the same transaction. The security-definer function validates the narrow customer/upsert shape, increments a singleton row under a lock held through commit, inserts the entry, and returns the revision. Missing allocator, invalid input, overflow or journal insert failure aborts the statement; callers must abort the whole transaction. No network calls or further business work after taking this lock. Concurrent committed revisions follow commit order; aborted allocations disappear. The function cannot check that callers journaled every relevant mutation or supplied the true version.

From migration 0004, multi-entity commands call `merchant.record_changes(jsonb)` once as the final operation. The allocator rejects a second journal call within the same transaction, including calls through the compatible single-item helper. See the M2 protocol below.

`merchant_extractor` may SELECT only `merchant.customer_projection` (`id`, `registered_at`, `status`, `version`) and `merchant.change_journal_projection` (`revision`, `entity`, `entity_key`, `version`, `op`); it cannot read the underlying tables, tokens, contacts or profile. The customer view includes accounts with a current CUSTOMER grant. A CUSTOMER grant removal makes the projection row disappear: downstream extraction must interpret a journaled key absent from this view as removal from the customer projection. Customer writers must journal role additions and removals, even when the resulting row is absent. For initial and incremental extraction use one read-only REPEATABLE READ snapshot, capture the maximum visible journal revision (0 if empty), then read `(previous_revision, cutoff]` and join keys to current projections in that same snapshot. A full snapshot is required on initial load. Journal entries identify changes, not historical row images. Analytics and HMAC pseudonymization remain downstream.

## M2 catalog and inventory persistence (#13)

Migration `0004_m2_catalog_inventory` is additive. No application writers or activation guards are installed by this package. Back up both schemas before upgrading; restore a consistent backup on failure.

- `categories`: `id`, `name`, `status` (`ACTIVE`/`INACTIVE`), `version`, `created_at`, `updated_at`.
- `products`: `id`, `category_id`, `name`, `description`, `status` (`DRAFT`/`ACTIVE`/`INACTIVE`/`ARCHIVED`), `version`, `created_at`, `updated_at`.
- `skus`: `id`, `product_id`, canonical uppercase `code`, canonical JSONB `attributes`, `price_vnd` (bigint 0–1000000000), `status` (`ACTIVE`/`INACTIVE`/`ARCHIVED`), nullable `low_stock_threshold`, `version`, `created_at`, `updated_at`. Attributes are at most ten string pairs, trimmed, NFC, lowercase, 1–64 code points; JSONB uniqueness is per product. Validate duplicate keys before JSON parsing, since JSONB discards them.
- `product_images`: `id`, `product_id`, private `object_key`, zero-based `position` 0–7, `content_type`, `size_bytes`, `created_at`. Upload and validate actual bytes before committing metadata; replacement failure must preserve the old image. Object keys are secrets and must not enter projections or logs.
- `inventory_balances`: `sku_id` primary key, `physical`, `reserved`, `version`, `updated_at`. Create the zero balance with each SKU. Available is exactly `physical - reserved`; PostgreSQL integer bounds and checks enforce P >= R >= 0.
- `stock_movements`: `id`, `sku_id`, `effect_type`, UUID `effect_ref`, `delta_physical`, `delta_reserved`, `physical_after`, `reserved_after`, `balance_version`, `actor_id`, `reason`, `correlation_id`, `occurred_at`. The effect tuple `(effect_type,effect_ref,sku_id)` is unique; runtime may only select and insert. The result snapshot lets an operation replay its original balance without reading a newer balance. Reasons must not contain PII or secrets.

All catalog and inventory writers must lock in A02 order: operation identity, categories sorted by UUID, products sorted by UUID, SKUs sorted by UUID, then balances sorted by SKU UUID, followed by effect/audit/outbox and journal. Both category deactivation and product activation/move lock the relevant categories and product; SKU state changes and product activation lock the product and affected SKUs. Checkout must use the same category/product/SKU locks before order and balance locks. Enforce active-category, image and active-SKU prerequisites and terminal archive rules under those locks; SQL checks alone do not enforce cross-row lifecycle rules. Do not hard-delete catalog or balances.

For stock adjustment/reservation, serialize the operation identity, lock SKU and balance, check expected version and availability, calculate within signed 32-bit range, update balance/version and insert the unique movement with its exact resulting snapshot, audit, operation outcome and outbox atomically. A failed validation or audit rolls back all effects. Reserve all SKU rows in sorted order or none; uncooperative direct SQL can violate ledger-to-balance reconciliation. Application authorization and S10 validation remain mandatory.

`record_changes` accepts a nonempty JSON array of objects with exactly `entity`, `entity_key`, `version`, `op`: entity is `customer`, `category`, `product`, `sku`, `inventory_balance` or `stock_movement`; key is canonical lowercase UUID; version is a positive integer; op is `upsert`. For immutable movements use version 1. No duplicate entity/key in a batch. One revision is allocated under the tail lock and held until commit; rollback removes both allocation and entries. A stock command journals both balance and movement in one batch. A product image mutation journals the containing product with its incremented version. No further business or network work after the call. The function validates syntax, not whether the caller captured every mutation.

Extractor views expose only: `category_projection(id,status,version,created_at,updated_at)`, `product_projection(id,category_id,status,version,created_at,updated_at)`, `sku_projection(id,product_id,price_vnd,status,version,created_at,updated_at)`, `inventory_balance_projection(sku_id,physical,reserved,available,version,updated_at)`, and `stock_movement_projection(id,sku_id,effect_type,effect_ref,delta_physical,delta_reserved,physical_after,reserved_after,balance_version,occurred_at)`. No names, attributes, reasons, actor IDs or image keys are exported.

## M3 cart persistence step 1 (#14)

Migration `0006` adds cart storage only; no checkout, stock effects, journal projection, cart service or authorization. S01/S10, FR-05 and T06/T47 remain runtime acceptance requirements.

- `carts`: `id`, nullable `account_id`, nullable `guest_token_hash`, nullable `expires_at`, nullable `consumed_at`, positive bigint `version`, `created_at`, `updated_at`. Exactly one owner form: account or lowercase SHA-256 guest digest with a lease expiry. One cart per account and one per digest. Never store or log a raw token; issue a high-entropy opaque token and authenticate the hash. A consumed guest row and digest remain for replay, not normal guest access. Lease duration and renewal are runtime policy; reject expired/unconsumed guest access and never extend a consumed lease.
- `cart_lines`: `(cart_id, sku_id)` primary key, `slot` 1–50 unique per cart, `quantity` 1–99, `observed_price_vnd` 0–1000000000, timestamps. Slots enforce 50 lines even under concurrency. Price is the last explicitly accepted observed unit price, not authoritative checkout price.
- `cart_merges`: `id`, unique `guest_cart_id`, positive `guest_version`, `account_id`, `customer_cart_id`, `created_at`. Retain for dataset lifetime. The unique guest ID prevents reuse even under another account or version. Replay only for the same authenticated account, guest digest and original version; deny other actors without disclosing results.
- `cart_merge_conflicts`: `(merge_id, sku_id)` primary key; `guest_quantity` 1–99, `customer_quantity` 0–99, `guest_price_vnd`, nullable `customer_price_vnd` (null iff customer quantity is zero), `current_price_vnd`, booleans `line_limit`, `quantity_limit`, `unavailable`, `price_changed`, nullable `resolution` (`RESOLVED`/`DISCARDED`) and `resolved_at`. Prices are integer VND 0–1000000000. Both original quantities and all observed prices survive even if their sum exceeds 99; never clamp, silently discard, or reapply a conflict. Keep resolved rows for replay.

Runtime protocol: authorize an active Customer with current CUSTOMER grant, or an unexpired unconsumed guest digest, on every operation. Lock operation identity first where applicable, then catalog rows in the M2 order when inspecting availability, then both carts in UUID order; lock the target cart for every line mutation and checkout, compare expected version, increment version and update timestamp atomically. Merge must check guest lease/version and target ownership under lock, insert the merge and all conflict snapshots, apply only nonconflicting lines, consume the guest and increment both versions in one transaction. Guest cart ID, digest and version must be checked before any replay; never let a different Customer claim a consumed guest. Check the persisted target account matches the target cart; these cross-row ownership checks are not database constraints. No operation touches inventory balances or movements.

For every cart refresh/checkout re-read current SKU/product state, price and available stock; require explicit acknowledgment of changed prices and explicit resolution/discard of every unresolved conflict on the owned cart. Resolve under the same cart lock/version check, validate current catalog/limits, update the line and conflict status atomically, and preserve the original snapshot. Cart and merge tables are not extractor projections. M2 lock order and checkout interaction must be implemented and integration-tested by the owning services.

Remaining checks: fresh and 0005-upgrade PostgreSQL migrations, grants and all ownership/bounds constraints; concurrent merge/replay, lease expiry, cross-account denial, stale versions, 50-line/99-quantity boundaries, preserved conflicting quantities/prices, refresh acknowledgment, checkout blocking and zero stock effects. Schema constraints alone do not implement these behaviors.
