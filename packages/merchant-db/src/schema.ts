import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

export const merchant = pgSchema('merchant');
export const scaffoldItems = merchant.table(
  'scaffold_items',
  {
    id: text('id').primaryKey(),
    label: text('label').notNull(),
  },
  (table) => [index('scaffold_items_label_idx').on(table.label)],
);

const instant = (name: string) => timestamp(name, { withTimezone: true });
const version = () =>
  bigint('version', { mode: 'bigint' })
    .notNull()
    .default(sql`1`);

export const accounts = merchant.table(
  'accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    emailNormalized: varchar('email_normalized', { length: 254 }).notNull(),
    passwordHash: text('password_hash').notNull(),
    displayName: varchar('display_name', { length: 120 }).notNull(),
    status: text('status').notNull().default('ACTIVE'),
    authzVersion: bigint('authz_version', { mode: 'bigint' })
      .notNull()
      .default(sql`1`),
    version: version(),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('accounts_email_normalized_uidx').on(t.emailNormalized),
    check(
      'accounts_email_normalized_check',
      sql`${t.emailNormalized} = lower(btrim(${t.emailNormalized})) AND length(${t.emailNormalized}) > 0`,
    ),
    check(
      'accounts_status_check',
      sql`${t.status} IN ('ACTIVE', 'LOCKED', 'DISABLED')`,
    ),
    check(
      'accounts_versions_check',
      sql`${t.authzVersion} > 0 AND ${t.version} > 0`,
    ),
  ],
);

export const roles = merchant.table(
  'roles',
  {
    code: text('code').primaryKey(),
  },
  (t) => [
    check(
      'roles_code_check',
      sql`${t.code} IN ('CUSTOMER', 'OPERATOR', 'ADMIN', 'ANALYST', 'DATA_OPERATOR')`,
    ),
  ],
);

export const accountRoles = merchant.table(
  'account_roles',
  {
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    roleCode: text('role_code')
      .notNull()
      .references(() => roles.code),
    grantedAt: instant('granted_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.roleCode] }),
    index('account_roles_role_idx').on(t.roleCode, t.accountId),
  ],
);

export const adminGuard = merchant.table(
  'admin_guard',
  {
    id: boolean('id').primaryKey().default(true),
  },
  (t) => [check('admin_guard_singleton_check', sql`${t.id}`)],
);

export const sessions = merchant.table(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    familyId: uuid('family_id').notNull().defaultRandom(),
    createdAt: instant('created_at').notNull().defaultNow(),
    expiresAt: instant('expires_at').notNull(),
    revokedAt: instant('revoked_at'),
    version: version(),
  },
  (t) => [
    uniqueIndex('sessions_family_uidx').on(t.familyId),
    index('sessions_account_revoked_idx').on(t.accountId, t.revokedAt),
    check(
      'sessions_expiry_check',
      sql`${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + interval '7 days'`,
    ),
    check('sessions_version_check', sql`${t.version} > 0`),
  ],
);

// Keep spent digests until their family expires so a replay can revoke it.
export const refreshTokens = merchant.table(
  'refresh_tokens',
  {
    digest: text('digest').primaryKey(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => sessions.id),
    issuedAt: instant('issued_at').notNull().defaultNow(),
    consumedAt: instant('consumed_at'),
  },
  (t) => [
    uniqueIndex('refresh_tokens_current_session_uidx')
      .on(t.sessionId)
      .where(sql`${t.consumedAt} IS NULL`),
    check('refresh_tokens_digest_check', sql`${t.digest} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const resetTokens = merchant.table(
  'reset_tokens',
  {
    digest: text('digest').primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    createdAt: instant('created_at').notNull().defaultNow(),
    expiresAt: instant('expires_at').notNull(),
    consumedAt: instant('consumed_at'),
  },
  (t) => [
    index('reset_tokens_account_idx').on(t.accountId),
    index('reset_tokens_expiry_idx').on(t.expiresAt),
    check('reset_tokens_digest_check', sql`${t.digest} ~ '^[0-9a-f]{64}$'`),
    check(
      'reset_tokens_expiry_check',
      sql`${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + interval '30 minutes'`,
    ),
  ],
);

export const addresses = merchant.table(
  'addresses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    recipient: varchar('recipient', { length: 120 }).notNull(),
    phone: varchar('phone', { length: 16 }).notNull(),
    locality: varchar('locality', { length: 120 }).notNull(),
    detail: varchar('detail', { length: 500 }).notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    active: boolean('active').notNull().default(true),
    version: version(),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('addresses_account_idx').on(t.accountId),
    uniqueIndex('addresses_active_default_uidx')
      .on(t.accountId)
      .where(sql`${t.isDefault} AND ${t.active}`),
    check('addresses_version_check', sql`${t.version} > 0`),
  ],
);

// Safe fields only; callers must redact and allowlist values before insert.
export const auditEvents = merchant.table(
  'audit_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actorId: uuid('actor_id'),
    serviceId: text('service_id'),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    occurredAt: instant('occurred_at').notNull().defaultNow(),
    beforeState: text('before_state'),
    afterState: text('after_state'),
    reason: varchar('reason', { length: 500 }),
    outcome: text('outcome').notNull(),
    correlationId: uuid('correlation_id').notNull(),
  },
  (t) => [
    index('audit_events_entity_idx').on(t.entityType, t.entityId, t.occurredAt),
    check(
      'audit_events_actor_check',
      sql`(${t.actorId} IS NOT NULL) <> (${t.serviceId} IS NOT NULL)`,
    ),
  ],
);

export const operationKeys = merchant.table(
  'operation_keys',
  {
    actorId: uuid('actor_id').notNull(),
    action: text('action').notNull(),
    key: uuid('key').notNull(),
    fingerprint: text('fingerprint').notNull(),
    outcome: text('outcome').notNull(),
    resultRef: uuid('result_ref').notNull(),
    resultBody: jsonb('result_body'),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.actorId, t.action, t.key] }),
    check('operation_keys_action_check', sql`length(btrim(${t.action})) > 0`),
    check(
      'operation_keys_fingerprint_check',
      sql`${t.fingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    check('operation_keys_result_check', sql`length(btrim(${t.outcome})) > 0`),
  ],
);

export const changeRevision = merchant.table(
  'change_revision',
  {
    id: boolean('id').primaryKey().default(true),
    revision: bigint('revision', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    lastTransaction: text('last_transaction'),
  },
  (t) => [
    check('change_revision_singleton_check', sql`${t.id}`),
    check('change_revision_nonnegative_check', sql`${t.revision} >= 0`),
  ],
);

export const changeJournal = merchant.table(
  'change_journal',
  {
    revision: bigint('revision', { mode: 'bigint' }).notNull(),
    entity: text('entity').notNull(),
    entityKey: text('entity_key').notNull(),
    version: bigint('version', { mode: 'bigint' }).notNull(),
    op: text('op').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.revision, t.entity, t.entityKey] }),
    check('change_journal_revision_check', sql`${t.revision} > 0`),
    check('change_journal_version_check', sql`${t.version} > 0`),
    check(
      'change_journal_entity_check',
      sql`${t.entity} IN ('customer', 'category', 'product', 'sku', 'inventory_balance', 'stock_movement') AND ${t.op} = 'upsert' AND ${t.entityKey} = (${t.entityKey}::uuid)::text`,
    ),
  ],
);

export const categories = merchant.table(
  'categories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: varchar('name', { length: 120 }).notNull(),
    status: text('status').notNull().default('ACTIVE'),
    version: version(),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('categories_name_check', sql`length(btrim(${t.name})) > 0`),
    check(
      'categories_status_check',
      sql`${t.status} IN ('ACTIVE', 'INACTIVE')`,
    ),
    check('categories_version_check', sql`${t.version} > 0`),
  ],
);

export const products = merchant.table(
  'products',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => categories.id),
    name: varchar('name', { length: 200 }).notNull(),
    description: varchar('description', { length: 5000 }).notNull().default(''),
    status: text('status').notNull().default('DRAFT'),
    version: version(),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('products_name_check', sql`length(btrim(${t.name})) > 0`),
    check(
      'products_status_check',
      sql`${t.status} IN ('DRAFT', 'ACTIVE', 'INACTIVE', 'ARCHIVED')`,
    ),
    check('products_version_check', sql`${t.version} > 0`),
    index('products_catalog_idx').on(t.status, t.categoryId, t.createdAt, t.id),
  ],
);

export const skus = merchant.table(
  'skus',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id),
    code: varchar('code', { length: 64 }).notNull(),
    attributes: jsonb('attributes').$type<Record<string, string>>().notNull(),
    priceVnd: bigint('price_vnd', { mode: 'bigint' }).notNull(),
    status: text('status').notNull().default('ACTIVE'),
    lowStockThreshold: integer('low_stock_threshold'),
    version: version(),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('skus_code_uidx').on(t.code),
    uniqueIndex('skus_product_attributes_uidx').on(t.productId, t.attributes),
    check('skus_code_check', sql`${t.code} ~ '^[A-Z0-9_-]{1,64}$'`),
    check(
      'skus_attributes_check',
      sql`merchant.canonical_sku_attributes(${t.attributes})`,
    ),
    check('skus_price_check', sql`${t.priceVnd} BETWEEN 0 AND 1000000000`),
    check(
      'skus_status_check',
      sql`${t.status} IN ('ACTIVE', 'INACTIVE', 'ARCHIVED')`,
    ),
    check(
      'skus_threshold_check',
      sql`${t.lowStockThreshold} IS NULL OR ${t.lowStockThreshold} >= 0`,
    ),
    check('skus_version_check', sql`${t.version} > 0`),
  ],
);

export const productImages = merchant.table(
  'product_images',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id),
    objectKey: text('object_key').notNull(),
    position: integer('position').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('product_images_product_position_uidx').on(
      t.productId,
      t.position,
    ),
    uniqueIndex('product_images_object_key_uidx').on(t.objectKey),
    check('product_images_key_check', sql`length(btrim(${t.objectKey})) > 0`),
    check('product_images_position_check', sql`${t.position} BETWEEN 0 AND 7`),
    check(
      'product_images_content_type_check',
      sql`${t.contentType} IN ('image/jpeg', 'image/png', 'image/webp')`,
    ),
    check(
      'product_images_size_check',
      sql`${t.sizeBytes} BETWEEN 1 AND 5242880`,
    ),
  ],
);

export const inventoryBalances = merchant.table(
  'inventory_balances',
  {
    skuId: uuid('sku_id')
      .primaryKey()
      .references(() => skus.id),
    physical: integer('physical').notNull().default(0),
    reserved: integer('reserved').notNull().default(0),
    version: version(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check(
      'inventory_balances_quantities_check',
      sql`${t.physical} >= ${t.reserved} AND ${t.reserved} >= 0`,
    ),
    check('inventory_balances_version_check', sql`${t.version} > 0`),
  ],
);

export const stockMovements = merchant.table(
  'stock_movements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    skuId: uuid('sku_id')
      .notNull()
      .references(() => skus.id),
    effectType: text('effect_type').notNull(),
    effectRef: uuid('effect_ref').notNull(),
    deltaPhysical: integer('delta_physical').notNull(),
    deltaReserved: integer('delta_reserved').notNull(),
    physicalAfter: integer('physical_after').notNull(),
    reservedAfter: integer('reserved_after').notNull(),
    balanceVersion: bigint('balance_version', { mode: 'bigint' }).notNull(),
    actorId: uuid('actor_id').notNull(),
    reason: varchar('reason', { length: 500 }).notNull(),
    correlationId: uuid('correlation_id').notNull(),
    occurredAt: instant('occurred_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('stock_movements_effect_uidx').on(
      t.effectType,
      t.effectRef,
      t.skuId,
    ),
    index('stock_movements_sku_time_idx').on(t.skuId, t.occurredAt, t.id),
    check(
      'stock_movements_effect_type_check',
      sql`${t.effectType} ~ '^[A-Z][A-Z0-9_]{0,63}$'`,
    ),
    check('stock_movements_reason_check', sql`length(btrim(${t.reason})) > 0`),
    check(
      'stock_movements_after_check',
      sql`${t.physicalAfter} >= ${t.reservedAfter} AND ${t.reservedAfter} >= 0 AND ${t.balanceVersion} > 0`,
    ),
  ],
);
