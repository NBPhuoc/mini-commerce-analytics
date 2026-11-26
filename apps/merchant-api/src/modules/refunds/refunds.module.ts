import { createHash, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
} from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { checkoutError } from '../checkout/checkout-snapshot.js';
import {
  IdentityAccess,
  type Actor,
} from '../identity/identity-access.service.js';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import { IdentityModule } from '../identity/identity.module.js';
import { MockPaymentGatewayModule } from '../mock-payment-gateway/mock-payment-gateway.module.js';
import {
  ProviderRefundService,
  type RefundEvidence,
} from '../mock-payment-gateway/provider-refund.service.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
function id(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value))
    checkoutError('INVALID_INPUT', 400);
  return value;
}
type Input = { expectedVersion: string; reason: string };
function input(value: unknown): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    checkoutError('INVALID_INPUT', 400);
  const body = value as Record<string, unknown>;
  if (
    Object.keys(body).some((k) => !['expectedVersion', 'reason'].includes(k)) ||
    typeof body.expectedVersion !== 'string' ||
    !/^[1-9][0-9]{0,18}$/u.test(body.expectedVersion) ||
    BigInt(body.expectedVersion) > 9223372036854775807n ||
    typeof body.reason !== 'string'
  )
    checkoutError('INVALID_INPUT', 400);
  const reason = body.reason.normalize('NFC').trim();
  if (!reason || [...reason].length > 500 || /[\p{Cc}\p{Cf}]/u.test(reason))
    checkoutError('INVALID_INPUT', 400);
  return { expectedVersion: body.expectedVersion, reason };
}
async function authorize(c: PoolClient, actor: Actor) {
  const account = await c.query(
    'SELECT status FROM merchant.accounts WHERE id=$1 FOR UPDATE',
    [actor.accountId],
  );
  const session = await c.query(
    'SELECT 1 FROM merchant.sessions WHERE id=$1 AND account_id=$2 AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE',
    [actor.sessionId, actor.accountId],
  );
  if (
    !account.rowCount ||
    account.rows[0].status !== 'ACTIVE' ||
    !session.rowCount
  )
    checkoutError('UNAUTHENTICATED', 401);
  const role = await c.query(
    "SELECT 1 FROM merchant.account_roles WHERE account_id=$1 AND role_code='ADMIN'",
    [actor.accountId],
  );
  if (!role.rowCount) checkoutError('FORBIDDEN', 403);
}

type Locked = {
  order_id: string;
  order_status: string;
  payment_status: string;
  settling_receipt_id: string | null;
  receipt_id: string;
  disposition: string;
  provider_receipt_ref: string;
  amount_vnd: string;
  currency: string;
  status: string;
  version: string;
  capture_attempt_ref: string;
  transaction_ref: string | null;
};

@Injectable()
export class RefundsService {
  private readonly merchantId = process.env.MOCK_MERCHANT_ID ?? 'mec-demo';
  constructor(
    @Inject(MERCHANT_POOL) private readonly pool: Pool | null,
    private readonly provider: ProviderRefundService,
  ) {}
  private db(): Pool {
    if (!this.pool) checkoutError('UNAVAILABLE', 503);
    return this.pool;
  }
  // Receipts are immutable and runtime cannot row-lock them; order and obligation serialize their writers.
  // Lock hierarchy is shared with capture and fulfillment: order, payment obligation, receipt, refund, attempts.
  private async lock(c: PoolClient, refundId: string): Promise<Locked> {
    const lookup = await c.query(
      'SELECT p.order_id,p.id AS obligation_id,r.id AS receipt_id FROM merchant.refund_obligations f JOIN merchant.receipts r ON r.id=f.receipt_id JOIN merchant.payment_obligations p ON p.id=r.obligation_id WHERE f.id=$1',
      [refundId],
    );
    if (!lookup.rowCount) checkoutError('NOT_FOUND', 404);
    const x = lookup.rows[0];
    await c.query('SELECT id FROM merchant.orders WHERE id=$1 FOR UPDATE', [
      x.order_id,
    ]);
    await c.query(
      'SELECT id FROM merchant.payment_obligations WHERE id=$1 FOR UPDATE',
      [x.obligation_id],
    );
    await c.query('SELECT id FROM merchant.receipts WHERE id=$1', [
      x.receipt_id,
    ]);
    const result = await c.query<Locked>(
      `SELECT o.id AS order_id,o.status AS order_status,p.status AS payment_status,p.settling_receipt_id,
      r.id AS receipt_id,r.disposition,r.provider_receipt_ref,r.amount_vnd::text,r.currency,
      f.status,f.version::text,pa.attempt_ref AS capture_attempt_ref,pa.provider_transaction_ref AS transaction_ref
      FROM merchant.refund_obligations f JOIN merchant.receipts r ON r.id=f.receipt_id
      JOIN merchant.payment_obligations p ON p.id=r.obligation_id JOIN merchant.orders o ON o.id=p.order_id
      JOIN merchant.payment_ingress i ON i.id=r.ingress_id JOIN merchant.payment_attempts pa ON pa.id=i.attempt_id
      WHERE f.id=$1 AND f.amount_vnd=r.amount_vnd AND f.currency=r.currency AND r.confirmed_at IS NOT NULL FOR UPDATE OF f`,
      [refundId],
    );
    if (!result.rowCount) checkoutError('INVALID_TRANSITION', 409);
    return result.rows[0]!;
  }

  private async fact(
    c: PoolClient,
    r: Locked,
    refundId: string,
    eventType: string,
    actorId: string | null,
    reason: string | null,
    confirmedId?: string,
  ) {
    const order = await c.query(
      'UPDATE merchant.orders SET version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING version::text',
      [r.order_id],
    );
    const correlation = randomUUID();
    await c.query(
      `INSERT INTO merchant.audit_events(actor_id,service_id,action,entity_type,entity_id,outcome,reason,correlation_id)
      VALUES ($1,$2,$3,'refund',$4,'SUCCESS',$5,$6)`,
      [
        actorId,
        actorId ? null : 'refund-reconcile',
        eventType,
        refundId,
        reason,
        correlation,
      ],
    );
    const event = await c.query(
      `INSERT INTO merchant.business_events(event_type,event_version,order_id,aggregate_version,payload,actor_id,service_id,occurred_at,correlation_id)
      VALUES ($1,1,$2,$3,jsonb_build_object('refundId',$4::text,'receiptId',$5::text),$6,$7,clock_timestamp(),$8) RETURNING id`,
      [
        eventType,
        r.order_id,
        order.rows[0].version,
        refundId,
        r.receipt_id,
        actorId,
        actorId ? null : 'refund-reconcile',
        correlation,
      ],
    );
    await c.query(
      'INSERT INTO merchant.business_event_deliveries(event_id) VALUES ($1)',
      [event.rows[0].id],
    );
    return { orderVersion: order.rows[0].version as string, confirmedId };
  }
  private async journal(
    c: PoolClient,
    r: Locked,
    fact: { orderVersion: string; confirmedId?: string },
  ) {
    const changes: {
      entity: string;
      entity_key: string;
      version: number | string;
      op: string;
    }[] = [
      {
        entity: 'order',
        entity_key: r.order_id,
        version: fact.orderVersion,
        op: 'upsert',
      },
    ];
    if (fact.confirmedId)
      changes.push({
        entity: 'refund',
        entity_key: fact.confirmedId,
        version: 1,
        op: 'upsert',
      });
    await c.query(
      "SELECT merchant.record_changes((SELECT jsonb_agg(jsonb_set(e,'{version}',to_jsonb((e->>'version')::bigint))) FROM jsonb_array_elements($1::jsonb) e))",
      [JSON.stringify(changes)],
    );
  }

  async list(actor: Actor) {
    const c = await this.db().connect();
    try {
      await c.query('BEGIN');
      await authorize(c, actor);
      const result = await c.query(
        `SELECT f.id,f.receipt_id AS "receiptId",p.order_id AS "orderId",f.amount_vnd::text AS amount,f.currency,f.reason_code AS "reasonCode",f.status,f.version::text,f.created_at AS "createdAt",f.updated_at AS "updatedAt" FROM merchant.refund_obligations f JOIN merchant.receipts r ON r.id=f.receipt_id JOIN merchant.payment_obligations p ON p.id=r.obligation_id ORDER BY f.created_at DESC,f.id DESC`,
      );
      await c.query('COMMIT');
      return { items: result.rows };
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }

  async command(
    actor: Actor,
    refundId: string,
    key: string,
    action: 'approve' | 'retry',
    value: unknown,
  ) {
    id(refundId);
    id(key);
    const data = input(value);
    const actionKey = `refund.${action}`;
    const hash = createHash('sha256')
      .update(JSON.stringify({ refundId, ...data }))
      .digest('hex');
    const c = await this.db().connect();
    let attemptId: string;
    let committed = false;
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `${actor.accountId}:${actionKey}:${key}`,
      ]);
      await authorize(c, actor);
      const saved = await c.query(
        'SELECT fingerprint,outcome,result_ref,result_body FROM merchant.operation_keys WHERE actor_id=$1 AND action=$2 AND key=$3',
        [actor.accountId, actionKey, key],
      );
      if (saved.rowCount) {
        const prior = saved.rows[0];
        if (prior.fingerprint !== hash)
          checkoutError('IDEMPOTENCY_CONFLICT', 409);
        if (prior.outcome !== 'SUCCESS')
          throw new HttpException(
            prior.result_body.response,
            prior.result_body.status,
          );
        await c.query('COMMIT');
        committed = true;
        return prior.result_body;
      }
      await c.query('SAVEPOINT refund_command');
      try {
        const r = await this.lock(c, refundId);
        const attempts = await c.query(
          'SELECT id,status FROM merchant.refund_attempts WHERE refund_id=$1 ORDER BY created_at,id FOR UPDATE',
          [refundId],
        );
        if (r.version !== data.expectedVersion) checkoutError('CONFLICT', 409);
        if (
          r.currency !== 'VND' ||
          BigInt(r.amount_vnd) <= 0n ||
          (r.disposition === 'SETTLEMENT' &&
            (r.order_status !== 'CANCELLED' ||
              r.payment_status !== 'SETTLED' ||
              r.settling_receipt_id !== r.receipt_id))
        )
          checkoutError('INVALID_TRANSITION', 409);
        if (
          action === 'approve'
            ? r.status !== 'REQUIRED' || attempts.rowCount !== 0
            : r.status !== 'FAILED' ||
              !attempts.rowCount ||
              attempts.rows.some((a) => a.status !== 'FAILED')
        )
          checkoutError('INVALID_TRANSITION', 409);
        const confirmed = await c.query(
          'SELECT 1 FROM merchant.confirmed_refunds WHERE refund_id=$1',
          [refundId],
        );
        if (confirmed.rowCount) checkoutError('INVALID_TRANSITION', 409);
        attemptId = randomUUID();
        await c.query(
          "UPDATE merchant.refund_obligations SET status='PROCESSING',approved_by=$2,approved_at=clock_timestamp(),approval_reason=$3,version=version+1,updated_at=clock_timestamp() WHERE id=$1",
          [refundId, actor.accountId, data.reason],
        );
        await c.query(
          'INSERT INTO merchant.refund_attempts(id,refund_id,attempt_ref,idempotency_key) VALUES ($1,$2,$3,$4)',
          [attemptId, refundId, randomUUID(), randomUUID()],
        );
        const fact = await this.fact(
          c,
          r,
          refundId,
          'RefundApproved',
          actor.accountId,
          data.reason,
        );
        const result = {
          id: refundId,
          status: 'PROCESSING',
          version: (BigInt(r.version) + 1n).toString(),
          attemptId,
        };
        await c.query(
          "INSERT INTO merchant.operation_keys(actor_id,action,key,fingerprint,outcome,result_ref,result_body) VALUES ($1,$2,$3,$4,'SUCCESS',$5,$6::jsonb)",
          [
            actor.accountId,
            actionKey,
            key,
            hash,
            attemptId,
            JSON.stringify(result),
          ],
        );
        await this.journal(c, r, fact);
        await c.query('COMMIT');
        committed = true;
        // Provider I/O only after the intent and operation identity commit.
        await this.recover(attemptId);
        return result;
      } catch (e) {
        if (committed || !(e instanceof HttpException) || e.getStatus() >= 500)
          throw e;
        await c.query('ROLLBACK TO SAVEPOINT refund_command');
        await c.query(
          "INSERT INTO merchant.operation_keys(actor_id,action,key,fingerprint,outcome,result_ref,result_body) VALUES ($1,$2,$3,$4,'REJECTED',$5,$6::jsonb)",
          [
            actor.accountId,
            actionKey,
            key,
            hash,
            randomUUID(),
            JSON.stringify({
              response: e.getResponse(),
              status: e.getStatus(),
            }),
          ],
        );
        await c.query('COMMIT');
        committed = true;
        throw e;
      }
    } finally {
      if (!committed) await c.query('ROLLBACK');
      c.release();
    }
  }

  /** Recovery queries the original reference. CREATED can safely issue the same provider key after NOT_FOUND. */
  async recover(attemptId: string): Promise<void> {
    id(attemptId);
    const found = await this.db().query(
      `SELECT a.id,a.attempt_ref,a.idempotency_key,a.status,a.provider_ref,r.provider_receipt_ref,r.amount_vnd::text,r.currency FROM merchant.refund_attempts a JOIN merchant.refund_obligations f ON f.id=a.refund_id JOIN merchant.receipts r ON r.id=f.receipt_id WHERE a.id=$1`,
      [attemptId],
    );
    if (!found.rowCount) checkoutError('NOT_FOUND', 404);
    const a = found.rows[0];
    if (!['CREATED', 'PENDING', 'VERIFYING'].includes(a.status)) return;
    try {
      const read = process.env.MOCK_WORKER_REFUND_READ_TOKEN;
      if (
        !read ||
        !this.provider.authorizeWorker(`Bearer ${read}`, 'payment.refund.read')
      )
        throw new Error('refund reader unavailable');
      let provider = await this.provider.getRefundByRef(
        a.attempt_ref,
        this.merchantId,
      );
      if (
        !provider &&
        !a.provider_ref &&
        ['CREATED', 'VERIFYING'].includes(a.status)
      ) {
        const write = process.env.MOCK_WORKER_REFUND_WRITE_TOKEN;
        if (
          !write ||
          !this.provider.authorizeWorker(
            `Bearer ${write}`,
            'payment.refund.write',
          )
        )
          throw new Error('refund writer unavailable');
        provider = await this.provider.requestFullRefund(
          {
            merchantRefundRef: a.attempt_ref,
            receiptId: a.provider_receipt_ref,
            amount: a.amount_vnd,
            currency: 'VND',
          },
          a.idempotency_key,
          this.merchantId,
        );
      }
      if (!provider) {
        await this.observeUnknown(attemptId);
        return;
      }
      const evidence = await this.provider.getRefundEvidence(
        provider.refundId,
        this.merchantId,
      );
      if (!evidence) {
        await this.observeUnknown(attemptId);
        return;
      }
      await this.acceptVerifiedEvidence(evidence);
    } catch (e) {
      if (e instanceof HttpException && e.getStatus() < 500) throw e;
      await this.observeUnknown(attemptId);
    }
  }
  private async observeUnknown(attemptId: string) {
    const lookup = await this.db().query(
      'SELECT refund_id FROM merchant.refund_attempts WHERE id=$1',
      [attemptId],
    );
    if (!lookup.rowCount) return;
    const c = await this.db().connect();
    try {
      await c.query('BEGIN');
      const refundId = lookup.rows[0].refund_id;
      const r = await this.lock(c, refundId);
      const attempt = await c.query(
        'SELECT status FROM merchant.refund_attempts WHERE id=$1 FOR UPDATE',
        [attemptId],
      );
      if (
        attempt.rowCount &&
        ['CREATED', 'PENDING'].includes(attempt.rows[0].status)
      ) {
        await c.query(
          "UPDATE merchant.refund_attempts SET status='VERIFYING',version=version+1,updated_at=clock_timestamp() WHERE id=$1",
          [attemptId],
        );
        await c.query(
          "UPDATE merchant.refund_obligations SET status='VERIFYING',version=version+1,updated_at=clock_timestamp() WHERE id=$1",
          [refundId],
        );
        const fact = await this.fact(
          c,
          r,
          refundId,
          'RefundAttemptChanged',
          null,
          null,
        );
        await this.journal(c, r, fact);
      }
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }

  /** Only call with an independently authenticated provider query, never callback fields alone. */
  async acceptVerifiedEvidence(e: RefundEvidence): Promise<void> {
    if (
      !e ||
      typeof e.merchantRefundRef !== 'string' ||
      !uuid.test(e.merchantRefundRef) ||
      typeof e.refundId !== 'string' ||
      !e.refundId ||
      !['PENDING', 'SUCCEEDED', 'FAILED'].includes(e.state) ||
      !e.providerEventAt ||
      !Number.isFinite(Date.parse(e.providerEventAt))
    )
      checkoutError('INVALID_EVIDENCE', 400);
    const found = await this.db().query(
      'SELECT refund_id,id FROM merchant.refund_attempts WHERE attempt_ref=$1',
      [e.merchantRefundRef],
    );
    if (!found.rowCount) checkoutError('INVALID_EVIDENCE', 400);
    const { refund_id: refundId, id: attemptId } = found.rows[0];
    const c = await this.db().connect();
    try {
      await c.query('BEGIN');
      const r = await this.lock(c, refundId);
      const attempts = await c.query(
        'SELECT id,status,provider_ref,evidence_fingerprint FROM merchant.refund_attempts WHERE refund_id=$1 ORDER BY created_at,id FOR UPDATE',
        [refundId],
      );
      const a = attempts.rows.find((x) => x.id === attemptId);
      if (
        !a ||
        e.merchantId !== this.merchantId ||
        e.orderRef !== r.order_id ||
        e.attemptRef !== r.capture_attempt_ref ||
        !r.transaction_ref ||
        e.transactionId !== r.transaction_ref ||
        e.receiptId !== r.provider_receipt_ref ||
        e.amount !== r.amount_vnd ||
        e.currency !== r.currency ||
        (a.provider_ref && a.provider_ref !== e.refundId)
      )
        checkoutError('INVALID_EVIDENCE', 400);
      const hash = createHash('sha256')
        .update(
          JSON.stringify([
            e.merchantId,
            e.orderRef,
            e.attemptRef,
            e.transactionId,
            e.receiptId,
            e.merchantRefundRef,
            e.refundId,
            e.amount,
            e.currency,
            e.state,
            e.providerEventAt,
          ]),
        )
        .digest('hex');
      if (a.status === 'SUCCEEDED' || a.status === 'FAILED') {
        if (
          (a.status === 'FAILED' && e.state === 'SUCCEEDED') ||
          (a.status === e.state && a.evidence_fingerprint !== hash)
        )
          checkoutError('INVALID_EVIDENCE', 400);
        await c.query('COMMIT');
        return;
      }
      const state = e.state === 'PENDING' ? 'PENDING' : e.state;
      if (state === 'PENDING') {
        if (a.status === 'PENDING' && a.provider_ref === e.refundId) {
          await c.query('COMMIT');
          return;
        }
        await c.query(
          "UPDATE merchant.refund_attempts SET status='PENDING',provider_ref=$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1",
          [attemptId, e.refundId],
        );
        await c.query(
          "UPDATE merchant.refund_obligations SET status='PROCESSING',version=version+1,updated_at=clock_timestamp() WHERE id=$1",
          [refundId],
        );
      } else {
        await c.query(
          "UPDATE merchant.refund_attempts SET status=$2,provider_ref=$3,evidence_source='QUERY',evidence_ref=$3,evidence_fingerprint=$4,finished_at=clock_timestamp(),version=version+1,updated_at=clock_timestamp() WHERE id=$1",
          [attemptId, state, e.refundId, hash],
        );
        let confirmedId: string | undefined;
        if (state === 'SUCCEEDED') {
          confirmedId = randomUUID();
          await c.query(
            "INSERT INTO merchant.confirmed_refunds(id,refund_id,attempt_id,provider_refund_ref,amount_vnd,currency,provider_effective_at,confirmed_at) VALUES ($1,$2,$3,$4,$5,'VND',$6,clock_timestamp())",
            [
              confirmedId,
              refundId,
              attemptId,
              e.refundId,
              e.amount,
              e.providerEventAt,
            ],
          );
        }
        await c.query(
          'UPDATE merchant.refund_obligations SET status=$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1',
          [refundId, state === 'SUCCEEDED' ? 'CONFIRMED' : 'FAILED'],
        );
        const fact = await this.fact(
          c,
          r,
          refundId,
          state === 'SUCCEEDED' ? 'RefundConfirmed' : 'RefundAttemptChanged',
          null,
          null,
          confirmedId,
        );
        await this.journal(c, r, fact);
        await c.query('COMMIT');
        return;
      }
      const fact = await this.fact(
        c,
        r,
        refundId,
        'RefundAttemptChanged',
        null,
        null,
      );
      await this.journal(c, r, fact);
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
}

@Controller('api/v1/admin/refunds')
export class RefundsController {
  constructor(
    private readonly identity: IdentityAccess,
    private readonly refunds: RefundsService,
  ) {}
  @Get() async list(@Headers('authorization') auth: string | undefined) {
    return this.refunds.list(await this.identity.authenticate(auth));
  }
  @Post(':id/actions/approve')
  @HttpCode(200)
  async approve(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string,
    @Param('id') refundId: string,
    @Body() body: unknown,
  ) {
    return this.refunds.command(
      await this.identity.authenticate(auth),
      refundId,
      key,
      'approve',
      body,
    );
  }
  @Post(':id/actions/retry')
  @HttpCode(200)
  async retry(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string,
    @Param('id') refundId: string,
    @Body() body: unknown,
  ) {
    return this.refunds.command(
      await this.identity.authenticate(auth),
      refundId,
      key,
      'retry',
      body,
    );
  }
}
@Module({
  imports: [IdentityModule, MockPaymentGatewayModule],
  controllers: [RefundsController],
  providers: [RefundsService],
  exports: [RefundsService],
})
export class RefundsModule {}
