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

export const pilotDiagnostics = merchant.table(
  'pilot_diagnostics',
  {
    id: bigint('id', { mode: 'bigint' })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    occurredAt: instant('occurred_at')
      .notNull()
      .default(sql`clock_timestamp()`),
    source: text('source').notNull(),
    event: text('event').notNull(),
    fields: jsonb('fields').notNull(),
  },
  (t) => [
    index('pilot_diagnostics_retention_idx').on(t.occurredAt, t.id),
    check(
      'pilot_diagnostics_event_check',
      sql`
      (${t.source} = 'application' AND ${t.event} IN ('payment.outcome_unknown', 'payment.capture_late', 'payment.webhook_signature_rejected')) OR
      (${t.source} = 'worker' AND ${t.event} IN ('worker.job.started', 'worker.job.completed', 'worker.job.failed')) OR
      (${t.source} = 'provider' AND ${t.event} IN ('provider.webhook.delivery_succeeded', 'provider.webhook.delivery_failed'))
    `,
    ),
    check(
      'pilot_diagnostics_fields_check',
      sql`
      jsonb_typeof(${t.fields}) = 'object'
      AND CASE ${t.source}
        WHEN 'application' THEN ${t.fields} - ARRAY['orderId', 'attemptId', 'traceId'] = '{}'::jsonb
        WHEN 'worker' THEN ${t.fields} - ARRAY['job', 'eventId', 'attempt', 'durationMs', 'statusCode'] = '{}'::jsonb
        WHEN 'provider' THEN ${t.fields} - ARRAY['eventId', 'attempt', 'durationMs', 'statusCode'] = '{}'::jsonb
        ELSE false END
      AND (NOT ${t.fields} ? 'orderId' OR (jsonb_typeof(${t.fields}->'orderId') = 'string' AND ${t.fields}->>'orderId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'))
      AND (NOT ${t.fields} ? 'attemptId' OR (jsonb_typeof(${t.fields}->'attemptId') = 'string' AND ${t.fields}->>'attemptId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'))
      AND (NOT ${t.fields} ? 'eventId' OR (jsonb_typeof(${t.fields}->'eventId') = 'string' AND ${t.fields}->>'eventId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'))
      AND (NOT ${t.fields} ? 'traceId' OR (jsonb_typeof(${t.fields}->'traceId') = 'string' AND ${t.fields}->>'traceId' ~ '^[0-9a-f]{32}$'))
      AND (NOT ${t.fields} ? 'job' OR (jsonb_typeof(${t.fields}->'job') = 'string' AND ${t.fields}->>'job' IN ('expiry', 'reconciliation', 'notification', 'webhook_delivery')))
      AND (NOT ${t.fields} ? 'attempt' OR (jsonb_typeof(${t.fields}->'attempt') = 'number' AND ${t.fields}->>'attempt' ~ '^(0|[1-9][0-9]{0,9})$'))
      AND (NOT ${t.fields} ? 'durationMs' OR (jsonb_typeof(${t.fields}->'durationMs') = 'number' AND ${t.fields}->>'durationMs' ~ '^(0|[1-9][0-9]{0,15})$'))
      AND (NOT ${t.fields} ? 'statusCode' OR (jsonb_typeof(${t.fields}->'statusCode') = 'number' AND ${t.fields}->>'statusCode' ~ '^[1-5][0-9]{2}$'))
    `,
    ),
  ],
);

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
export const resetDeliveries = merchant.table(
  'reset_deliveries',
  {
    id: uuid('id').primaryKey(),
    resetDigest: text('reset_digest')
      .notNull()
      .references(() => resetTokens.digest),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    ciphertext: text('ciphertext'),
    nonce: text('nonce'),
    authTag: text('auth_tag'),
    keyId: text('key_id'),
    expiresAt: instant('expires_at').notNull(),
    status: text('status').notNull().default('PENDING'),
    availableAt: instant('available_at').notNull().defaultNow(),
    leaseId: uuid('lease_id'),
    leaseUntil: instant('lease_until'),
    attemptCount: integer('attempt_count').notNull().default(0),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('reset_deliveries_digest_uidx').on(t.resetDigest),
    index('reset_deliveries_due_idx').on(t.availableAt, t.id).where(
      sql`${t.status} IN ('PENDING', 'FAILED')`,
    ),
    check(
      'reset_deliveries_status_check',
      sql`${t.status} IN ('PENDING', 'SENT', 'FAILED', 'UNKNOWN')`,
    ),
    check(
      'reset_deliveries_secret_check',
      sql`(${t.ciphertext} IS NULL AND ${t.nonce} IS NULL AND ${t.authTag} IS NULL AND ${t.keyId} IS NULL) OR (${t.ciphertext} IS NOT NULL AND ${t.ciphertext} <> '' AND ${t.nonce} IS NOT NULL AND ${t.nonce} ~ '^[0-9a-f]{24}$' AND ${t.authTag} IS NOT NULL AND ${t.authTag} ~ '^[0-9a-f]{32}$' AND ${t.keyId} IS NOT NULL AND ${t.keyId} = 'local-v1')`,
    ),
    check(
      'reset_deliveries_terminal_secret_check',
      sql`${t.status} NOT IN ('SENT', 'UNKNOWN') OR ${t.ciphertext} IS NULL`,
    ),
    check(
      'reset_deliveries_lease_check',
      sql`(${t.leaseId} IS NULL AND ${t.leaseUntil} IS NULL) OR (${t.status} = 'PENDING' AND ${t.leaseId} IS NOT NULL AND ${t.leaseUntil} IS NOT NULL)`,
    ),
    check('reset_deliveries_attempt_count_check', sql`${t.attemptCount} >= 0`),
    check(
      'reset_deliveries_expiry_check',
      sql`${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + interval '30 minutes'`,
    ),
  ],
);

export const resetDeliveryAttempts = merchant.table(
  'reset_delivery_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deliveryId: uuid('delivery_id')
      .notNull()
      .references(() => resetDeliveries.id),
    attemptNumber: integer('attempt_number').notNull(),
    status: text('status').notNull().default('PENDING'),
    startedAt: instant('started_at').notNull().defaultNow(),
    finishedAt: instant('finished_at'),
  },
  (t) => [
    uniqueIndex('reset_delivery_attempts_number_uidx').on(
      t.deliveryId,
      t.attemptNumber,
    ),
    uniqueIndex('reset_delivery_attempts_unresolved_uidx')
      .on(t.deliveryId)
      .where(sql`${t.status} IN ('PENDING', 'UNKNOWN', 'SENT')`),
    check(
      'reset_delivery_attempts_status_check',
      sql`(${t.status} = 'PENDING' AND ${t.finishedAt} IS NULL) OR (${t.status} IN ('SENT', 'FAILED', 'UNKNOWN') AND ${t.finishedAt} IS NOT NULL)`,
    ),
    check(
      'reset_delivery_attempts_number_check',
      sql`${t.attemptNumber} > 0`,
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
      sql`${t.entity} IN ('customer', 'category', 'product', 'sku', 'inventory_balance', 'stock_movement', 'order', 'order_line', 'receipt', 'refund', 'shipment') AND ${t.op} = 'upsert' AND ${t.entityKey} = (${t.entityKey}::uuid)::text`,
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

// Guest carts retain their digest after consumption for scoped merge replay.
export const carts = merchant.table(
  'carts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id').references(() => accounts.id),
    guestTokenHash: text('guest_token_hash'),
    expiresAt: instant('expires_at'),
    consumedAt: instant('consumed_at'),
    version: version(),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('carts_account_uidx').on(t.accountId),
    uniqueIndex('carts_guest_token_uidx').on(t.guestTokenHash),
    check(
      'carts_owner_check',
      sql`(${t.accountId} IS NOT NULL AND ${t.guestTokenHash} IS NULL AND ${t.expiresAt} IS NULL AND ${t.consumedAt} IS NULL) OR (${t.accountId} IS NULL AND ${t.guestTokenHash} IS NOT NULL AND ${t.guestTokenHash} ~ '^[0-9a-f]{64}$' AND ${t.expiresAt} IS NOT NULL AND ${t.expiresAt} > ${t.createdAt} AND (${t.consumedAt} IS NULL OR ${t.consumedAt} >= ${t.createdAt}))`,
    ),
    check('carts_version_check', sql`${t.version} > 0`),
  ],
);

export const cartLines = merchant.table(
  'cart_lines',
  {
    cartId: uuid('cart_id')
      .notNull()
      .references(() => carts.id),
    skuId: uuid('sku_id')
      .notNull()
      .references(() => skus.id),
    slot: integer('slot').notNull(),
    quantity: integer('quantity').notNull(),
    observedPriceVnd: bigint('observed_price_vnd', {
      mode: 'bigint',
    }).notNull(),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.cartId, t.skuId] }),
    uniqueIndex('cart_lines_cart_slot_uidx').on(t.cartId, t.slot),
    check('cart_lines_slot_check', sql`${t.slot} BETWEEN 1 AND 50`),
    check('cart_lines_quantity_check', sql`${t.quantity} BETWEEN 1 AND 99`),
    check(
      'cart_lines_price_check',
      sql`${t.observedPriceVnd} BETWEEN 0 AND 1000000000`,
    ),
  ],
);

export const cartMerges = merchant.table(
  'cart_merges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    guestCartId: uuid('guest_cart_id')
      .notNull()
      .references(() => carts.id),
    guestVersion: bigint('guest_version', { mode: 'bigint' }).notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    customerCartId: uuid('customer_cart_id')
      .notNull()
      .references(() => carts.id),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('cart_merges_guest_uidx').on(t.guestCartId),
    index('cart_merges_customer_idx').on(t.accountId, t.customerCartId),
    check('cart_merges_version_check', sql`${t.guestVersion} > 0`),
    check(
      'cart_merges_distinct_carts_check',
      sql`${t.guestCartId} <> ${t.customerCartId}`,
    ),
  ],
);

export const cartMergeConflicts = merchant.table(
  'cart_merge_conflicts',
  {
    mergeId: uuid('merge_id')
      .notNull()
      .references(() => cartMerges.id),
    skuId: uuid('sku_id')
      .notNull()
      .references(() => skus.id),
    guestQuantity: integer('guest_quantity').notNull(),
    customerQuantity: integer('customer_quantity').notNull(),
    guestPriceVnd: bigint('guest_price_vnd', { mode: 'bigint' }).notNull(),
    customerPriceVnd: bigint('customer_price_vnd', { mode: 'bigint' }),
    currentPriceVnd: bigint('current_price_vnd', { mode: 'bigint' }).notNull(),
    lineLimit: boolean('line_limit').notNull().default(false),
    quantityLimit: boolean('quantity_limit').notNull().default(false),
    unavailable: boolean('unavailable').notNull().default(false),
    priceChanged: boolean('price_changed').notNull().default(false),
    resolution: text('resolution'),
    resolvedAt: instant('resolved_at'),
  },
  (t) => [
    primaryKey({ columns: [t.mergeId, t.skuId] }),
    check(
      'cart_merge_conflicts_quantities_check',
      sql`${t.guestQuantity} BETWEEN 1 AND 99 AND ${t.customerQuantity} BETWEEN 0 AND 99`,
    ),
    check(
      'cart_merge_conflicts_prices_check',
      sql`${t.guestPriceVnd} BETWEEN 0 AND 1000000000 AND ${t.currentPriceVnd} BETWEEN 0 AND 1000000000 AND ((${t.customerQuantity} = 0 AND ${t.customerPriceVnd} IS NULL) OR (${t.customerQuantity} > 0 AND ${t.customerPriceVnd} IS NOT NULL AND ${t.customerPriceVnd} BETWEEN 0 AND 1000000000))`,
    ),
    check(
      'cart_merge_conflicts_reason_check',
      sql`${t.lineLimit} OR ${t.quantityLimit} OR ${t.unavailable} OR ${t.priceChanged}`,
    ),
    check(
      'cart_merge_conflicts_resolution_check',
      sql`(${t.resolution} IS NULL AND ${t.resolvedAt} IS NULL) OR (${t.resolution} IS NOT NULL AND ${t.resolution} IN ('RESOLVED', 'DISCARDED') AND ${t.resolvedAt} IS NOT NULL)`,
    ),
  ],
);

// One current store configuration; quotes retain the accepted revision and values.
export const storeSettings = merchant.table(
  'store_settings',
  {
    id: boolean('id').primaryKey().default(true),
    locality: varchar('locality', { length: 120 }).notNull(),
    shippingFeeVnd: bigint('shipping_fee_vnd', { mode: 'bigint' }).notNull(),
    freeShippingThresholdVnd: bigint('free_shipping_threshold_vnd', {
      mode: 'bigint',
    }),
    version: version(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('store_settings_singleton_check', sql`${t.id}`),
    check(
      'store_settings_locality_check',
      sql`length(btrim(${t.locality})) > 0`,
    ),
    check(
      'store_settings_fee_check',
      sql`${t.shippingFeeVnd} BETWEEN 0 AND 1000000000`,
    ),
    check(
      'store_settings_threshold_check',
      sql`${t.freeShippingThresholdVnd} IS NULL OR ${t.freeShippingThresholdVnd} >= 0`,
    ),
    check('store_settings_version_check', sql`${t.version} > 0`),
  ],
);

export const checkoutQuotes = merchant.table(
  'checkout_quotes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    cartId: uuid('cart_id')
      .notNull()
      .references(() => carts.id),
    cartVersion: bigint('cart_version', { mode: 'bigint' }).notNull(),
    addressId: uuid('address_id')
      .notNull()
      .references(() => addresses.id),
    addressVersion: bigint('address_version', { mode: 'bigint' }).notNull(),
    settingsVersion: bigint('settings_version', { mode: 'bigint' }).notNull(),
    recipient: varchar('recipient', { length: 120 }).notNull(),
    phone: varchar('phone', { length: 16 }).notNull(),
    locality: varchar('locality', { length: 120 }).notNull(),
    addressDetail: varchar('address_detail', { length: 500 }).notNull(),
    orderNote: varchar('order_note', { length: 500 }),
    lines: jsonb('lines').notNull(),
    subtotalVnd: bigint('subtotal_vnd', { mode: 'bigint' }).notNull(),
    shippingFeeVnd: bigint('shipping_fee_vnd', { mode: 'bigint' }).notNull(),
    totalVnd: bigint('total_vnd', { mode: 'bigint' }).notNull(),
    paymentMethod: text('payment_method').notNull().default('ONLINE_MOCK'),
    fingerprint: text('fingerprint').notNull(),
    issuedAt: instant('issued_at').notNull().defaultNow(),
    expiresAt: instant('expires_at').notNull(),
  },
  (t) => [
    index('checkout_quotes_account_idx').on(t.accountId, t.issuedAt),
    check(
      'checkout_quotes_versions_check',
      sql`${t.cartVersion} > 0 AND ${t.addressVersion} > 0 AND ${t.settingsVersion} > 0`,
    ),
    check(
      'checkout_quotes_lines_check',
      sql`jsonb_typeof(${t.lines}) = 'array' AND jsonb_array_length(${t.lines}) BETWEEN 1 AND 50`,
    ),
    check(
      'checkout_quotes_money_check',
      sql`${t.subtotalVnd} >= 0 AND ${t.shippingFeeVnd} BETWEEN 0 AND 1000000000 AND ${t.totalVnd} = ${t.subtotalVnd} + ${t.shippingFeeVnd} AND ${t.totalVnd} > 0`,
    ),
    check(
      'checkout_quotes_method_check',
      sql`${t.paymentMethod} = 'ONLINE_MOCK'`,
    ),
    check(
      'checkout_quotes_fingerprint_check',
      sql`${t.fingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'checkout_quotes_expiry_check',
      sql`${t.expiresAt} = ${t.issuedAt} + interval '10 minutes'`,
    ),
  ],
);

export const orders = merchant.table(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    code: text('code').notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    quoteId: uuid('quote_id')
      .notNull()
      .references(() => checkoutQuotes.id),
    recipient: varchar('recipient', { length: 120 }).notNull(),
    phone: varchar('phone', { length: 16 }).notNull(),
    locality: varchar('locality', { length: 120 }).notNull(),
    addressDetail: varchar('address_detail', { length: 500 }).notNull(),
    orderNote: varchar('order_note', { length: 500 }),
    subtotalVnd: bigint('subtotal_vnd', { mode: 'bigint' }).notNull(),
    shippingFeeVnd: bigint('shipping_fee_vnd', { mode: 'bigint' }).notNull(),
    totalVnd: bigint('total_vnd', { mode: 'bigint' }).notNull(),
    paymentMethod: text('payment_method').notNull().default('ONLINE_MOCK'),
    status: text('status').notNull().default('AWAITING_PAYMENT'),
    version: version(),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
    paymentDeadline: instant('payment_deadline').notNull(),
    confirmedAt: instant('confirmed_at'),
    completedAt: instant('completed_at'),
    cancelledAt: instant('cancelled_at'),
    expiredAt: instant('expired_at'),
  },
  (t) => [
    uniqueIndex('orders_code_uidx').on(t.code),
    uniqueIndex('orders_quote_uidx').on(t.quoteId),
    index('orders_created_idx').on(t.createdAt, t.id),
    index('orders_account_created_idx').on(t.accountId, t.createdAt, t.id),
    index('orders_status_created_idx').on(t.status, t.createdAt, t.id),
    index('orders_deadline_idx')
      .on(t.paymentDeadline)
      .where(sql`${t.status} = 'AWAITING_PAYMENT'`),
    check('orders_code_check', sql`length(btrim(${t.code})) > 0`),
    check(
      'orders_money_check',
      sql`${t.subtotalVnd} >= 0 AND ${t.shippingFeeVnd} BETWEEN 0 AND 1000000000 AND ${t.totalVnd} = ${t.subtotalVnd} + ${t.shippingFeeVnd} AND ${t.totalVnd} > 0`,
    ),
    check('orders_method_check', sql`${t.paymentMethod} = 'ONLINE_MOCK'`),
    check(
      'orders_status_check',
      sql`${t.status} IN ('AWAITING_PAYMENT', 'AWAITING_CONFIRMATION', 'CONFIRMED', 'PROCESSING', 'IN_FULFILLMENT', 'DELIVERY_EXCEPTION', 'COMPLETED', 'CANCELLED', 'EXPIRED')`,
    ),
    check('orders_version_check', sql`${t.version} > 0`),
    check(
      'orders_deadline_check',
      sql`${t.paymentDeadline} = ${t.createdAt} + interval '15 minutes'`,
    ),
  ],
);

export const orderLines = merchant.table(
  'order_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    skuId: uuid('sku_id')
      .notNull()
      .references(() => skus.id),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => categories.id),
    productName: varchar('product_name', { length: 200 }).notNull(),
    categoryName: varchar('category_name', { length: 120 }).notNull(),
    skuCode: varchar('sku_code', { length: 64 }).notNull(),
    attributes: jsonb('attributes').notNull(),
    quantity: integer('quantity').notNull(),
    unitPriceVnd: bigint('unit_price_vnd', { mode: 'bigint' }).notNull(),
    lineTotalVnd: bigint('line_total_vnd', { mode: 'bigint' }).notNull(),
  },
  (t) => [
    uniqueIndex('order_lines_order_sku_uidx').on(t.orderId, t.skuId),
    check('order_lines_quantity_check', sql`${t.quantity} BETWEEN 1 AND 99`),
    check(
      'order_lines_money_check',
      sql`${t.unitPriceVnd} BETWEEN 0 AND 1000000000 AND ${t.lineTotalVnd} = ${t.unitPriceVnd} * ${t.quantity}`,
    ),
    check(
      'order_lines_attributes_check',
      sql`merchant.canonical_sku_attributes(${t.attributes})`,
    ),
  ],
);

export const paymentObligations = merchant.table(
  'payment_obligations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    amountVnd: bigint('amount_vnd', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull().default('VND'),
    status: text('status').notNull().default('UNPAID'),
    settlingReceiptId: uuid('settling_receipt_id'),
    version: version(),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('payment_obligations_order_uidx').on(t.orderId),
    uniqueIndex('payment_obligations_receipt_uidx').on(t.settlingReceiptId),
    check(
      'payment_obligations_amount_check',
      sql`${t.amountVnd} > 0 AND ${t.currency} = 'VND'`,
    ),
    check(
      'payment_obligations_status_check',
      sql`(${t.status} = 'UNPAID' AND ${t.settlingReceiptId} IS NULL) OR (${t.status} = 'SETTLED' AND ${t.settlingReceiptId} IS NOT NULL)`,
    ),
    check('payment_obligations_version_check', sql`${t.version} > 0`),
  ],
);

export const reservations = merchant.table(
  'reservations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderLineId: uuid('order_line_id')
      .notNull()
      .references(() => orderLines.id),
    quantity: integer('quantity').notNull(),
    status: text('status').notNull().default('ACTIVE'),
    expiresAt: instant('expires_at').notNull(),
    version: version(),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('reservations_line_uidx').on(t.orderLineId),
    index('reservations_expiry_idx')
      .on(t.expiresAt)
      .where(sql`${t.status} = 'ACTIVE'`),
    check('reservations_quantity_check', sql`${t.quantity} BETWEEN 1 AND 99`),
    check(
      'reservations_status_check',
      sql`${t.status} IN ('ACTIVE', 'RELEASED', 'CONSUMED')`,
    ),
    check('reservations_version_check', sql`${t.version} > 0`),
  ],
);

// Immutable facts. Payload is restricted to explicitly named UUID references.
export const businessEvents = merchant.table(
  'business_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventType: text('event_type').notNull(),
    eventVersion: integer('event_version').notNull(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    aggregateVersion: bigint('aggregate_version', { mode: 'bigint' }).notNull(),
    payload: jsonb('payload')
      .notNull()
      .default(sql`'{}'::jsonb`),
    actorId: uuid('actor_id').references(() => accounts.id),
    serviceId: text('service_id'),
    occurredAt: instant('occurred_at').notNull(),
    correlationId: uuid('correlation_id').notNull(),
    causationId: uuid('causation_id'),
    traceparent: text('traceparent'),
  },
  (t) => [
    uniqueIndex('business_events_order_version_type_uidx').on(
      t.orderId,
      t.aggregateVersion,
      t.eventType,
    ),
    index('business_events_order_timeline_idx').on(
      t.orderId,
      t.aggregateVersion,
      t.id,
    ),
    check(
      'business_events_traceparent_check',
      sql`${t.traceparent} IS NULL OR (${t.traceparent} ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$' AND substring(${t.traceparent} from 4 for 32) <> repeat('0', 32) AND substring(${t.traceparent} from 37 for 16) <> repeat('0', 16))`,
    ),
    check(
      'business_events_type_check',
      sql`${t.eventType} ~ '^[A-Z][A-Za-z0-9]{0,79}$'`,
    ),
    check(
      'business_events_versions_check',
      sql`${t.eventVersion} > 0 AND ${t.aggregateVersion} > 0`,
    ),
    check(
      'business_events_actor_check',
      sql`(${t.actorId} IS NOT NULL AND ${t.serviceId} IS NULL) OR (${t.actorId} IS NULL AND ${t.serviceId} IS NOT NULL AND ${t.serviceId} ~ '^[a-z][a-z0-9_-]{0,63}$')`,
    ),
    check(
      'business_events_payload_check',
      sql`jsonb_typeof(${t.payload}) = 'object' AND (${t.payload} - ARRAY['orderLineId', 'reservationId', 'paymentAttemptId', 'receiptId', 'refundId', 'shipmentId']) = '{}'::jsonb AND NOT jsonb_path_exists(${t.payload}, '$.* ? (@.type() != "string" || !(@ like_regex "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"))')`,
    ),
  ],
);

export const businessEventDeliveries = merchant.table(
  'business_event_deliveries',
  {
    eventId: uuid('event_id')
      .primaryKey()
      .references(() => businessEvents.id),
    status: text('status').notNull().default('PENDING'),
    availableAt: instant('available_at').notNull().defaultNow(),
    leaseId: uuid('lease_id'),
    leaseUntil: instant('lease_until'),
    attemptCount: integer('attempt_count').notNull().default(0),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('business_event_deliveries_due_idx')
      .on(t.availableAt, t.eventId)
      .where(sql`${t.status} = 'PENDING'`),
    check(
      'business_event_deliveries_status_check',
      sql`${t.status} IN ('PENDING', 'DELIVERED', 'FAILED')`,
    ),
    check(
      'business_event_deliveries_lease_check',
      sql`(${t.leaseId} IS NULL AND ${t.leaseUntil} IS NULL) OR (${t.status} = 'PENDING' AND ${t.leaseId} IS NOT NULL AND ${t.leaseUntil} IS NOT NULL)`,
    ),
    check(
      'business_event_deliveries_attempt_count_check',
      sql`${t.attemptCount} >= 0`,
    ),
  ],
);

export const notifications = merchant.table(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => businessEvents.id),
    recipientId: uuid('recipient_id')
      .notNull()
      .references(() => accounts.id),
    channel: text('channel').notNull(),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('notifications_event_recipient_channel_uidx').on(
      t.eventId,
      t.recipientId,
      t.channel,
    ),
    check('notifications_channel_check', sql`${t.channel} = 'EMAIL'`),
  ],
);

export const notificationAttempts = merchant.table(
  'notification_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    notificationId: uuid('notification_id')
      .notNull()
      .references(() => notifications.id),
    attemptNumber: integer('attempt_number').notNull(),
    status: text('status').notNull().default('PENDING'),
    startedAt: instant('started_at').notNull().defaultNow(),
    finishedAt: instant('finished_at'),
  },
  (t) => [
    uniqueIndex('notification_attempts_number_uidx').on(
      t.notificationId,
      t.attemptNumber,
    ),
    uniqueIndex('notification_attempts_unresolved_uidx')
      .on(t.notificationId)
      .where(sql`${t.status} IN ('PENDING', 'UNKNOWN', 'SENT')`),
    check('notification_attempts_number_check', sql`${t.attemptNumber} > 0`),
    check(
      'notification_attempts_status_check',
      sql`(${t.status} = 'PENDING' AND ${t.finishedAt} IS NULL) OR (${t.status} IN ('SENT', 'FAILED', 'UNKNOWN') AND ${t.finishedAt} IS NOT NULL)`,
    ),
  ],
);

// Merchant-side references and verified facts only; provider storage is isolated.
export const paymentAttempts = merchant.table(
  'payment_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    obligationId: uuid('obligation_id')
      .notNull()
      .references(() => paymentObligations.id),
    attemptRef: uuid('attempt_ref').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    providerTransactionRef: text('provider_transaction_ref'),
    status: text('status').notNull().default('CREATED'),
    version: version(),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('payment_attempts_ref_uidx').on(t.attemptRef),
    uniqueIndex('payment_attempts_key_uidx').on(t.idempotencyKey),
    uniqueIndex('payment_attempts_provider_tx_uidx').on(
      t.providerTransactionRef,
    ),
    uniqueIndex('payment_attempts_id_obligation_uidx').on(t.id, t.obligationId),
    uniqueIndex('payment_attempts_active_uidx')
      .on(t.obligationId)
      .where(sql`${t.status} IN ('CREATED', 'PENDING', 'VERIFYING')`),
    check(
      'payment_attempts_status_check',
      sql`${t.status} IN ('CREATED', 'PENDING', 'VERIFYING', 'SUCCEEDED', 'CAPTURE_MISMATCH', 'FAILED', 'CANCELLED', 'EXPIRED')`,
    ),
    check('payment_attempts_version_check', sql`${t.version} > 0`),
    check(
      'payment_attempts_provider_tx_check',
      sql`${t.providerTransactionRef} IS NULL OR length(btrim(${t.providerTransactionRef})) > 0`,
    ),
  ],
);

// Insertion xid is assigned by PostgreSQL, not by the caller.
export const paymentIngress = merchant.table(
  'payment_ingress',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    obligationId: uuid('obligation_id').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    source: text('source').notNull(),
    providerEventRef: text('provider_event_ref'),
    providerReceiptRef: text('provider_receipt_ref').notNull(),
    amountVnd: bigint('amount_vnd', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull(),
    providerEffectiveAt: instant('provider_effective_at').notNull(),
    fingerprint: text('fingerprint').notNull(),
    acceptanceXid: text('acceptance_xid')
      .notNull()
      .default(sql`pg_current_xact_id()::text`),
    insertedAt: instant('inserted_at')
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    uniqueIndex('payment_ingress_event_uidx').on(t.providerEventRef),
    uniqueIndex('payment_ingress_id_obligation_uidx').on(t.id, t.obligationId),
    check(
      'payment_ingress_source_check',
      sql`(${t.source} = 'WEBHOOK' AND ${t.providerEventRef} IS NOT NULL AND length(btrim(${t.providerEventRef})) > 0) OR (${t.source} = 'QUERY' AND ${t.providerEventRef} IS NULL)`,
    ),
    check(
      'payment_ingress_receipt_check',
      sql`length(btrim(${t.providerReceiptRef})) > 0 AND ${t.amountVnd} > 0 AND ${t.currency} = 'VND'`,
    ),
    check(
      'payment_ingress_fingerprint_check',
      sql`${t.fingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);

export const paymentIngressCommits = merchant.table('payment_ingress_commits', {
  ingressId: uuid('ingress_id')
    .primaryKey()
    .references(() => paymentIngress.id),
  committedAt: instant('committed_at').notNull(),
});

export const paymentEvidenceQuarantine = merchant.table(
  'payment_evidence_quarantine',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    source: text('source').notNull(),
    providerEventRef: text('provider_event_ref'),
    providerReceiptRef: text('provider_receipt_ref'),
    fingerprint: text('fingerprint').notNull(),
    reason: text('reason').notNull(),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('payment_quarantine_identity_uidx').on(
      t.source,
      t.fingerprint,
      t.reason,
    ),
    check(
      'payment_quarantine_source_check',
      sql`${t.source} IN ('WEBHOOK', 'QUERY')`,
    ),
    check(
      'payment_quarantine_fingerprint_check',
      sql`${t.fingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'payment_quarantine_reason_check',
      sql`${t.reason} IN ('INVALID_IDENTITY', 'INVALID_CURRENCY', 'EVENT_CONFLICT', 'RECEIPT_CONFLICT', 'COMMIT_TIMESTAMP_UNAVAILABLE')`,
    ),
  ],
);

export const receipts = merchant.table(
  'receipts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    obligationId: uuid('obligation_id').notNull(),
    ingressId: uuid('ingress_id').notNull(),
    providerReceiptRef: text('provider_receipt_ref').notNull(),
    amountVnd: bigint('amount_vnd', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull().default('VND'),
    disposition: text('disposition').notNull(),
    providerEffectiveAt: instant('provider_effective_at').notNull(),
    confirmedAt: instant('confirmed_at'),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('receipts_provider_ref_uidx').on(t.providerReceiptRef),
    uniqueIndex('receipts_ingress_uidx').on(t.ingressId),
    uniqueIndex('receipts_id_obligation_uidx').on(t.id, t.obligationId),
    uniqueIndex('receipts_settlement_uidx')
      .on(t.obligationId)
      .where(sql`${t.disposition} = 'SETTLEMENT'`),
    check(
      'receipts_amount_check',
      sql`${t.amountVnd} > 0 AND ${t.currency} = 'VND' AND length(btrim(${t.providerReceiptRef})) > 0`,
    ),
    check(
      'receipts_disposition_check',
      sql`(${t.disposition} IN ('SETTLEMENT', 'LATE', 'EXCESS', 'MISMATCH') AND ${t.confirmedAt} IS NOT NULL) OR (${t.disposition} = 'MANUAL' AND ${t.confirmedAt} IS NULL)`,
    ),
  ],
);

// Reviewed SQL also defines cross-table guards, privileges and projections.
export const refundObligations = merchant.table('refund_obligations', {
  id: uuid('id').primaryKey().defaultRandom(),
  receiptId: uuid('receipt_id')
    .notNull()
    .unique()
    .references(() => receipts.id),
  amountVnd: bigint('amount_vnd', { mode: 'bigint' }).notNull(),
  currency: text('currency').notNull().default('VND'),
  reasonCode: text('reason_code').notNull(),
  status: text('status').notNull().default('REQUIRED'),
  approvedBy: uuid('approved_by').references(() => accounts.id),
  approvedAt: instant('approved_at'),
  approvalReason: varchar('approval_reason', { length: 500 }),
  version: version(),
  createdAt: instant('created_at').notNull().defaultNow(),
  updatedAt: instant('updated_at').notNull().defaultNow(),
});

export const refundAttempts = merchant.table('refund_attempts', {
  id: uuid('id').primaryKey().defaultRandom(),
  refundId: uuid('refund_id')
    .notNull()
    .references(() => refundObligations.id),
  attemptRef: uuid('attempt_ref').notNull().unique(),
  idempotencyKey: uuid('idempotency_key').notNull().unique(),
  providerRef: text('provider_ref').unique(),
  status: text('status').notNull().default('CREATED'),
  evidenceSource: text('evidence_source'),
  evidenceRef: text('evidence_ref'),
  evidenceFingerprint: text('evidence_fingerprint'),
  finishedAt: instant('finished_at'),
  version: version(),
  createdAt: instant('created_at').notNull().defaultNow(),
  updatedAt: instant('updated_at').notNull().defaultNow(),
});

export const confirmedRefunds = merchant.table('confirmed_refunds', {
  id: uuid('id').primaryKey().defaultRandom(),
  refundId: uuid('refund_id')
    .notNull()
    .unique()
    .references(() => refundObligations.id),
  attemptId: uuid('attempt_id').notNull().unique(),
  providerRefundRef: text('provider_refund_ref').notNull().unique(),
  amountVnd: bigint('amount_vnd', { mode: 'bigint' }).notNull(),
  currency: text('currency').notNull().default('VND'),
  providerEffectiveAt: instant('provider_effective_at').notNull(),
  confirmedAt: instant('confirmed_at').notNull(),
});

export const shipments = merchant.table('shipments', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id')
    .notNull()
    .unique()
    .references(() => orders.id),
  status: text('status').notNull().default('NOT_PREPARED'),
  trackingRef: varchar('tracking_ref', { length: 120 }),
  handedOverAt: instant('handed_over_at'),
  deliveredAt: instant('delivered_at'),
  version: version(),
  createdAt: instant('created_at').notNull().defaultNow(),
  updatedAt: instant('updated_at').notNull().defaultNow(),
});

export const shipmentEvents = merchant.table('shipment_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  shipmentId: uuid('shipment_id')
    .notNull()
    .references(() => shipments.id),
  effectRef: uuid('effect_ref').notNull().unique(),
  fromStatus: text('from_status').notNull(),
  toStatus: text('to_status').notNull(),
  actorId: uuid('actor_id')
    .notNull()
    .references(() => accounts.id),
  reason: varchar('reason', { length: 500 }),
  occurredAt: instant('occurred_at').notNull(),
});

export const returnInspections = merchant.table('return_inspections', {
  id: uuid('id').primaryKey().defaultRandom(),
  shipmentId: uuid('shipment_id')
    .notNull()
    .references(() => shipments.id),
  effectRef: uuid('effect_ref').notNull().unique(),
  actorId: uuid('actor_id')
    .notNull()
    .references(() => accounts.id),
  inspectedAt: instant('inspected_at').notNull(),
});

export const returnInspectionLines = merchant.table('return_inspection_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  inspectionId: uuid('inspection_id')
    .notNull()
    .references(() => returnInspections.id),
  orderLineId: uuid('order_line_id')
    .notNull()
    .references(() => orderLines.id),
  sellableQuantity: integer('sellable_quantity').notNull(),
  unsellableQuantity: integer('unsellable_quantity').notNull(),
  reason: varchar('reason', { length: 500 }).notNull(),
});

export const cancellationRequests = merchant.table('cancellation_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id')
    .notNull()
    .references(() => orders.id),
  requestedBy: uuid('requested_by')
    .notNull()
    .references(() => accounts.id),
  requestReason: varchar('request_reason', { length: 500 }).notNull(),
  status: text('status').notNull().default('PENDING'),
  decidedBy: uuid('decided_by').references(() => accounts.id),
  decisionReason: varchar('decision_reason', { length: 500 }),
  decidedAt: instant('decided_at'),
  version: version(),
  createdAt: instant('created_at').notNull().defaultNow(),
  updatedAt: instant('updated_at').notNull().defaultNow(),
});
