import { createHash, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpException,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import type { Pool, PoolClient } from 'pg';
import { storedSpanContext } from '../../telemetry.js';
import { checkoutError } from '../checkout/checkout-snapshot.js';
import {
  IdentityAccess,
  type Actor,
} from '../identity/identity-access.service.js';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import { IdentityModule } from '../identity/identity.module.js';
import { MockPaymentGatewayModule } from '../mock-payment-gateway/mock-payment-gateway.module.js';
import {
  MockPaymentGatewayService,
  type Transaction,
} from '../mock-payment-gateway/mock-payment-gateway.service.js';
import { paymentSignal } from './payment-signals.js';

const action = 'payment.startOwn';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
type Order = {
  id: string;
  status: string;
  version: string;
  total_vnd: string;
  payment_method: string;
  payment_deadline_utc: string;
  before_deadline: boolean;
  obligation_id: string;
  payment_status: string;
  amount_vnd: string;
  currency: string;
};
type Attempt = {
  id: string;
  status: string;
  attempt_ref: string;
  idempotency_key: string;
  provider_transaction_ref: string | null;
};
function parseUuid(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value))
    checkoutError('INVALID_INPUT', 400);
  return value;
}
function parseVersion(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    checkoutError('INVALID_INPUT', 400);
  const body = value as Record<string, unknown>;
  if (
    Object.keys(body).length !== 1 ||
    typeof body.expectedVersion !== 'string' ||
    !/^[1-9][0-9]{0,18}$/u.test(body.expectedVersion)
  )
    checkoutError('INVALID_INPUT', 400);
  return body.expectedVersion;
}
async function authorize(client: PoolClient, actor: Actor) {
  const account = await client.query(
    'SELECT status FROM merchant.accounts WHERE id=$1 FOR UPDATE',
    [actor.accountId],
  );
  const session = await client.query(
    'SELECT 1 FROM merchant.sessions WHERE id=$1 AND account_id=$2 AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE',
    [actor.sessionId, actor.accountId],
  );
  if (
    !account.rowCount ||
    account.rows[0].status !== 'ACTIVE' ||
    !session.rowCount
  )
    checkoutError('UNAUTHENTICATED', 401);
  const role = await client.query(
    "SELECT 1 FROM merchant.account_roles WHERE account_id=$1 AND role_code='CUSTOMER'",
    [actor.accountId],
  );
  if (!role.rowCount) checkoutError('FORBIDDEN', 403);
}

@Injectable()
export class PaymentAttemptsService {
  private readonly merchantId = process.env.MOCK_MERCHANT_ID ?? 'mec-demo';
  private readonly reader = process.env.MOCK_WORKER_TRANSACTION_READ_TOKEN;
  private readonly writer = process.env.MOCK_WORKER_SESSION_WRITE_TOKEN;
  constructor(
    @Inject(MERCHANT_POOL) private readonly pool: Pool | null,
    private readonly provider: MockPaymentGatewayService,
  ) {}
  private db(): Pool {
    if (!this.pool) checkoutError('UNAVAILABLE', 503);
    return this.pool;
  }

  private async order(client: PoolClient, actor: Actor, orderId: string) {
    const result = await client.query<Order>(
      `SELECT o.id, o.status, o.version::text, o.total_vnd::text, o.payment_method,
      to_char(o.payment_deadline AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS payment_deadline_utc,
      o.payment_deadline > clock_timestamp() AS before_deadline, p.id AS obligation_id, p.status AS payment_status,
      p.amount_vnd::text, p.currency FROM merchant.orders o JOIN merchant.payment_obligations p ON p.order_id=o.id
      WHERE o.id=$1 AND o.account_id=$2 FOR UPDATE OF o,p`,
      [orderId, actor.accountId],
    );
    const order = result.rows[0];
    if (!order) checkoutError('NOT_FOUND', 404);
    return order;
  }

  private async event(
    client: PoolClient,
    actor: Actor,
    orderId: string,
    attemptId: string,
    type: string,
  ) {
    const order = await client.query(
      'UPDATE merchant.orders SET version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING version::text',
      [orderId],
    );
    const correlation = randomUUID();
    await client.query(
      "INSERT INTO merchant.audit_events (actor_id,action,entity_type,entity_id,outcome,correlation_id) VALUES ($1,$2,'payment_attempt',$3,'SUCCESS',$4)",
      [actor.accountId, type, attemptId, correlation],
    );
    const event = await client.query(
      "INSERT INTO merchant.business_events (event_type,event_version,order_id,aggregate_version,payload,actor_id,occurred_at,correlation_id) VALUES ($1,1,$2,$3,jsonb_build_object('paymentAttemptId',$4::text),$5,clock_timestamp(),$6) RETURNING id",
      [
        type,
        orderId,
        order.rows[0].version,
        attemptId,
        actor.accountId,
        correlation,
      ],
    );
    await client.query(
      'INSERT INTO merchant.business_event_deliveries (event_id) VALUES ($1)',
      [event.rows[0].id],
    );
    await client.query(
      "SELECT merchant.record_changes(jsonb_build_array(jsonb_build_object('entity','order','entity_key',$1::text,'version',$2::bigint,'op','upsert')))",
      [orderId, order.rows[0].version],
    );
  }

  async start(
    actor: Actor,
    orderId: string,
    key: string,
    expectedVersion: string,
  ) {
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ orderId, expectedVersion }))
      .digest('hex');
    const client = await this.db().connect();
    let attemptId: string;
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
        [`${actor.accountId}:${action}:${key}`],
      );
      await authorize(client, actor);
      const saved = await client.query(
        'SELECT fingerprint,outcome,result_ref,result_body FROM merchant.operation_keys WHERE actor_id=$1 AND action=$2 AND key=$3',
        [actor.accountId, action, key],
      );
      if (saved.rowCount) {
        const prior = saved.rows[0];
        if (prior.fingerprint !== fingerprint)
          checkoutError('IDEMPOTENCY_CONFLICT', 409);
        if (prior.outcome !== 'SUCCESS')
          throw new HttpException(
            prior.result_body.response,
            prior.result_body.status,
          );
        await this.order(client, actor, orderId);
        attemptId = prior.result_ref;
      } else {
        await client.query('SAVEPOINT payment_start');
        try {
          const order = await this.order(client, actor, orderId);
          if (order.version !== expectedVersion) checkoutError('CONFLICT', 409);
          if (order.payment_status !== 'UNPAID')
            checkoutError('ALREADY_PAID', 409);
          if (!order.before_deadline) checkoutError('EXPIRED', 409);
          if (
            order.status !== 'AWAITING_PAYMENT' ||
            order.payment_method !== 'ONLINE_MOCK' ||
            order.currency !== 'VND' ||
            order.total_vnd !== order.amount_vnd ||
            BigInt(order.total_vnd) <= 0n
          )
            checkoutError('INVALID_TRANSITION', 409);
          const blocked = await client.query(
            `SELECT 1 WHERE EXISTS (SELECT 1 FROM merchant.payment_attempts WHERE obligation_id=$1 AND status NOT IN ('FAILED','CANCELLED')) OR EXISTS (SELECT 1 FROM merchant.payment_ingress WHERE obligation_id=$1) OR EXISTS (SELECT 1 FROM merchant.receipts WHERE obligation_id=$1)`,
            [order.obligation_id],
          );
          if (blocked.rowCount) checkoutError('PAYMENT_PENDING', 409);
          attemptId = randomUUID();
          await client.query(
            'INSERT INTO merchant.payment_attempts (id,obligation_id,attempt_ref,idempotency_key) VALUES ($1,$2,$3,$4)',
            [attemptId, order.obligation_id, randomUUID(), randomUUID()],
          );
          await client.query(
            "INSERT INTO merchant.operation_keys (actor_id,action,key,fingerprint,outcome,result_ref) VALUES ($1,$2,$3,$4,'SUCCESS',$5)",
            [actor.accountId, action, key, fingerprint, attemptId],
          );
          await this.event(
            client,
            actor,
            orderId,
            attemptId,
            'PaymentAttemptStarted',
          );
        } catch (error) {
          if (
            !(error instanceof HttpException) ||
            error.getStatus() < 400 ||
            error.getStatus() >= 500
          )
            throw error;
          await client.query('ROLLBACK TO SAVEPOINT payment_start');
          await client.query(
            "INSERT INTO merchant.operation_keys (actor_id,action,key,fingerprint,outcome,result_ref,result_body) VALUES ($1,$2,$3,$4,'REJECTED',$5,$6::jsonb)",
            [
              actor.accountId,
              action,
              key,
              fingerprint,
              randomUUID(),
              JSON.stringify({
                status: error.getStatus(),
                response: error.getResponse(),
              }),
            ],
          );
          await client.query('COMMIT');
          throw error;
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return this.refresh(actor, orderId, attemptId!, true);
  }

  async status(actor: Actor, orderId: string) {
    return this.refresh(actor, orderId, undefined, false);
  }

  private async refresh(
    actor: Actor,
    orderId: string,
    selected: string | undefined,
    create: boolean,
  ) {
    const client = await this.db().connect();
    let order: Order, attempt: Attempt | undefined;
    let checkoutTrace: unknown;
    try {
      await client.query('BEGIN');
      await authorize(client, actor);
      order = await this.order(client, actor, orderId);
      if (create) {
        const placed = await client.query<{ traceparent: string | null }>(
          "SELECT traceparent FROM merchant.business_events WHERE order_id=$1 AND event_type='OrderPlaced' ORDER BY id LIMIT 1",
          [order.id],
        );
        checkoutTrace = placed.rows[0]?.traceparent;
      }
      const rows = await client.query<Attempt>(
        `SELECT * FROM merchant.payment_attempts WHERE obligation_id=$1 AND ($2::uuid IS NULL OR id=$2) ORDER BY created_at DESC,id DESC LIMIT 1`,
        [order.obligation_id, selected ?? null],
      );
      attempt = rows.rows[0];
      if (selected && !attempt) checkoutError('NOT_FOUND', 404);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    let checkoutUrl: string | undefined;
    if (
      attempt &&
      ['CREATED', 'PENDING', 'VERIFYING'].includes(attempt.status)
    ) {
      try {
        if (
          !this.reader ||
          !this.provider.authorizeWorker(
            `Bearer ${this.reader}`,
            'payment.transaction.read',
          )
        )
          throw new Error('provider reader unavailable');
        const found = await this.provider.getTransactionByAttempt(
          attempt.attempt_ref,
        );
        if (found && !this.matches(found, order, attempt))
          throw new Error('provider identity mismatch');
        if (found) await this.observe(actor, orderId, attempt.id, found);
        else if (!create || attempt.status !== 'CREATED')
          await this.unknown(actor, orderId, attempt.id);
        if (
          create &&
          order.before_deadline &&
          order.status === 'AWAITING_PAYMENT' &&
          order.payment_status === 'UNPAID' &&
          (!found || found.state === 'CREATED' || found.state === 'PENDING')
        ) {
          if (
            !this.writer ||
            !this.provider.authorizeWorker(
              `Bearer ${this.writer}`,
              'payment.session.write',
            )
          )
            throw new Error('provider writer unavailable');
          const linked = storedSpanContext(checkoutTrace);
          const session = await trace
            .getTracer('merchant-api')
            .startActiveSpan(
              'payment.attempt',
              { links: linked ? [{ context: linked }] : [] },
              ROOT_CONTEXT,
              async (span) => {
                try {
                  return await this.provider.createSession(
                    {
                      merchantId: this.merchantId,
                      orderRef: order.id,
                      attemptRef: attempt!.attempt_ref,
                      amount: order.amount_vnd,
                      currency: 'VND',
                      expiresAt: order.payment_deadline_utc,
                      returnDestination: 'PAYMENT_RESULT',
                    },
                    attempt!.idempotency_key,
                  );
                } finally {
                  span.end();
                }
              },
            );
          const verified = await this.provider.getTransactionByAttempt(
            attempt.attempt_ref,
          );
          if (
            !verified ||
            verified.transactionId !== session.transactionId ||
            !this.matches(verified, order, attempt)
          )
            throw new Error('provider identity mismatch');
          await this.observe(actor, orderId, attempt.id, verified);
          if (verified.state === 'CREATED' || verified.state === 'PENDING')
            checkoutUrl = session.sessionUrl;
        }
      } catch {
        await this.unknown(actor, orderId, attempt.id);
      }
    }
    const finalClient = await this.db().connect();
    try {
      await finalClient.query('BEGIN');
      await authorize(finalClient, actor);
      order = await this.order(finalClient, actor, orderId);
      const rows = await finalClient.query(
        'SELECT id,status FROM merchant.payment_attempts WHERE obligation_id=$1 AND ($2::uuid IS NULL OR id=$2) ORDER BY created_at DESC,id DESC LIMIT 1',
        [order.obligation_id, selected ?? null],
      );
      await finalClient.query('COMMIT');
      const current = rows.rows[0];
      return {
        orderId: order.id,
        orderStatus: order.status,
        paymentStatus: order.payment_status,
        paymentDeadline: order.payment_deadline_utc,
        ...(current
          ? {
              attempt: {
                id: current.id,
                status: current.status,
                ...(checkoutUrl &&
                ['PENDING', 'VERIFYING'].includes(current.status) &&
                order.before_deadline &&
                order.status === 'AWAITING_PAYMENT' &&
                order.payment_status === 'UNPAID'
                  ? { checkoutUrl }
                  : {}),
              },
            }
          : {}),
      };
    } catch (error) {
      await finalClient.query('ROLLBACK');
      throw error;
    } finally {
      finalClient.release();
    }
  }
  private matches(tx: Transaction, order: Order, attempt: Attempt): boolean {
    return (
      tx.merchantId === this.merchantId &&
      tx.orderRef === order.id &&
      tx.attemptRef === attempt.attempt_ref &&
      tx.amount === order.amount_vnd &&
      tx.currency === 'VND' &&
      tx.expiresAt === order.payment_deadline_utc &&
      (!attempt.provider_transaction_ref ||
        tx.transactionId === attempt.provider_transaction_ref)
    );
  }
  private async unknown(actor: Actor, orderId: string, attemptId: string) {
    await this.apply(actor, orderId, attemptId, 'VERIFYING', undefined, true);
  }
  private async observe(
    actor: Actor,
    orderId: string,
    attemptId: string,
    tx: Transaction,
  ) {
    const status =
      tx.state === 'FAILED' ||
      tx.state === 'CANCELLED' ||
      tx.state === 'EXPIRED'
        ? tx.receiptId
          ? 'VERIFYING'
          : tx.state
        : tx.state === 'SUCCEEDED'
          ? 'VERIFYING'
          : 'PENDING';
    await this.apply(actor, orderId, attemptId, status, tx.transactionId);
  }
  private async apply(
    actor: Actor,
    orderId: string,
    attemptId: string,
    status: string,
    providerRef?: string,
    unknown = false,
  ) {
    const client = await this.db().connect();
    let unknownTransition = false;
    try {
      await client.query('BEGIN');
      await authorize(client, actor);
      const order = await this.order(client, actor, orderId);
      const row = await client.query(
        `SELECT status,provider_transaction_ref,
        EXISTS (SELECT 1 FROM merchant.payment_ingress WHERE obligation_id=$2) OR EXISTS (SELECT 1 FROM merchant.receipts WHERE obligation_id=$2) AS has_evidence
        FROM merchant.payment_attempts WHERE id=$1 AND obligation_id=$2 FOR UPDATE`,
        [attemptId, order.obligation_id],
      );
      if (
        row.rowCount &&
        ['CREATED', 'PENDING', 'VERIFYING'].includes(row.rows[0].status) &&
        (!row.rows[0].provider_transaction_ref ||
          !providerRef ||
          row.rows[0].provider_transaction_ref === providerRef) &&
        !(row.rows[0].status === 'VERIFYING' && status === 'PENDING') &&
        !(
          row.rows[0].has_evidence &&
          ['FAILED', 'CANCELLED', 'EXPIRED'].includes(status)
        )
      ) {
        if (
          row.rows[0].status !== status ||
          (providerRef && !row.rows[0].provider_transaction_ref)
        ) {
          await client.query(
            'UPDATE merchant.payment_attempts SET status=$2,provider_transaction_ref=COALESCE(provider_transaction_ref,$3),version=version+1,updated_at=clock_timestamp() WHERE id=$1',
            [attemptId, status, providerRef ?? null],
          );
          await this.event(
            client,
            actor,
            orderId,
            attemptId,
            'PaymentAttemptOutcomeChanged',
          );
          unknownTransition = unknown && row.rows[0].status !== 'VERIFYING';
        }
      }
      await client.query('COMMIT');
      if (unknownTransition)
        paymentSignal('payment.outcome_unknown', order.id, attemptId);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

@Controller('api/v1/orders')
class PaymentAttemptsController {
  constructor(
    private readonly identity: IdentityAccess,
    private readonly service: PaymentAttemptsService,
  ) {}
  @Post(':id/payment-attempts')
  async start(
    @Headers('authorization') authorization: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Param('id') id: string,
    @Body() body: unknown,
    @Res({ passthrough: true })
    response: { set(headers: Record<string, string>): void },
  ) {
    response.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    });
    return this.service.start(
      await this.identity.authenticate(authorization),
      parseUuid(id),
      parseUuid(key),
      parseVersion(body),
    );
  }
  @Get(':id/payment-status')
  async status(
    @Headers('authorization') authorization: string | undefined,
    @Param('id') id: string,
    @Res({ passthrough: true })
    response: { set(headers: Record<string, string>): void },
  ) {
    response.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    });
    return this.service.status(
      await this.identity.authenticate(authorization),
      parseUuid(id),
    );
  }
}
@Module({
  imports: [IdentityModule, MockPaymentGatewayModule],
  controllers: [PaymentAttemptsController],
  providers: [PaymentAttemptsService],
  exports: [PaymentAttemptsService],
})
export class PaymentAttemptsModule {}
