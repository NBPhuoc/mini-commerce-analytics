import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { activeTraceparent } from '../../telemetry.js';
import { MockPaymentGatewayDatabase } from './mock-payment-gateway.database.js';
import { ConflictError } from './mock-payment-gateway.service.js';

export type CaptureScenario =
  'LATE_CAPTURE' | 'EXCESS_CAPTURE' | 'AMOUNT_MISMATCH';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

@Injectable()
export class ProviderFaultService {
  constructor(private readonly database: MockPaymentGatewayDatabase) {}

  authorize(header: string | undefined): boolean {
    const secret = process.env.MOCK_TESTER_SECRET;
    const otherSecrets = [
      process.env.MOCK_SESSION_HMAC_SECRET,
      process.env.MOCK_WEBHOOK_SIGNING_SECRET,
      process.env.MOCK_WORKER_SESSION_WRITE_TOKEN,
      process.env.MOCK_WORKER_TRANSACTION_READ_TOKEN,
      process.env.MOCK_WORKER_REFUND_WRITE_TOKEN,
      process.env.MOCK_WORKER_REFUND_READ_TOKEN,
    ];
    if (
      process.env.MOCK_TESTER_ENABLED !== 'true' ||
      !['test', 'demo'].includes(process.env.APP_ENV ?? '') ||
      !secret ||
      Buffer.byteLength(secret) < 32 ||
      otherSecrets.includes(secret) ||
      !header?.startsWith('Bearer ')
    )
      return false;
    const supplied = Buffer.from(header.slice(7));
    const expected = Buffer.from(secret);
    return (
      supplied.length === expected.length && timingSafeEqual(supplied, expected)
    );
  }

  async transactions(orderId: string) {
    if (!uuid.test(orderId)) return null;
    const pool = this.database.pool;
    if (!pool)
      throw new ServiceUnavailableException(
        'Mock payment provider is not configured',
      );
    const result = await pool.query<{ id: string }>(
      'SELECT id FROM mock_payment.transactions WHERE order_ref=$1 AND merchant_id=$2 ORDER BY created_at,id LIMIT 20',
      [orderId, process.env.MOCK_MERCHANT_ID ?? 'mec-demo'],
    );
    return result.rows;
  }

  async capture(scenario: CaptureScenario, transactionId: string) {
    if (!uuid.test(transactionId)) return null;
    const pool = this.database.pool;
    if (!pool)
      throw new ServiceUnavailableException(
        'Mock payment provider is not configured',
      );
    // A stable, provider-derived event identity makes a scenario invocation replayable
    // without accepting caller-selected provider IDs or persisting tester credentials.
    const digest = createHash('sha256')
      .update(`mec-mock-fault:v1:${scenario}:${transactionId}`)
      .digest('hex');
    const eventId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `SELECT *, expires_at <= clock_timestamp() AS expired FROM mock_payment.transactions
         WHERE id=$1 AND merchant_id=$2 FOR UPDATE`,
        [transactionId, process.env.MOCK_MERCHANT_ID ?? 'mec-demo'],
      );
      const tx = result.rows[0];
      if (!tx) {
        await client.query('ROLLBACK');
        return null;
      }
      const prior = await client.query(
        'SELECT payload FROM mock_payment.events WHERE id=$1 AND transaction_id=$2',
        [eventId, transactionId],
      );
      if (prior.rowCount) {
        await client.query('COMMIT');
        return JSON.parse(prior.rows[0].payload);
      }
      const receipts = await client.query(
        'SELECT id FROM mock_payment.receipts WHERE transaction_id=$1 LIMIT 1',
        [transactionId],
      );
      if (
        receipts.rowCount ||
        tx.state === 'SUCCEEDED' ||
        (scenario === 'LATE_CAPTURE' &&
          !tx.expired &&
          tx.state !== 'CANCELLED' &&
          tx.state !== 'EXPIRED') ||
        (scenario === 'AMOUNT_MISMATCH' &&
          (tx.expired || !['CREATED', 'PENDING'].includes(tx.state)))
      )
        throw new ConflictError('INVALID_TRANSITION');
      const amount =
        scenario === 'AMOUNT_MISMATCH'
          ? (BigInt(tx.amount_vnd) === 1n
              ? 2n
              : BigInt(tx.amount_vnd) - 1n
            ).toString()
          : String(tx.amount_vnd);
      const receiptId = randomUUID();
      const version = (BigInt(tx.version) + 1n).toString();
      const clock = await client.query<{ instant: Date }>(
        'SELECT clock_timestamp() AS instant',
      );
      const occurred = clock.rows[0]!.instant;
      await client.query(
        'UPDATE mock_payment.transactions SET state=$2, version=$3, updated_at=$4 WHERE id=$1',
        [transactionId, 'SUCCEEDED', version, occurred],
      );
      await client.query(
        "INSERT INTO mock_payment.receipts (id,transaction_id,amount_vnd,currency,provider_event_at) VALUES ($1,$2,$3,'VND',$4)",
        [receiptId, transactionId, amount, occurred],
      );
      const event = {
        eventId,
        type: 'TRANSACTION_SUCCEEDED',
        merchantId: tx.merchant_id,
        orderRef: tx.order_ref,
        attemptRef: tx.attempt_ref,
        transactionId,
        receiptId,
        amount,
        currency: 'VND',
        providerEventAt: occurred.toISOString(),
        version,
      };
      await client.query(
        'INSERT INTO mock_payment.events (id,transaction_id,payload,traceparent) VALUES ($1,$2,$3,$4)',
        [eventId, transactionId, JSON.stringify(event), activeTraceparent()],
      );
      await client.query(
        'INSERT INTO mock_payment.deliveries (event_id) VALUES ($1)',
        [eventId],
      );
      await client.query('COMMIT');
      return event;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
