import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { paymentSignal } from '../payment-attempts/payment-signals.js';

/** An independently authenticated getCaptureEvidence result; never a redirect or raw callback. */
export type CaptureEvidence = {
  merchantId: string;
  orderRef: string;
  attemptRef: string;
  transactionId: string;
  receiptId: string;
  amount: string;
  currency: string;
  providerEventAt: string;
};
export type CaptureSource =
  { kind: 'QUERY' } | { kind: 'WEBHOOK'; eventId: string };
export type CaptureResult =
  | { kind: 'QUARANTINED'; reason: string; ingressId?: string }
  | {
      kind: 'RECORDED';
      ingressId: string;
      receiptId: string;
      disposition: 'SETTLEMENT' | 'LATE' | 'EXCESS' | 'MISMATCH';
    };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const amount = /^[1-9][0-9]{0,18}$/u;
const safeRef = (s: string) => (uuid.test(s) ? s : null);
const fingerprint = (e: CaptureEvidence, source: CaptureSource) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        source.kind,
        source.kind === 'WEBHOOK' ? source.eventId : null,
        e.merchantId,
        e.orderRef,
        e.attemptRef,
        e.transactionId,
        e.receiptId,
        e.amount,
        e.currency,
        e.providerEventAt,
      ]),
    )
    .digest('hex');

/** Merchant-only service. The caller authenticates callbacks and independently queries the provider. */
export class CaptureService {
  constructor(
    private readonly pool: Pool,
    private readonly merchantId: string,
  ) {}

  async rejectWebhook(
    eventId: string,
    receiptId: string | undefined,
    digest: string,
    reason: 'INVALID_CURRENCY' | 'INVALID_IDENTITY',
  ) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.quarantine(
        client,
        'WEBHOOK',
        eventId,
        receiptId ?? null,
        digest,
        reason,
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async quarantine(
    c: PoolClient,
    source: string,
    event: string | null,
    receipt: string | null,
    hash: string,
    reason: string,
  ) {
    const inserted = await c.query(
      `INSERT INTO merchant.payment_evidence_quarantine(source,provider_event_ref,provider_receipt_ref,fingerprint,reason)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT (source,fingerprint,reason) DO NOTHING RETURNING id`,
      [
        source,
        event && safeRef(event),
        receipt && safeRef(receipt),
        hash,
        reason,
      ],
    );
    if (inserted.rowCount)
      await c.query(
        `INSERT INTO merchant.audit_events(service_id,action,entity_type,entity_id,outcome,reason,correlation_id)
      VALUES ('payment-capture','payment.quarantine','payment_evidence_quarantine',$1,'REJECTED',$2,$3)`,
        [inserted.rows[0].id, reason, randomUUID()],
      );
  }

  /** Commits ingress synchronously before materialization and classification. Retry with the same event/evidence. */
  async accept(
    e: CaptureEvidence,
    source: CaptureSource,
  ): Promise<CaptureResult> {
    const hash = fingerprint(e, source);
    const event = source.kind === 'WEBHOOK' ? source.eventId : null;
    const c = await this.pool.connect();
    let ingressId: string | undefined;
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL synchronous_commit = on');
      if (event && uuid.test(event))
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `capture-event:${event}`,
        ]);
      let reason: string | undefined;
      if (e.currency !== 'VND') reason = 'INVALID_CURRENCY';
      else if (
        e.merchantId !== this.merchantId ||
        !uuid.test(e.orderRef) ||
        !uuid.test(e.attemptRef) ||
        !uuid.test(e.transactionId) ||
        !uuid.test(e.receiptId) ||
        (source.kind === 'WEBHOOK' && !uuid.test(source.eventId)) ||
        !amount.test(e.amount) ||
        BigInt(e.amount) > 9223372036854775807n ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(e.providerEventAt) ||
        !Number.isFinite(Date.parse(e.providerEventAt))
      )
        reason = 'INVALID_IDENTITY';
      if (!reason && event) {
        const prior = await c.query(
          'SELECT id,fingerprint FROM merchant.payment_ingress WHERE provider_event_ref=$1',
          [event],
        );
        if (prior.rowCount) {
          if (prior.rows[0].fingerprint !== hash) reason = 'EVENT_CONFLICT';
          else ingressId = prior.rows[0].id;
        }
      }
      if (!reason && !ingressId) {
        const order = await c.query(
          'SELECT id FROM merchant.orders WHERE id=$1 FOR UPDATE',
          [e.orderRef],
        );
        const association = order.rowCount
          ? await c.query(
              `SELECT p.id AS obligation_id,a.id AS attempt_id FROM merchant.payment_obligations p
          JOIN merchant.payment_attempts a ON a.obligation_id=p.id
          WHERE p.order_id=$1 AND a.attempt_ref=$2 AND (a.provider_transaction_ref=$3 OR a.provider_transaction_ref IS NULL) FOR UPDATE OF p,a`,
              [e.orderRef, e.attemptRef, e.transactionId],
            )
          : null;
        if (!association?.rowCount) reason = 'INVALID_IDENTITY';
        else {
          await c.query(
            `UPDATE merchant.payment_attempts SET provider_transaction_ref=$2, version=version+1,updated_at=clock_timestamp()
            WHERE id=$1 AND provider_transaction_ref IS NULL`,
            [association.rows[0].attempt_id, e.transactionId],
          );
          ingressId = randomUUID();
          await c.query(
            `INSERT INTO merchant.payment_ingress(id,obligation_id,attempt_id,source,provider_event_ref,provider_receipt_ref,amount_vnd,currency,provider_effective_at,fingerprint)
            VALUES ($1,$2,$3,$4,$5,$6,$7,'VND',$8,$9)`,
            [
              ingressId,
              association.rows[0].obligation_id,
              association.rows[0].attempt_id,
              source.kind,
              event,
              e.receiptId,
              e.amount,
              e.providerEventAt,
              hash,
            ],
          );
        }
      }
      if (reason) {
        await this.quarantine(c, source.kind, event, e.receiptId, hash, reason);
        await c.query('COMMIT');
        return { kind: 'QUARANTINED', reason };
      }
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
    return this.reconcile(ingressId!);
  }

  /** Re-run after a crash using the committed ingress ID; no provider call is made. */
  async reconcile(ingressId: string): Promise<CaptureResult> {
    if (!uuid.test(ingressId)) throw new Error('Invalid ingress ID');
    // Materialize immediately after the durable insertion, without converting the timestamp to JS.
    await this.pool.query('SELECT merchant.materialize_payment_ingress($1)', [
      ingressId,
    ]);
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const lookup = await c.query(
        `SELECT i.provider_receipt_ref,p.order_id FROM merchant.payment_ingress i JOIN merchant.payment_obligations p ON p.id=i.obligation_id WHERE i.id=$1`,
        [ingressId],
      );
      if (!lookup.rowCount) throw new Error('Ingress not found');
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `capture-receipt:${lookup.rows[0].provider_receipt_ref}`,
      ]);
      await c.query('SELECT id FROM merchant.orders WHERE id=$1 FOR UPDATE', [
        lookup.rows[0].order_id,
      ]);
      const data = await c.query(
        `SELECT i.*,p.order_id,p.status AS obligation_status,p.amount_vnd AS expected,
          o.status AS order_status,a.status AS attempt_status,
          (ic.committed_at < o.payment_deadline) AS timely,ic.committed_at IS NOT NULL AS has_time
        FROM merchant.payment_ingress i JOIN merchant.payment_obligations p ON p.id=i.obligation_id
        JOIN merchant.orders o ON o.id=p.order_id JOIN merchant.payment_attempts a ON a.id=i.attempt_id
        LEFT JOIN merchant.payment_ingress_commits ic ON ic.ingress_id=i.id
        WHERE i.id=$1 FOR UPDATE OF p,a`,
        [ingressId],
      );
      const r = data.rows[0];
      const existing = await c.query(
        `SELECT r.id,r.ingress_id,r.disposition,
        (r.obligation_id=i.obligation_id AND r.amount_vnd=i.amount_vnd AND r.currency=i.currency AND r.provider_effective_at=i.provider_effective_at AND old.attempt_id=i.attempt_id) AS same
        FROM merchant.receipts r JOIN merchant.payment_ingress old ON old.id=r.ingress_id
        JOIN merchant.payment_ingress i ON i.id=$1 WHERE r.provider_receipt_ref=i.provider_receipt_ref`,
        [ingressId],
      );
      if (existing.rowCount) {
        const prior = existing.rows[0];
        if (!prior.same) {
          await this.quarantine(
            c,
            r.source,
            r.provider_event_ref,
            r.provider_receipt_ref,
            r.fingerprint,
            'RECEIPT_CONFLICT',
          );
          await c.query('COMMIT');
          return { kind: 'QUARANTINED', reason: 'RECEIPT_CONFLICT', ingressId };
        }
        await c.query('COMMIT');
        return {
          kind: 'RECORDED',
          ingressId: prior.ingress_id,
          receiptId: prior.id,
          disposition: prior.disposition,
        };
      }
      if (!r.has_time) {
        await this.quarantine(
          c,
          r.source,
          r.provider_event_ref,
          r.provider_receipt_ref,
          r.fingerprint,
          'COMMIT_TIMESTAMP_UNAVAILABLE',
        );
        await c.query('COMMIT');
        return {
          kind: 'QUARANTINED',
          reason: 'COMMIT_TIMESTAMP_UNAVAILABLE',
          ingressId,
        };
      }
      let disposition: 'SETTLEMENT' | 'LATE' | 'EXCESS' | 'MISMATCH';
      if (['CANCELLED', 'EXPIRED'].includes(r.order_status) || !r.timely)
        disposition = 'LATE';
      else if (r.obligation_status === 'SETTLED') disposition = 'EXCESS';
      else if (
        r.order_status !== 'AWAITING_PAYMENT' ||
        r.obligation_status !== 'UNPAID'
      )
        throw new Error('Inconsistent order and obligation state');
      else if (r.amount_vnd !== r.expected) disposition = 'MISMATCH';
      else disposition = 'SETTLEMENT';
      const receiptId = randomUUID(),
        correlation = randomUUID(),
        paymentAttemptStatus =
          r.amount_vnd === r.expected ? 'SUCCEEDED' : 'CAPTURE_MISMATCH',
        paymentStatus =
          disposition === 'SETTLEMENT' ? 'SETTLED' : r.obligation_status,
        orderStatus =
          disposition === 'SETTLEMENT'
            ? 'AWAITING_CONFIRMATION'
            : r.order_status;
      await c.query(
        `INSERT INTO merchant.receipts(id,obligation_id,ingress_id,provider_receipt_ref,amount_vnd,currency,disposition,provider_effective_at,confirmed_at)
        SELECT $2,i.obligation_id,i.id,i.provider_receipt_ref,i.amount_vnd,i.currency,$3,i.provider_effective_at,ic.committed_at
        FROM merchant.payment_ingress i JOIN merchant.payment_ingress_commits ic ON ic.ingress_id=i.id WHERE i.id=$1`,
        [ingressId, receiptId, disposition],
      );
      if (disposition === 'SETTLEMENT')
        await c.query(
          "UPDATE merchant.payment_obligations SET status='SETTLED',settling_receipt_id=$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1",
          [r.obligation_id, receiptId],
        );
      let refundId: string | null = null;
      if (disposition !== 'SETTLEMENT') {
        refundId = randomUUID();
        await c.query(
          'INSERT INTO merchant.refund_obligations(id,receipt_id,amount_vnd,currency,reason_code) VALUES ($1,$2,$3,$4,$5)',
          [refundId, receiptId, r.amount_vnd, r.currency, disposition],
        );
      }
      const attemptUpdate = await c.query(
        `UPDATE merchant.payment_attempts SET status=$2,version=version+1,updated_at=clock_timestamp()
        WHERE id=$1 AND status <> 'SUCCEEDED' AND status <> 'CAPTURE_MISMATCH'
        RETURNING status`,
        [r.attempt_id, paymentAttemptStatus],
      );
      const persistedPaymentAttemptStatus =
        attemptUpdate.rows[0]?.status ??
        (
          await c.query(
            'SELECT status FROM merchant.payment_attempts WHERE id=$1 FOR UPDATE',
            [r.attempt_id],
          )
        ).rows[0]?.status;
      if (!persistedPaymentAttemptStatus)
        throw new Error('Payment attempt not found');
      const order = await c.query(
        `UPDATE merchant.orders SET status=$2,version=version+1,updated_at=clock_timestamp()
        WHERE id=$1 RETURNING version::text`,
        [r.order_id, orderStatus],
      );
      const beforeState = JSON.stringify({
        orderStatus: r.order_status,
        paymentStatus: r.obligation_status,
        paymentAttemptStatus: r.attempt_status,
      });
      const afterState = JSON.stringify({
        disposition,
        orderStatus,
        paymentStatus,
        paymentAttemptStatus: persistedPaymentAttemptStatus,
      });
      await c.query(
        `INSERT INTO merchant.audit_events(service_id,action,entity_type,entity_id,outcome,before_state,after_state,correlation_id)
        VALUES ('payment-capture','payment.capture','receipt',$1,'SUCCESS',$2::jsonb,$3::jsonb,$4)`,
        [receiptId, beforeState, afterState, correlation],
      );
      const types = [
        'PaymentReceiptRecorded',
        disposition === 'SETTLEMENT'
          ? 'PaymentSettled'
          : 'PaymentExceptionRaised',
        ...(refundId ? ['RefundRequired'] : []),
      ];
      for (const type of types) {
        const payload = {
          paymentAttemptId: r.attempt_id,
          receiptId,
          ...(refundId ? { refundId } : {}),
        };
        const event = await c.query(
          `INSERT INTO merchant.business_events(event_type,event_version,order_id,aggregate_version,payload,service_id,occurred_at,correlation_id)
          VALUES ($1,1,$2,$3,$4::jsonb,'payment-capture',clock_timestamp(),$5) RETURNING id`,
          [
            type,
            r.order_id,
            order.rows[0].version,
            JSON.stringify(payload),
            correlation,
          ],
        );
        await c.query(
          'INSERT INTO merchant.business_event_deliveries(event_id) VALUES ($1)',
          [event.rows[0].id],
        );
      }
      await c.query(
        `SELECT merchant.record_changes(jsonb_build_array(
        jsonb_build_object('entity','order','entity_key',$1::text,'version',$2::bigint,'op','upsert'),
        jsonb_build_object('entity','receipt','entity_key',$3::text,'version',1,'op','upsert')))`,
        [r.order_id, order.rows[0].version, receiptId],
      );
      await c.query('COMMIT');
      if (disposition === 'LATE')
        paymentSignal('payment.capture_late', r.order_id, r.attempt_id);
      return { kind: 'RECORDED', ingressId, receiptId, disposition };
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
}
