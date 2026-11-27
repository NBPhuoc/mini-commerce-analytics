import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  pgSchema,
  text,
  timestamp,
  unique,
  uniqueIndex,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

export const mockPayment = pgSchema('mock_payment');
export const schemaMarker = mockPayment.table('schema_marker', {
  version: text('version').primaryKey(),
});

const time = (name: string) => timestamp(name, { withTimezone: true });
const id = (name: string) => text(name).notNull();
const identifier = (column: AnyPgColumn) =>
  sql`${column} ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'`;
const amount = (name: string) => bigint(name, { mode: 'bigint' }).notNull();

export const transactions = mockPayment.table(
  'transactions',
  {
    id: id('id').primaryKey(),
    merchantId: id('merchant_id'),
    orderRef: id('order_ref'),
    attemptRef: id('attempt_ref').unique(),
    idempotencyKey: id('idempotency_key').unique(),
    requestHash: id('request_hash'),
    amountVnd: amount('amount_vnd'),
    currency: id('currency').default('VND'),
    expiresAt: time('expires_at').notNull(),
    returnDestination: id('return_destination'),
    state: id('state').default('CREATED'),
    version: bigint('version', { mode: 'bigint' })
      .notNull()
      .default(sql`1`),
    createdAt: time('created_at').notNull().defaultNow(),
    updatedAt: time('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check(
      'transactions_identity_check',
      sql`${identifier(t.id)} AND ${identifier(t.merchantId)} AND ${identifier(t.orderRef)} AND ${identifier(t.attemptRef)}`,
    ),
    check(
      'transactions_key_check',
      sql`length(${t.idempotencyKey}) BETWEEN 16 AND 128 AND ${t.requestHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'transactions_values_check',
      sql`${t.amountVnd} > 0 AND ${t.currency} = 'VND' AND ${t.returnDestination} = 'PAYMENT_RESULT' AND ${t.version} > 0`,
    ),
    check(
      'transactions_state_check',
      sql`${t.state} IN ('CREATED', 'PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED')`,
    ),
    index('transactions_order_idx').on(t.merchantId, t.orderRef),
  ],
);

export const sessions = mockPayment.table(
  'sessions',
  {
    transactionId: id('transaction_id')
      .primaryKey()
      .references(() => transactions.id),
    tokenHash: id('token_hash').unique(),
    expiresAt: time('expires_at').notNull(),
    traceparent: text('traceparent'),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (t) => [check('sessions_hash_check', sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`)],
);

export const receipts = mockPayment.table(
  'receipts',
  {
    id: id('id').primaryKey(),
    transactionId: id('transaction_id').references(() => transactions.id),
    amountVnd: amount('amount_vnd'),
    currency: id('currency').default('VND'),
    providerEventAt: time('provider_event_at').notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (t) => [
    check(
      'receipts_values_check',
      sql`${identifier(t.id)} AND ${t.amountVnd} > 0 AND ${t.currency} = 'VND'`,
    ),
    unique('receipts_full_amount_unique').on(t.id, t.amountVnd, t.currency),
    index('receipts_transaction_idx').on(t.transactionId),
  ],
);

export const refunds = mockPayment.table(
  'refunds',
  {
    id: id('id').primaryKey(),
    merchantRefundRef: id('merchant_refund_ref').unique(),
    receiptId: id('receipt_id'),
    idempotencyKey: id('idempotency_key').unique(),
    requestHash: id('request_hash'),
    amountVnd: amount('amount_vnd'),
    currency: id('currency').default('VND'),
    state: id('state').default('PENDING'),
    providerEventAt: time('provider_event_at'),
    createdAt: time('created_at').notNull().defaultNow(),
    updatedAt: time('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check(
      'refunds_identity_check',
      sql`${identifier(t.id)} AND ${identifier(t.merchantRefundRef)} AND length(${t.idempotencyKey}) BETWEEN 16 AND 128 AND ${t.requestHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'refunds_values_check',
      sql`${t.amountVnd} > 0 AND ${t.currency} = 'VND' AND ${t.state} IN ('PENDING', 'SUCCEEDED', 'FAILED')`,
    ),
    foreignKey({
      name: 'refunds_full_receipt_fk',
      columns: [t.receiptId, t.amountVnd, t.currency],
      foreignColumns: [receipts.id, receipts.amountVnd, receipts.currency],
    }),
    uniqueIndex('refunds_one_live_per_receipt')
      .on(t.receiptId)
      .where(sql`${t.state} IN ('PENDING', 'SUCCEEDED')`),
  ],
);

export const events = mockPayment.table(
  'events',
  {
    id: id('id').primaryKey(),
    transactionId: id('transaction_id').references(() => transactions.id),
    // Exact UTF-8 JSON to sign on every delivery; never store a capability or PII.
    payload: id('payload'),
    traceparent: text('traceparent'),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('events_id_check', identifier(t.id)),
    check(
      'events_payload_size_check',
      sql`octet_length(${t.payload}) BETWEEN 2 AND 65536`,
    ),
    index('events_transaction_idx').on(t.transactionId),
  ],
);

export const deliveries = mockPayment.table(
  'deliveries',
  {
    eventId: id('event_id')
      .primaryKey()
      .references(() => events.id),
    state: id('state').default('PENDING'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: time('next_attempt_at').notNull().defaultNow(),
    leaseToken: text('lease_token'),
    leaseUntil: time('lease_until'),
    lastStatus: integer('last_status'),
    updatedAt: time('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check(
      'deliveries_state_check',
      sql`${t.state} IN ('PENDING', 'DELIVERED', 'FAILED') AND ${t.attempts} >= 0`,
    ),
    check(
      'deliveries_lease_check',
      sql`(${t.leaseToken} IS NULL) = (${t.leaseUntil} IS NULL) AND (${t.state} = 'PENDING' OR ${t.leaseToken} IS NULL)`,
    ),
    check(
      'deliveries_status_check',
      sql`${t.lastStatus} IS NULL OR ${t.lastStatus} BETWEEN 100 AND 599`,
    ),
    index('deliveries_due_idx')
      .on(t.nextAttemptAt)
      .where(sql`${t.state} = 'PENDING'`),
  ],
);
