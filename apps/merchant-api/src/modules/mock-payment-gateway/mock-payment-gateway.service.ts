import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import type { Pool } from 'pg';
import { activeTraceparent, storedSpanContext } from '../../telemetry.js';
import { MockPaymentGatewayDatabase } from './mock-payment-gateway.database.js';

export type CreateSessionRequest = {
  merchantId: string;
  orderRef: string;
  attemptRef: string;
  amount: string;
  currency: 'VND';
  expiresAt: string;
  returnDestination: 'PAYMENT_RESULT';
};
export type TransactionState =
  'CREATED' | 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'EXPIRED';
export type Transaction = {
  transactionId: string;
  merchantId: string;
  orderRef: string;
  attemptRef: string;
  amount: string;
  currency: 'VND';
  state: TransactionState;
  receiptId?: string;
  providerEventAt?: string;
  expiresAt: string;
  version: string;
};
export type Session = {
  transactionId: string;
  sessionUrl: string;
  state: TransactionState;
  version: string;
};
export type HostedAction = 'PAY' | 'DECLINE' | 'CANCEL';
export type HostedCheckoutView = {
  merchantId: string;
  orderRef: string;
  amount: string;
  currency: 'VND';
  state: TransactionState;
  expiresAt: string;
};

type TransactionRow = {
  id: string;
  merchant_id: string;
  order_ref: string;
  attempt_ref: string;
  amount_vnd: string;
  state: TransactionState;
  receipt_id: string | null;
  provider_event_at: Date | null;
  expires_at_utc: string;
  version: string;
};

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const capability = /^[A-Za-z0-9_-]{43}$/u;
const amountPattern = /^[1-9][0-9]{0,18}$/u;
const utcDeadline =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.)(\d{3})(\d{0,3})Z$/u;
const MAX_BIGINT = 9223372036854775807n;
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');

@Injectable()
export class MockPaymentGatewayService {
  private readonly sessionWriteToken =
    process.env.MOCK_WORKER_SESSION_WRITE_TOKEN;
  private readonly transactionReadToken =
    process.env.MOCK_WORKER_TRANSACTION_READ_TOKEN;
  private readonly returnOrigin = process.env.MOCK_RETURN_ORIGIN ?? '/';
  private readonly merchantId = process.env.MOCK_MERCHANT_ID ?? 'mec-demo';

  constructor(private readonly database: MockPaymentGatewayDatabase) {}

  private readonly secret = process.env.MOCK_SESSION_HMAC_SECRET;
  private readonly hostedOrigin = process.env.MOCK_HOSTED_ORIGIN;
  async createSession(
    input: CreateSessionRequest,
    idempotencyKey: string,
  ): Promise<Session> {
    const pool = this.requirePool();
    this.validateCreate(input, idempotencyKey);
    const expiresAt = input.expiresAt.replace(
      utcDeadline,
      (_value, prefix: string, millis: string, micros: string) =>
        `${prefix}${millis}${micros.padEnd(3, '0')}Z`,
    );
    const canonical = JSON.stringify({
      merchantId: input.merchantId,
      orderRef: input.orderRef,
      attemptRef: input.attemptRef,
      amount: input.amount,
      currency: input.currency,
      expiresAt,
      returnDestination: input.returnDestination,
    });
    const requestHash = hash(canonical);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query(
        `SELECT * FROM mock_payment.transactions WHERE idempotency_key = $1 OR attempt_ref = $2 FOR UPDATE`,
        [idempotencyKey, input.attemptRef],
      );
      if (existing.rowCount) {
        const row = existing.rows[0];
        if (
          row.idempotency_key !== idempotencyKey ||
          row.request_hash !== requestHash ||
          row.attempt_ref !== input.attemptRef
        ) {
          throw new ConflictError('IDEMPOTENCY_CONFLICT');
        }
        await client.query('COMMIT');
        return this.sessionFor(row.id, row.state, row.version);
      }
      const transactionId = randomUUID();
      const token = this.tokenFor(transactionId);
      const { rows: clock } = await client.query<{ valid: boolean }>(
        'select $1::timestamptz > clock_timestamp() as valid',
        [expiresAt],
      );
      if (!clock[0]?.valid) throw new ConflictError('INVALID_REQUEST');
      const { rows } = await client.query(
        `INSERT INTO mock_payment.transactions (id, merchant_id, order_ref, attempt_ref, idempotency_key, request_hash, amount_vnd, currency, expires_at, return_destination)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'VND',$8,'PAYMENT_RESULT') RETURNING state, version`,
        [
          transactionId,
          input.merchantId,
          input.orderRef,
          input.attemptRef,
          idempotencyKey,
          requestHash,
          input.amount,
          expiresAt,
        ],
      );
      await client.query(
        'INSERT INTO mock_payment.sessions (transaction_id, token_hash, expires_at, traceparent) VALUES ($1,$2,$3,$4)',
        [transactionId, hash(token), expiresAt, activeTraceparent()],
      );
      await client.query('COMMIT');
      return this.sessionFor(transactionId, rows[0].state, rows[0].version);
    } catch (error) {
      await client.query('ROLLBACK');
      if (isUniqueViolation(error)) {
        const prior = await client.query(
          'SELECT * FROM mock_payment.transactions WHERE idempotency_key = $1 OR attempt_ref = $2',
          [idempotencyKey, input.attemptRef],
        );
        if (
          prior.rowCount &&
          prior.rows[0].idempotency_key === idempotencyKey &&
          prior.rows[0].request_hash === requestHash
        ) {
          return this.sessionFor(
            prior.rows[0].id,
            prior.rows[0].state,
            prior.rows[0].version,
          );
        }
        throw new ConflictError('IDEMPOTENCY_CONFLICT');
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async getTransaction(
    transactionId: string,
    merchantId: string,
  ): Promise<Transaction | null> {
    if (!uuid.test(transactionId) || merchantId !== this.merchantId)
      return null;
    const { rows } = await this.requirePool().query<TransactionRow>(
      `SELECT t.*,to_char(t.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at_utc,
       r.id AS receipt_id, r.provider_event_at FROM mock_payment.transactions t
       LEFT JOIN LATERAL (SELECT id, provider_event_at FROM mock_payment.receipts WHERE transaction_id=t.id ORDER BY created_at LIMIT 1) r ON true
       WHERE t.id=$1 AND t.merchant_id=$2`,
      [transactionId, merchantId],
    );
    return rows[0] ? this.toTransaction(rows[0]) : null;
  }

  async getTransactionByAttempt(
    attemptRef: string,
  ): Promise<Transaction | null> {
    if (!identifier.test(attemptRef)) return null;
    const { rows } = await this.requirePool().query<TransactionRow>(
      `SELECT t.*,to_char(t.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at_utc,
       r.id AS receipt_id, r.provider_event_at FROM mock_payment.transactions t
       LEFT JOIN LATERAL (SELECT id, provider_event_at FROM mock_payment.receipts WHERE transaction_id=t.id ORDER BY created_at LIMIT 1) r ON true
       WHERE t.attempt_ref=$1 AND t.merchant_id=$2`,
      [attemptRef, this.merchantId],
    );
    return rows[0] ? this.toTransaction(rows[0]) : null;
  }
  async getTransactionById(transactionId: string): Promise<Transaction | null> {
    return this.getTransaction(transactionId, this.merchantId);
  }

  async getCaptureEvidence(
    transactionId: string,
    receiptId: string,
    merchantId: string,
  ) {
    if (
      !uuid.test(transactionId) ||
      !uuid.test(receiptId) ||
      merchantId !== this.merchantId
    )
      return null;
    const { rows } = await this.requirePool().query<{
      merchant_id: string;
      order_ref: string;
      attempt_ref: string;
      amount_vnd: string;
      provider_event_at: Date;
    }>(
      `
      select t.merchant_id,t.order_ref,t.attempt_ref,r.amount_vnd::text,r.provider_event_at
      from mock_payment.transactions t join mock_payment.receipts r on r.transaction_id=t.id
      where t.id=$1 and t.merchant_id=$2 and r.id=$3`,
      [transactionId, merchantId, receiptId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      merchantId: row.merchant_id,
      orderRef: row.order_ref,
      attemptRef: row.attempt_ref,
      transactionId,
      receiptId,
      amount: row.amount_vnd,
      currency: 'VND' as const,
      providerEventAt: row.provider_event_at.toISOString(),
    };
  }

  async hostedView(token: string): Promise<HostedCheckoutView | null> {
    const row = await this.findSession(token);
    if (!row) return null;
    return {
      merchantId: row.merchant_id,
      orderRef: row.order_ref,
      amount: String(row.amount_vnd),
      currency: 'VND',
      state: row.state,
      expiresAt: new Date(row.expires_at).toISOString(),
    };
  }

  async actOnHostedSession(
    token: string,
    action: HostedAction,
  ): Promise<{ state: TransactionState; orderRef: string } | null> {
    if (!capability.test(token)) return null;
    if (action !== 'PAY' && action !== 'DECLINE' && action !== 'CANCEL')
      throw new ConflictError('INVALID_REQUEST');
    const pool = this.requirePool();
    const client = await pool.connect();
    const tokenHash = hash(token);
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT t.*, s.traceparent AS session_traceparent FROM mock_payment.transactions t
         JOIN mock_payment.sessions s ON s.transaction_id=t.id
         WHERE s.token_hash=$1 AND t.merchant_id=$2 FOR UPDATE OF t`,
        [tokenHash, this.merchantId],
      );
      const tx = rows[0];
      const { rows: clock } = await client.query<{ occurred_at: Date }>(
        `
        select c.instant as occurred_at from mock_payment.transactions t
        join mock_payment.sessions s on s.transaction_id=t.id
        cross join (select clock_timestamp() as instant) c
        where t.id=$1 and t.expires_at>c.instant and s.expires_at>c.instant`,
        [tx?.id ?? null],
      );
      const eventAt = clock[0]?.occurred_at;
      if (!tx || !eventAt) {
        await client.query('ROLLBACK');
        return null;
      }
      const linked = storedSpanContext(tx.session_traceparent);
      return await trace
        .getTracer('merchant-api')
        .startActiveSpan(
          'mock-payment.hosted.outcome',
          { links: linked ? [{ context: linked }] : [] },
          ROOT_CONTEXT,
          async (span) => {
            try {
              if (tx.state !== 'CREATED' && tx.state !== 'PENDING') {
                await client.query('COMMIT');
                return { state: tx.state, orderRef: tx.order_ref };
              }
              const state =
                action === 'PAY'
                  ? 'SUCCEEDED'
                  : action === 'DECLINE'
                    ? 'FAILED'
                    : 'CANCELLED';
              const eventId = randomUUID();
              const receiptId = action === 'PAY' ? randomUUID() : null;
              const version = BigInt(tx.version) + 1n;
              await client.query(
                'UPDATE mock_payment.transactions SET state=$2, version=$3, updated_at=$4 WHERE id=$1',
                [tx.id, state, version.toString(), eventAt],
              );
              if (receiptId)
                await client.query(
                  "INSERT INTO mock_payment.receipts (id, transaction_id, amount_vnd, currency, provider_event_at) VALUES ($1,$2,$3,'VND',$4)",
                  [receiptId, tx.id, tx.amount_vnd, eventAt],
                );
              const event = {
                eventId,
                type:
                  action === 'PAY'
                    ? 'TRANSACTION_SUCCEEDED'
                    : action === 'DECLINE'
                      ? 'TRANSACTION_FAILED'
                      : 'TRANSACTION_CANCELLED',
                merchantId: tx.merchant_id,
                orderRef: tx.order_ref,
                attemptRef: tx.attempt_ref,
                transactionId: tx.id,
                ...(receiptId ? { receiptId } : {}),
                amount: String(tx.amount_vnd),
                currency: 'VND',
                providerEventAt: eventAt.toISOString(),
                version: version.toString(),
              };
              const exactBytes = Buffer.from(JSON.stringify(event), 'utf8');
              await client.query(
                'INSERT INTO mock_payment.events (id, transaction_id, payload, traceparent) VALUES ($1,$2,$3,$4)',
                [
                  eventId,
                  tx.id,
                  exactBytes.toString('utf8'),
                  activeTraceparent(),
                ],
              );
              await client.query(
                'INSERT INTO mock_payment.deliveries (event_id) VALUES ($1)',
                [eventId],
              );
              await client.query('COMMIT');
              return { state, orderRef: tx.order_ref };
            } finally {
              span.end();
            }
          },
        );
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  authorizeWorker(
    header: string | undefined,
    scope: 'payment.session.write' | 'payment.transaction.read',
  ): boolean {
    const credential =
      scope === 'payment.session.write'
        ? this.sessionWriteToken
        : this.transactionReadToken;
    if (!credential || !header?.startsWith('Bearer ')) return false;
    const supplied = Buffer.from(header.slice(7));
    const expected = Buffer.from(credential);
    return (
      supplied.length === expected.length && timingSafeEqual(supplied, expected)
    );
  }

  private async findSession(token: string) {
    if (!capability.test(token)) return null;
    const { rows } = await this.requirePool().query(
      `SELECT t.* FROM mock_payment.transactions t JOIN mock_payment.sessions s ON s.transaction_id=t.id
       WHERE s.token_hash=$1 AND t.merchant_id=$2 AND s.expires_at > clock_timestamp() AND t.expires_at > clock_timestamp()`,
      [hash(token), this.merchantId],
    );
    return rows[0] ?? null;
  }
  private requirePool(): Pool {
    if (
      !this.database.pool ||
      !this.secret ||
      Buffer.byteLength(this.secret) < 32 ||
      !this.hostedOrigin ||
      !this.sessionWriteToken ||
      !this.transactionReadToken
    )
      throw new ServiceUnavailableException(
        'Mock payment provider is not configured',
      );
    const hostedOrigin = new URL(this.hostedOrigin);
    const returnOrigin =
      this.returnOrigin === '/' ? null : new URL(this.returnOrigin);
    if (
      !['http:', 'https:'].includes(hostedOrigin.protocol) ||
      hostedOrigin.username ||
      hostedOrigin.password ||
      hostedOrigin.pathname !== '/' ||
      hostedOrigin.search ||
      hostedOrigin.hash ||
      (returnOrigin &&
        (!['http:', 'https:'].includes(returnOrigin.protocol) ||
          returnOrigin.username ||
          returnOrigin.password))
    ) {
      throw new ServiceUnavailableException(
        'Mock payment provider origins are invalid',
      );
    }
    return this.database.pool;
  }
  getReturnUrl(orderRef: string): string {
    if (this.returnOrigin === '/') return '/';
    return new URL(`/orders/${encodeURIComponent(orderRef)}`, this.returnOrigin)
      .href;
  }
  private tokenFor(transactionId: string): string {
    if (!this.secret)
      throw new ServiceUnavailableException(
        'Hosted capability secret is not configured',
      );
    return createHmac('sha256', this.secret)
      .update(`mec-mock-checkout:v1:${transactionId}`)
      .digest('base64url');
  }
  private sessionFor(
    transactionId: string,
    state: string,
    version: string | bigint,
  ): Session {
    if (!this.hostedOrigin)
      throw new ServiceUnavailableException(
        'Hosted checkout origin is not configured',
      );
    return {
      transactionId,
      sessionUrl: `${this.hostedOrigin.replace(/\/$/, '')}/api/v1/mock-payment/checkout/${this.tokenFor(transactionId)}`,
      state: state as Transaction['state'],
      version: String(version),
    };
  }
  private validateCreate(value: CreateSessionRequest, key: string) {
    if (
      !value ||
      typeof value !== 'object' ||
      Object.keys(value).some(
        (field) =>
          ![
            'merchantId',
            'orderRef',
            'attemptRef',
            'amount',
            'currency',
            'expiresAt',
            'returnDestination',
          ].includes(field),
      )
    )
      throw new ConflictError('INVALID_REQUEST');
    for (const field of [value.merchantId, value.orderRef, value.attemptRef])
      if (typeof field !== 'string' || !identifier.test(field))
        throw new ConflictError('INVALID_REQUEST');
    if (value.merchantId !== this.merchantId)
      throw new ConflictError('INVALID_REQUEST');
    if (
      typeof value.amount !== 'string' ||
      !amountPattern.test(value.amount) ||
      BigInt(value.amount) > MAX_BIGINT ||
      value.currency !== 'VND' ||
      value.returnDestination !== 'PAYMENT_RESULT' ||
      typeof key !== 'string' ||
      key.length < 16 ||
      key.length > 128
    )
      throw new ConflictError('INVALID_REQUEST');
    const format =
      typeof value.expiresAt === 'string' && utcDeadline.exec(value.expiresAt);
    const expires = new Date(value.expiresAt);
    if (
      !format ||
      !Number.isFinite(expires.getTime()) ||
      expires.toISOString() !== `${format[1]}${format[2]}Z`
    )
      throw new ConflictError('INVALID_REQUEST');
  }
  private toTransaction(row: TransactionRow): Transaction {
    return {
      transactionId: row.id,
      merchantId: row.merchant_id,
      orderRef: row.order_ref,
      attemptRef: row.attempt_ref,
      amount: String(row.amount_vnd),
      currency: 'VND',
      state: row.state,
      ...(row.receipt_id && row.provider_event_at
        ? {
            receiptId: row.receipt_id,
            providerEventAt: new Date(row.provider_event_at).toISOString(),
          }
        : {}),
      expiresAt: row.expires_at_utc,
      version: String(row.version),
    };
  }
}

export class ConflictError extends Error {
  readonly status = 409;
  constructor(readonly code: string) {
    super(code);
  }
}
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: string }).code === '23505'
  );
}
