import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { activeTraceparent } from '../../telemetry.js';
import { MockPaymentGatewayDatabase } from './mock-payment-gateway.database.js';
import { ConflictError } from './mock-payment-gateway.service.js';

export type FullRefundRequest = {
  merchantRefundRef: string;
  receiptId: string;
  amount: string;
  currency: 'VND';
};
export type RefundState = 'PENDING' | 'SUCCEEDED' | 'FAILED';
export type ProviderRefund = FullRefundRequest & {
  refundId: string;
  state: RefundState;
  providerEventAt?: string;
};
export type RefundEvidence = ProviderRefund & {
  merchantId: string;
  orderRef: string;
  attemptRef: string;
  transactionId: string;
};
type RefundRow = {
  id: string;
  merchant_refund_ref: string;
  receipt_id: string;
  amount_vnd: string;
  currency: 'VND';
  state: RefundState;
  provider_event_at: Date | null;
  idempotency_key: string;
  request_hash: string;
  merchant_id: string;
  order_ref: string;
  attempt_ref: string;
  transaction_id: string;
};

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const amount = /^[1-9][0-9]{0,18}$/u;
const selectRefund = `SELECT f.*, t.merchant_id, t.order_ref, t.attempt_ref, t.id AS transaction_id
  FROM mock_payment.refunds f JOIN mock_payment.receipts r ON r.id=f.receipt_id
  JOIN mock_payment.transactions t ON t.id=r.transaction_id`;

@Injectable()
export class ProviderRefundService {
  private readonly merchantId = process.env.MOCK_MERCHANT_ID ?? 'mec-demo';
  private readonly writeToken = process.env.MOCK_WORKER_REFUND_WRITE_TOKEN;
  private readonly readToken = process.env.MOCK_WORKER_REFUND_READ_TOKEN;

  constructor(private readonly database: MockPaymentGatewayDatabase) {}

  authorizeWorker(
    header: string | undefined,
    scope: 'payment.refund.write' | 'payment.refund.read',
  ): boolean {
    const credential =
      scope === 'payment.refund.write' ? this.writeToken : this.readToken;
    if (!credential || !header?.startsWith('Bearer ')) return false;
    const supplied = Buffer.from(header.slice(7));
    const expected = Buffer.from(credential);
    return (
      supplied.length === expected.length && timingSafeEqual(supplied, expected)
    );
  }

  configuredMerchantId(): string {
    return this.merchantId;
  }

  // Override only in an isolated fault fixture. Normal requests always succeed.
  protected initialState(): RefundState {
    return 'SUCCEEDED';
  }

  async requestFullRefund(
    input: FullRefundRequest,
    idempotencyKey: string,
    merchantId: string,
  ): Promise<ProviderRefund> {
    this.validate(input, idempotencyKey, merchantId);
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          merchantRefundRef: input.merchantRefundRef,
          receiptId: input.receiptId,
          amount: input.amount,
          currency: input.currency,
        }),
      )
      .digest('hex');
    const client = await this.pool().connect();
    try {
      await client.query('BEGIN');
      // A receipt lock serializes distinct attempts as well as same-key requests.
      const receipt = await client.query(
        `SELECT r.id, r.amount_vnd::text, r.currency, t.id AS transaction_id,
        t.merchant_id, t.order_ref, t.attempt_ref FROM mock_payment.receipts r
        JOIN mock_payment.transactions t ON t.id=r.transaction_id
        WHERE r.id=$1 AND t.merchant_id=$2 FOR UPDATE OF t`,
        [input.receiptId, merchantId],
      );
      const capture = receipt.rows[0];
      if (
        !capture ||
        capture.amount_vnd !== input.amount ||
        capture.currency !== input.currency
      )
        throw new ConflictError('INVALID_REQUEST');
      const prior = await client.query<RefundRow>(
        `${selectRefund} WHERE f.idempotency_key=$1 OR f.merchant_refund_ref=$2`,
        [idempotencyKey, input.merchantRefundRef],
      );
      if (prior.rowCount) {
        if (
          prior.rowCount !== 1 ||
          prior.rows[0]!.idempotency_key !== idempotencyKey ||
          prior.rows[0]!.request_hash !== requestHash ||
          prior.rows[0]!.merchant_id !== merchantId
        )
          throw new ConflictError('IDEMPOTENCY_CONFLICT');
        await client.query('COMMIT');
        return this.toRefund(prior.rows[0]!);
      }
      const live = await client.query(
        "SELECT id FROM mock_payment.refunds WHERE receipt_id=$1 AND state IN ('PENDING','SUCCEEDED')",
        [input.receiptId],
      );
      if (live.rowCount) throw new ConflictError('REFUND_ALREADY_ACTIVE');
      const state = this.initialState();
      if (!['PENDING', 'SUCCEEDED', 'FAILED'].includes(state))
        throw new Error('Invalid refund fixture state');
      const refundId = randomUUID();
      const inserted = await client.query<RefundRow>(
        `INSERT INTO mock_payment.refunds
        (id, merchant_refund_ref, receipt_id, idempotency_key, request_hash, amount_vnd, currency, state, provider_event_at)
        VALUES ($1,$2,$3,$4,$5,$6,'VND',$7,clock_timestamp()) RETURNING *`,
        [
          refundId,
          input.merchantRefundRef,
          input.receiptId,
          idempotencyKey,
          requestHash,
          input.amount,
          state,
        ],
      );
      const row: RefundRow = {
        ...inserted.rows[0]!,
        ...capture,
        id: refundId,
        receipt_id: input.receiptId,
        transaction_id: capture.transaction_id,
      };
      await this.enqueue(client, row, '1');
      await client.query('COMMIT');
      return this.toRefund(row);
    } catch (error) {
      await client.query('ROLLBACK');
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23505'
      ) {
        const result = await client.query<RefundRow>(
          `${selectRefund} WHERE (f.idempotency_key=$1 OR f.merchant_refund_ref=$2) AND t.merchant_id=$3`,
          [idempotencyKey, input.merchantRefundRef, merchantId],
        );
        const prior = result.rowCount === 1 ? result.rows[0]! : null;
        if (
          prior &&
          prior.idempotency_key === idempotencyKey &&
          prior.request_hash === requestHash
        )
          return this.toRefund(prior);
        throw new ConflictError('IDEMPOTENCY_CONFLICT');
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async getRefund(
    refundId: string,
    merchantId: string,
  ): Promise<ProviderRefund | null> {
    const row = await this.lookup('f.id', refundId, merchantId);
    return row ? this.toRefund(row) : null;
  }
  async getRefundByRef(
    merchantRefundRef: string,
    merchantId: string,
  ): Promise<ProviderRefund | null> {
    const row = await this.lookup(
      'f.merchant_refund_ref',
      merchantRefundRef,
      merchantId,
    );
    return row ? this.toRefund(row) : null;
  }
  async getRefundEvidence(
    refundId: string,
    merchantId: string,
  ): Promise<RefundEvidence | null> {
    const row = await this.lookup('f.id', refundId, merchantId);
    return row
      ? {
          ...this.toRefund(row),
          merchantId: row.merchant_id,
          orderRef: row.order_ref,
          attemptRef: row.attempt_ref,
          transactionId: row.transaction_id,
        }
      : null;
  }

  // Called by a separately authorized isolated fault harness, never an HTTP refund request.
  async resolvePending(
    refundId: string,
    merchantId: string,
    state: 'SUCCEEDED' | 'FAILED',
  ): Promise<ProviderRefund | null> {
    if (
      merchantId !== this.merchantId ||
      !identifier.test(refundId) ||
      (state !== 'SUCCEEDED' && state !== 'FAILED')
    )
      return null;
    const client = await this.pool().connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<RefundRow>(
        `${selectRefund} WHERE f.id=$1 AND t.merchant_id=$2 FOR UPDATE OF f`,
        [refundId, merchantId],
      );
      const row = result.rows[0];
      if (!row) {
        await client.query('COMMIT');
        return null;
      }
      if (row.state !== 'PENDING') {
        if (row.state !== state) throw new ConflictError('INVALID_TRANSITION');
        await client.query('COMMIT');
        return this.toRefund(row);
      }
      const updated = await client.query<{ provider_event_at: Date }>(
        'UPDATE mock_payment.refunds SET state=$2, provider_event_at=clock_timestamp(), updated_at=clock_timestamp() WHERE id=$1 RETURNING provider_event_at',
        [refundId, state],
      );
      row.state = state;
      row.provider_event_at = updated.rows[0]!.provider_event_at;
      await this.enqueue(client, row, '2');
      await client.query('COMMIT');
      return this.toRefund(row);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  private async enqueue(
    client: PoolClient,
    row: RefundRow,
    version: string,
  ): Promise<void> {
    const eventId = randomUUID();
    const event = {
      eventId,
      type: `REFUND_${row.state}`,
      merchantId: row.merchant_id,
      orderRef: row.order_ref,
      attemptRef: row.attempt_ref,
      transactionId: row.transaction_id,
      receiptId: row.receipt_id,
      merchantRefundRef: row.merchant_refund_ref,
      refundId: row.id,
      amount: String(row.amount_vnd),
      currency: 'VND',
      providerEventAt: row.provider_event_at!.toISOString(),
      version,
    };
    await client.query(
      'INSERT INTO mock_payment.events (id,transaction_id,payload,traceparent) VALUES ($1,$2,$3,$4)',
      [eventId, row.transaction_id, JSON.stringify(event), activeTraceparent()],
    );
    await client.query(
      'INSERT INTO mock_payment.deliveries (event_id) VALUES ($1)',
      [eventId],
    );
  }
  private async lookup(
    column: 'f.id' | 'f.merchant_refund_ref',
    value: string,
    merchantId: string,
  ): Promise<RefundRow | null> {
    if (
      merchantId !== this.merchantId ||
      typeof value !== 'string' ||
      !identifier.test(value)
    )
      return null;
    const result = await this.pool().query<RefundRow>(
      `${selectRefund} WHERE ${column}=$1 AND t.merchant_id=$2`,
      [value, merchantId],
    );
    return result.rows[0] ?? null;
  }
  private pool(): Pool {
    if (!this.database.pool)
      throw new ServiceUnavailableException(
        'Mock payment provider is not configured',
      );
    return this.database.pool;
  }
  private validate(
    value: FullRefundRequest,
    key: string,
    merchantId: string,
  ): void {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).some(
        (k) =>
          !['merchantRefundRef', 'receiptId', 'amount', 'currency'].includes(k),
      ) ||
      merchantId !== this.merchantId ||
      typeof value.merchantRefundRef !== 'string' ||
      !identifier.test(value.merchantRefundRef) ||
      typeof value.receiptId !== 'string' ||
      !identifier.test(value.receiptId) ||
      typeof value.amount !== 'string' ||
      !amount.test(value.amount) ||
      BigInt(value.amount) > 9223372036854775807n ||
      value.currency !== 'VND' ||
      typeof key !== 'string' ||
      key.length < 16 ||
      key.length > 128
    )
      throw new ConflictError('INVALID_REQUEST');
  }
  private toRefund(row: RefundRow): ProviderRefund {
    return {
      refundId: row.id,
      merchantRefundRef: row.merchant_refund_ref,
      receiptId: row.receipt_id,
      amount: String(row.amount_vnd),
      currency: 'VND',
      state: row.state,
      ...(row.provider_event_at
        ? { providerEventAt: row.provider_event_at.toISOString() }
        : {}),
    };
  }
}
