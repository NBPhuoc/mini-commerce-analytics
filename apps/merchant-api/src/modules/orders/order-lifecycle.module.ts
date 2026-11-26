import { createHash, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { checkoutError } from '../checkout/checkout-snapshot.js';
import {
  IdentityAccess,
  type Actor,
} from '../identity/identity-access.service.js';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import { identityError } from '../identity/identity-error.js';
import { IdentityModule } from '../identity/identity.module.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const version = /^[1-9][0-9]{0,18}$/u;
const statuses = [
  'AWAITING_PAYMENT',
  'AWAITING_CONFIRMATION',
  'CONFIRMED',
  'PROCESSING',
  'IN_FULFILLMENT',
  'DELIVERY_EXCEPTION',
  'COMPLETED',
  'CANCELLED',
  'EXPIRED',
];
type CancelInput = { expectedVersion: string; reason: string | null };
type Change = {
  entity: string;
  entity_key: string;
  version: string | number;
  op: 'upsert';
};

function id(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value))
    checkoutError('INVALID_INPUT', 400);
  return value;
}
function cancelInput(value: unknown, admin: boolean): CancelInput {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    checkoutError('INVALID_INPUT', 400);
  const body = value as Record<string, unknown>;
  if (
    Object.keys(body).some(
      (key) => !['expectedVersion', 'reason'].includes(key),
    ) ||
    typeof body.expectedVersion !== 'string' ||
    !version.test(body.expectedVersion) ||
    BigInt(body.expectedVersion) > 9223372036854775807n
  )
    checkoutError('INVALID_INPUT', 400);
  let reason: string | null = null;
  if (body.reason !== undefined) {
    if (typeof body.reason !== 'string') checkoutError('INVALID_INPUT', 400);
    reason = body.reason.normalize('NFC').trim();
    if (
      !reason ||
      [...reason].length > 500 ||
      /[\u0000-\u001f\u007f-\u009f]/u.test(reason)
    )
      checkoutError('INVALID_INPUT', 400);
  }
  if (admin && !reason) checkoutError('INVALID_INPUT', 400);
  return { expectedVersion: body.expectedVersion, reason };
}
function pagination(query: Record<string, unknown>, ops: boolean) {
  if (
    Object.keys(query).some(
      (key) =>
        ![...(!ops ? [] : ['status', 'q']), 'page', 'pageSize'].includes(key),
    )
  )
    checkoutError('INVALID_INPUT', 400);
  const integer = (v: unknown, fallback: number, max: number) => {
    if (v === undefined) return fallback;
    if (typeof v !== 'string' || !/^[1-9][0-9]*$/u.test(v))
      checkoutError('INVALID_INPUT', 400);
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n > max)
      checkoutError('INVALID_INPUT', 400);
    return n;
  };
  const page = integer(query.page, 1, 21474836),
    pageSize = integer(query.pageSize, 20, 100);
  if (
    query.status !== undefined &&
    (typeof query.status !== 'string' || !statuses.includes(query.status))
  )
    checkoutError('INVALID_INPUT', 400);
  if (
    query.q !== undefined &&
    (typeof query.q !== 'string' ||
      [...query.q].length > 200 ||
      /[\u0000-\u001f\u007f-\u009f]/u.test(query.q))
  )
    checkoutError('INVALID_INPUT', 400);
  return {
    page,
    pageSize,
    status: query.status as string | undefined,
    q: (query.q as string | undefined)?.normalize('NFC').trim(),
  };
}
async function authorize(client: PoolClient, actor: Actor, roles: string[]) {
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
  const grant = await client.query(
    'SELECT 1 FROM merchant.account_roles WHERE account_id=$1 AND role_code=ANY($2::text[])',
    [actor.accountId, roles],
  );
  if (!grant.rowCount) checkoutError('FORBIDDEN', 403);
}

async function project(
  client: PoolClient,
  orderId: string,
  owner: string | null,
  throughVersion?: string,
) {
  const result = await client.query(
    `SELECT o.*, o.subtotal_vnd::text AS subtotal_text, o.shipping_fee_vnd::text AS fee_text, o.total_vnd::text AS total_text, o.version::text AS version_text, p.status AS payment_status FROM merchant.orders o JOIN merchant.payment_obligations p ON p.order_id=o.id WHERE o.id=$1 AND ($2::uuid IS NULL OR o.account_id=$2)`,
    [orderId, owner],
  );
  if (!result.rowCount) checkoutError('NOT_FOUND', 404);
  const row = result.rows[0];
  const lines = await client.query(
    'SELECT sku_id,sku_code,product_name,quantity,unit_price_vnd::text,line_total_vnd::text FROM merchant.order_lines WHERE order_id=$1 ORDER BY sku_id',
    [orderId],
  );
  const events = await client.query(
    'SELECT event_type,occurred_at,aggregate_version::text FROM merchant.business_events WHERE order_id=$1 AND ($2::bigint IS NULL OR aggregate_version <= $2::bigint) ORDER BY aggregate_version,id',
    [orderId, throughVersion ?? null],
  );
  return {
    id: row.id,
    orderCode: row.code,
    status: throughVersion ? 'CANCELLED' : row.status,
    paymentMethod: row.payment_method,
    paymentStatus: throughVersion ? 'UNPAID' : row.payment_status,
    lines: lines.rows.map((l) => ({
      skuId: l.sku_id,
      skuCode: l.sku_code,
      productName: l.product_name,
      quantity: l.quantity,
      unitPrice: l.unit_price_vnd,
      lineTotal: l.line_total_vnd,
    })),
    subtotal: row.subtotal_text,
    shippingFee: row.fee_text,
    total: row.total_text,
    ...(row.order_note === null ? {} : { orderNote: row.order_note }),
    address: {
      recipientName: row.recipient,
      phone: row.phone,
      locality: row.locality,
      detail: row.address_detail,
    },
    createdAt: row.created_at.toISOString(),
    paymentDeadline: row.payment_deadline.toISOString(),
    version: throughVersion ?? row.version_text,
    timeline: events.rows.map((e) => ({
      type: e.event_type,
      occurredAt: e.occurred_at.toISOString(),
      version: e.aggregate_version,
    })),
  };
}

// Caller holds the order and obligation locks. All ingress writers must lock the same order first.
async function release(
  client: PoolClient,
  order: { id: string; version: string },
  actorId: string | null,
  serviceId: string | null,
  movementActorId: string,
  reason: string | null,
  target: 'CANCELLED' | 'EXPIRED',
): Promise<Change[]> {
  const ingress = await client.query(
    `SELECT 1 FROM merchant.payment_ingress i JOIN merchant.payment_obligations p ON p.id=i.obligation_id
     WHERE p.order_id=$1 AND NOT EXISTS (
       SELECT 1 FROM merchant.receipts r WHERE r.ingress_id=i.id OR (
         r.provider_receipt_ref=i.provider_receipt_ref AND r.obligation_id=i.obligation_id
         AND r.amount_vnd=i.amount_vnd AND r.currency=i.currency AND r.provider_effective_at=i.provider_effective_at
       )
     ) LIMIT 1`,
    [order.id],
  );
  if (ingress.rowCount) checkoutError('PAYMENT_PENDING', 409);
  const reservations = await client.query(
    `SELECT r.id,r.quantity,r.status,l.sku_id,l.quantity AS line_quantity FROM merchant.reservations r JOIN merchant.order_lines l ON l.id=r.order_line_id WHERE l.order_id=$1 ORDER BY l.sku_id FOR UPDATE OF r`,
    [order.id],
  );
  const lineCount = await client.query(
    'SELECT count(*)::int AS n FROM merchant.order_lines WHERE order_id=$1',
    [order.id],
  );
  if (
    !reservations.rowCount ||
    reservations.rowCount !== lineCount.rows[0].n ||
    reservations.rows.some(
      (r) => r.status !== 'ACTIVE' || r.quantity !== r.line_quantity,
    )
  )
    checkoutError('INVALID_TRANSITION', 409);
  const skuIds = reservations.rows.map((r) => r.sku_id);
  const balances = await client.query(
    'SELECT sku_id FROM merchant.inventory_balances WHERE sku_id=ANY($1::uuid[]) ORDER BY sku_id FOR UPDATE',
    [skuIds],
  );
  if (balances.rowCount !== skuIds.length)
    checkoutError('INVALID_TRANSITION', 409);
  const correlation = randomUUID();
  const updated = await client.query(
    `UPDATE merchant.orders SET status=$2,version=version+1,updated_at=clock_timestamp(),cancelled_at=CASE WHEN $2='CANCELLED' THEN clock_timestamp() ELSE cancelled_at END,expired_at=CASE WHEN $2='EXPIRED' THEN clock_timestamp() ELSE expired_at END WHERE id=$1 RETURNING version::text,updated_at`,
    [order.id, target],
  );
  const changes: Change[] = [
    {
      entity: 'order',
      entity_key: order.id,
      version: updated.rows[0].version,
      op: 'upsert',
    },
  ];
  for (const r of reservations.rows) {
    await client.query(
      "UPDATE merchant.reservations SET status='RELEASED',version=version+1,updated_at=clock_timestamp() WHERE id=$1",
      [r.id],
    );
    const balance = await client.query(
      'UPDATE merchant.inventory_balances SET reserved=reserved-$2,version=version+1,updated_at=clock_timestamp() WHERE sku_id=$1 AND reserved >= $2 RETURNING physical,reserved,version::text',
      [r.sku_id, r.quantity],
    );
    if (!balance.rowCount) checkoutError('INVALID_TRANSITION', 409);
    const b = balance.rows[0],
      movement = randomUUID();
    await client.query(
      "INSERT INTO merchant.stock_movements (id,sku_id,effect_type,effect_ref,delta_physical,delta_reserved,physical_after,reserved_after,balance_version,actor_id,reason,correlation_id) VALUES ($1,$2,'RELEASE',$3,0,$4,$5,$6,$7,$8,$9,$10)",
      [
        movement,
        r.sku_id,
        r.id,
        -r.quantity,
        b.physical,
        b.reserved,
        b.version,
        movementActorId,
        target === 'EXPIRED' ? 'order expiry' : 'order cancellation',
        correlation,
      ],
    );
    changes.push(
      {
        entity: 'inventory_balance',
        entity_key: r.sku_id,
        version: b.version,
        op: 'upsert',
      },
      {
        entity: 'stock_movement',
        entity_key: movement,
        version: 1,
        op: 'upsert',
      },
    );
  }
  const action = target === 'EXPIRED' ? 'order.expire' : 'order.cancel';
  await client.query(
    "INSERT INTO merchant.audit_events (actor_id,service_id,action,entity_type,entity_id,outcome,reason,before_state,after_state,correlation_id) VALUES ($1,$2,$3,'order',$4,'SUCCESS',$5,$6,$7,$8)",
    [
      actorId,
      serviceId,
      action,
      order.id,
      reason,
      JSON.stringify({ status: 'AWAITING_PAYMENT', version: order.version }),
      JSON.stringify({ status: target, version: updated.rows[0].version }),
      correlation,
    ],
  );
  const event = await client.query(
    'INSERT INTO merchant.business_events (event_type,event_version,order_id,aggregate_version,actor_id,service_id,occurred_at,correlation_id) VALUES ($1,1,$2,$3,$4,$5,$6,$7) RETURNING id',
    [
      target === 'EXPIRED' ? 'OrderExpired' : 'OrderCancelled',
      order.id,
      updated.rows[0].version,
      actorId,
      serviceId,
      updated.rows[0].updated_at,
      correlation,
    ],
  );
  await client.query(
    'INSERT INTO merchant.business_event_deliveries (event_id) VALUES ($1)',
    [event.rows[0].id],
  );
  return changes;
}
async function journal(client: PoolClient, changes: Change[]) {
  await client.query(
    "SELECT merchant.record_changes((SELECT jsonb_agg(jsonb_set(e,'{version}',to_jsonb((e->>'version')::bigint))) FROM jsonb_array_elements($1::jsonb) e))",
    [JSON.stringify(changes)],
  );
}

@Injectable()
export class OrderLifecycleService {
  constructor(@Inject(MERCHANT_POOL) private readonly pool: Pool | null) {}
  private db(): Pool {
    if (!this.pool) checkoutError('UNAVAILABLE', 503);
    return this.pool;
  }
  async list(actor: Actor, query: Record<string, unknown>, ops: boolean) {
    const p = pagination(query, ops),
      client = await this.db().connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await authorize(
        client,
        actor,
        ops ? ['OPERATOR', 'ADMIN'] : ['CUSTOMER'],
      );
      const filters = [
        ops ? null : actor.accountId,
        p.status ?? null,
        p.q || null,
      ];
      const where =
        '($1::uuid IS NULL OR o.account_id=$1) AND ($2::text IS NULL OR o.status=$2) AND ($3::text IS NULL OR position(lower($3) in lower(o.code))>0)';
      const count = await client.query(
        `SELECT count(*)::int AS n FROM merchant.orders o WHERE ${where}`,
        filters,
      );
      const rows = await client.query(
        `SELECT o.id,o.code,o.status,o.payment_method,p.status AS payment_status,
          o.total_vnd::text,o.created_at,o.payment_deadline,o.version::text
          FROM merchant.orders o JOIN merchant.payment_obligations p ON p.order_id=o.id
          WHERE ${where} ORDER BY o.created_at DESC,o.id DESC LIMIT $4 OFFSET $5`,
        [...filters, p.pageSize, (p.page - 1) * p.pageSize],
      );
      const items = rows.rows.map((row) => ({
        id: row.id,
        orderCode: row.code,
        status: row.status,
        paymentMethod: row.payment_method,
        paymentStatus: row.payment_status,
        total: row.total_vnd,
        createdAt: row.created_at.toISOString(),
        paymentDeadline: row.payment_deadline.toISOString(),
        version: row.version,
      }));
      await client.query('COMMIT');
      return {
        items,
        page: p.page,
        pageSize: p.pageSize,
        total: count.rows[0].n,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  async detail(actor: Actor, orderId: string, ops: boolean) {
    id(orderId);
    const client = await this.db().connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await authorize(
        client,
        actor,
        ops ? ['OPERATOR', 'ADMIN'] : ['CUSTOMER'],
      );
      const order = await project(
        client,
        orderId,
        ops ? null : actor.accountId,
      );
      await client.query('COMMIT');
      return order;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  async cancel(
    actor: Actor,
    orderId: string,
    key: string,
    input: CancelInput,
    ops: boolean,
  ) {
    id(orderId);
    id(key);
    const action = ops ? 'order.cancelBeforeConfirmation' : 'order.cancelOwn';
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ orderId, ...input }))
      .digest('hex');
    const client = await this.db().connect();
    let committed = false;
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
        [`${actor.accountId}:${action}:${key}`],
      );
      await authorize(client, actor, ops ? ['ADMIN'] : ['CUSTOMER']);
      const existing = await client.query(
        'SELECT fingerprint,outcome,result_ref,result_body FROM merchant.operation_keys WHERE actor_id=$1 AND action=$2 AND key=$3',
        [actor.accountId, action, key],
      );
      if (existing.rowCount) {
        const saved = existing.rows[0];
        if (saved.fingerprint !== fingerprint)
          checkoutError('IDEMPOTENCY_CONFLICT', 409);
        if (saved.outcome !== 'SUCCESS')
          throw new HttpException(
            saved.result_body.response,
            saved.result_body.status,
          );
        const response = await project(
          client,
          saved.result_ref,
          ops ? null : actor.accountId,
          saved.result_body.version,
        );
        await client.query('COMMIT');
        committed = true;
        return response;
      }
      await client.query('SAVEPOINT command');
      try {
        const result = await client.query(
          'SELECT id,status,version::text FROM merchant.orders WHERE id=$1 AND ($2::uuid IS NULL OR account_id=$2) FOR UPDATE',
          [orderId, ops ? null : actor.accountId],
        );
        if (!result.rowCount) checkoutError('NOT_FOUND', 404);
        const order = result.rows[0];
        const obligation = await client.query(
          'SELECT status FROM merchant.payment_obligations WHERE order_id=$1 FOR UPDATE',
          [orderId],
        );
        if (
          !obligation.rowCount ||
          order.status !== 'AWAITING_PAYMENT' ||
          obligation.rows[0].status !== 'UNPAID'
        )
          checkoutError('INVALID_TRANSITION', 409);
        if (order.version !== input.expectedVersion)
          checkoutError('CONFLICT', 409);
        const deadline = await client.query(
          'SELECT payment_deadline <= clock_timestamp() AS due FROM merchant.orders WHERE id=$1',
          [orderId],
        );
        if (deadline.rows[0].due) {
          const changes = await release(
            client,
            order,
            null,
            'order-expiry',
            actor.accountId,
            null,
            'EXPIRED',
          );
          const error = identityError(
            409,
            'EXPIRED',
            'Không thể thực hiện yêu cầu.',
          );
          await client.query(
            'INSERT INTO merchant.operation_keys (actor_id,action,key,fingerprint,outcome,result_ref,result_body) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
            [
              actor.accountId,
              action,
              key,
              fingerprint,
              'EXPIRED',
              randomUUID(),
              JSON.stringify({ response: error.getResponse(), status: 409 }),
            ],
          );
          await journal(client, changes);
          await client.query('COMMIT');
          committed = true;
          throw error;
        }
        const changes = await release(
          client,
          order,
          actor.accountId,
          null,
          actor.accountId,
          input.reason,
          'CANCELLED',
        );
        const response = await project(
          client,
          orderId,
          ops ? null : actor.accountId,
        );
        await client.query(
          "INSERT INTO merchant.operation_keys (actor_id,action,key,fingerprint,outcome,result_ref,result_body) VALUES ($1,$2,$3,$4,'SUCCESS',$5,$6::jsonb)",
          [
            actor.accountId,
            action,
            key,
            fingerprint,
            orderId,
            JSON.stringify({ version: response.version }),
          ],
        );
        await journal(client, changes);
        await client.query('COMMIT');
        committed = true;
        return response;
      } catch (error) {
        if (
          committed ||
          !(error instanceof HttpException) ||
          error.getStatus() >= 500
        )
          throw error;
        const response = error.getResponse();
        if (
          !response ||
          typeof response !== 'object' ||
          !('code' in response) ||
          typeof response.code !== 'string' ||
          response.code === 'PAYMENT_PENDING'
        )
          throw error;
        await client.query('ROLLBACK TO SAVEPOINT command');
        const status = error.getStatus();
        await client.query(
          'INSERT INTO merchant.operation_keys (actor_id,action,key,fingerprint,outcome,result_ref,result_body) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
          [
            actor.accountId,
            action,
            key,
            fingerprint,
            response.code,
            randomUUID(),
            JSON.stringify({ response, status }),
          ],
        );
        await client.query('COMMIT');
        committed = true;
        throw error;
      }
    } finally {
      if (!committed) await client.query('ROLLBACK');
      client.release();
    }
  }
  // The trusted caller supplies the dedicated service account used by the stock ledger.
  async expire(
    orderId: string,
    serviceAccountId: string,
  ): Promise<'EXPIRED' | 'NOT_DUE' | 'TERMINAL'> {
    id(orderId);
    id(serviceAccountId);
    const client = await this.db().connect();
    try {
      await client.query('BEGIN');
      const account = await client.query(
        'SELECT id FROM merchant.accounts WHERE id=$1 FOR UPDATE',
        [serviceAccountId],
      );
      if (!account.rowCount) checkoutError('UNAVAILABLE', 503);
      const result = await client.query(
        'SELECT id,status,version::text FROM merchant.orders WHERE id=$1 FOR UPDATE',
        [orderId],
      );
      if (!result.rowCount) checkoutError('NOT_FOUND', 404);
      const order = result.rows[0];
      if (order.status !== 'AWAITING_PAYMENT') {
        await client.query('COMMIT');
        return 'TERMINAL';
      }
      const obligation = await client.query(
        'SELECT status FROM merchant.payment_obligations WHERE order_id=$1 FOR UPDATE',
        [orderId],
      );
      if (!obligation.rowCount || obligation.rows[0].status !== 'UNPAID')
        checkoutError('INVALID_TRANSITION', 409);
      const deadline = await client.query(
        'SELECT payment_deadline <= clock_timestamp() AS due FROM merchant.orders WHERE id=$1',
        [orderId],
      );
      if (!deadline.rows[0].due) {
        await client.query('COMMIT');
        return 'NOT_DUE';
      }
      const changes = await release(
        client,
        order,
        null,
        'order-expiry',
        serviceAccountId,
        null,
        'EXPIRED',
      );
      await journal(client, changes);
      await client.query('COMMIT');
      return 'EXPIRED';
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

@Controller('api/v1/orders')
class OwnedOrdersController {
  constructor(
    private readonly identity: IdentityAccess,
    private readonly service: OrderLifecycleService,
  ) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  async list(
    @Headers('authorization') auth: string | undefined,
    @Query() query: Record<string, unknown>,
  ) {
    return this.service.list(
      await this.identity.authenticate(auth),
      query,
      false,
    );
  }
  @Get(':orderId')
  @Header('Cache-Control', 'no-store')
  async detail(
    @Headers('authorization') auth: string | undefined,
    @Param('orderId') orderId: string,
  ) {
    return this.service.detail(
      await this.identity.authenticate(auth),
      orderId,
      false,
    );
  }
  @Post(':orderId/cancel')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async cancel(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string,
    @Param('orderId') orderId: string,
    @Body() body: unknown,
  ) {
    return this.service.cancel(
      await this.identity.authenticate(auth),
      orderId,
      key,
      cancelInput(body, false),
      false,
    );
  }
}
@Controller('api/v1/admin/orders')
class AdminOrdersController {
  constructor(
    private readonly identity: IdentityAccess,
    private readonly service: OrderLifecycleService,
  ) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  async list(
    @Headers('authorization') auth: string | undefined,
    @Query() query: Record<string, unknown>,
  ) {
    return this.service.list(
      await this.identity.authenticate(auth),
      query,
      true,
    );
  }
  @Get(':orderId')
  @Header('Cache-Control', 'no-store')
  async detail(
    @Headers('authorization') auth: string | undefined,
    @Param('orderId') orderId: string,
  ) {
    return this.service.detail(
      await this.identity.authenticate(auth),
      orderId,
      true,
    );
  }
  @Post(':orderId/actions/cancel')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async cancel(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string,
    @Param('orderId') orderId: string,
    @Body() body: unknown,
  ) {
    return this.service.cancel(
      await this.identity.authenticate(auth),
      orderId,
      key,
      cancelInput(body, true),
      true,
    );
  }
}
@Module({
  imports: [IdentityModule],
  controllers: [OwnedOrdersController, AdminOrdersController],
  providers: [OrderLifecycleService],
  exports: [OrderLifecycleService],
})
export class OrderLifecycleModule {}
