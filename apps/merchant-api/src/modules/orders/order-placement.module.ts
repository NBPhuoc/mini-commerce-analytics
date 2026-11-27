import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpException,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import pg, { type Pool, type PoolClient } from 'pg';
import { activeTraceparent } from '../../telemetry.js';
import {
  calculateCheckoutSnapshot,
  checkoutError,
} from '../checkout/checkout-snapshot.js';
import {
  IdentityAccess,
  type Actor,
} from '../identity/identity-access.service.js';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import { IdentityModule } from '../identity/identity.module.js';

const action = 'checkout.place';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
type Input = {
  quoteId: string;
  quoteVersion: string;
  confirmFingerprint: string;
  paymentMethod: 'ONLINE_MOCK';
};

function parseKey(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value))
    checkoutError('INVALID_INPUT', 400);
  return value;
}
function parseBody(value: unknown): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    checkoutError('INVALID_INPUT', 400);
  const body = value as Record<string, unknown>;
  if (
    Object.keys(body).some(
      (key) =>
        ![
          'quoteId',
          'quoteVersion',
          'confirmFingerprint',
          'paymentMethod',
        ].includes(key),
    ) ||
    typeof body.quoteId !== 'string' ||
    !uuid.test(body.quoteId) ||
    body.quoteVersion !== '1' ||
    typeof body.confirmFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(body.confirmFingerprint) ||
    (body.paymentMethod !== undefined && body.paymentMethod !== 'ONLINE_MOCK')
  )
    checkoutError('INVALID_INPUT', 400);
  return {
    quoteId: body.quoteId,
    quoteVersion: '1',
    confirmFingerprint: body.confirmFingerprint,
    paymentMethod: 'ONLINE_MOCK',
  };
}

// The creation result is reconstructed exclusively from immutable order fields.
export async function originalOrder(
  client: PoolClient,
  accountId: string,
  orderId: string,
) {
  const order = await client.query(
    `SELECT id, code, recipient, phone, locality, address_detail, order_note,
    subtotal_vnd::text, shipping_fee_vnd::text, total_vnd::text, created_at, payment_deadline
    FROM merchant.orders WHERE id=$1 AND account_id=$2`,
    [orderId, accountId],
  );
  if (!order.rowCount) checkoutError('NOT_FOUND', 404);
  const lines = await client.query(
    `SELECT sku_id, sku_code, product_name, quantity, unit_price_vnd::text, line_total_vnd::text
    FROM merchant.order_lines WHERE order_id=$1 ORDER BY sku_id`,
    [orderId],
  );
  const row = order.rows[0];
  return {
    id: row.id,
    orderCode: row.code,
    status: 'AWAITING_PAYMENT',
    paymentMethod: 'ONLINE_MOCK',
    paymentStatus: 'UNPAID',
    lines: lines.rows.map((line) => ({
      skuId: line.sku_id,
      skuCode: line.sku_code,
      productName: line.product_name,
      quantity: line.quantity,
      unitPrice: line.unit_price_vnd,
      lineTotal: line.line_total_vnd,
    })),
    subtotal: row.subtotal_vnd,
    shippingFee: row.shipping_fee_vnd,
    total: row.total_vnd,
    ...(row.order_note === null ? {} : { orderNote: row.order_note }),
    address: {
      recipientName: row.recipient,
      phone: row.phone,
      locality: row.locality,
      detail: row.address_detail,
    },
    createdAt: row.created_at.toISOString(),
    paymentDeadline: row.payment_deadline.toISOString(),
    version: '1',
  };
}

async function authorize(client: PoolClient, actor: Actor) {
  const account = await client.query(
    'SELECT status FROM merchant.accounts WHERE id=$1 FOR UPDATE',
    [actor.accountId],
  );
  const session = await client.query(
    'SELECT 1 FROM merchant.sessions WHERE id=$1 AND account_id=$2 AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR UPDATE',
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

class RolledBackPlacement extends Error {
  constructor(readonly original: unknown) {
    super('Placement transaction rolled back');
  }
}

@Injectable()
export class OrderPlacementService {
  constructor(@Inject(MERCHANT_POOL) private readonly pool: Pool | null) {}
  private db(): Pool {
    if (!this.pool) checkoutError('UNAVAILABLE', 503);
    return this.pool;
  }

  async place(actor: Actor, key: string, input: Input) {
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(input))
      .digest('hex');
    for (let retries = 0; ; retries++) {
      try {
        return await this.placeOnce(actor, key, input, fingerprint);
      } catch (error) {
        if (!(error instanceof RolledBackPlacement)) throw error;
        if (retries === 3) throw error.original;
        await delay(10 + Math.floor(Math.random() * 21));
      }
    }
  }

  private async placeOnce(
    actor: Actor,
    key: string,
    input: Input,
    fingerprint: string,
  ) {
    const client = await this.db().connect();
    let committed = false;
    let committing = false;
    let discard = false;
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`${actor.accountId}:${action}:${key}`],
      );
      await authorize(client, actor);
      const existing = await client.query(
        'SELECT fingerprint, outcome, result_ref, result_body FROM merchant.operation_keys WHERE actor_id=$1 AND action=$2 AND key=$3',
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
        const order = await originalOrder(
          client,
          actor.accountId,
          saved.result_ref,
        );
        committing = true;
        await client.query('COMMIT');
        committed = true;
        return { order, replay: true };
      }
      await client.query('SAVEPOINT placement');
      let orderId: string;
      try {
        const quote = await client.query(
          `SELECT id, cart_version::text, address_id, address_version::text, order_note, fingerprint
          FROM merchant.checkout_quotes WHERE id=$1 AND account_id=$2`,
          [input.quoteId, actor.accountId],
        );
        if (!quote.rowCount) checkoutError('NOT_FOUND', 404);
        const q = quote.rows[0];
        if (q.fingerprint !== input.confirmFingerprint)
          checkoutError('QUOTE_CHANGED', 409);
        const snapshot = await calculateCheckoutSnapshot(
          client,
          {
            accountId: actor.accountId,
            cartVersion: q.cart_version,
            addressId: q.address_id,
            addressVersion: q.address_version,
            orderNote: q.order_note,
          },
          { id: q.id, fingerprint: input.confirmFingerprint },
        );
        const used = await client.query(
          'SELECT 1 FROM merchant.orders WHERE quote_id=$1',
          [q.id],
        );
        if (used.rowCount) checkoutError('CONFLICT', 409);
        orderId = randomUUID();
        const correlation = randomUUID();
        const inserted = await client.query(
          `INSERT INTO merchant.orders (id,code,account_id,quote_id,recipient,phone,locality,address_detail,order_note,subtotal_vnd,shipping_fee_vnd,total_vnd,created_at,updated_at,payment_deadline)
          SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,t,t,t+interval '15 minutes' FROM (SELECT clock_timestamp() AS t) clock RETURNING payment_deadline,created_at`,
          [
            orderId,
            randomUUID(),
            actor.accountId,
            q.id,
            snapshot.address.recipientName,
            snapshot.address.phone,
            snapshot.address.locality,
            snapshot.address.detail,
            snapshot.orderNote,
            snapshot.subtotal,
            snapshot.shippingFee,
            snapshot.total,
          ],
        );
        const createdAt = inserted.rows[0].created_at;
        await client.query(
          'INSERT INTO merchant.payment_obligations (order_id,amount_vnd) VALUES ($1,$2)',
          [orderId, snapshot.total],
        );
        const changes: {
          entity: string;
          entity_key: string;
          version: number | string;
          op: string;
        }[] = [
          { entity: 'order', entity_key: orderId, version: 1, op: 'upsert' },
        ];
        for (const line of snapshot.lines) {
          const lineId = randomUUID(),
            reservationId = randomUUID(),
            movementId = randomUUID();
          await client.query(
            `INSERT INTO merchant.order_lines (id,order_id,sku_id,product_id,category_id,product_name,category_name,sku_code,attributes,quantity,unit_price_vnd,line_total_vnd) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12)`,
            [
              lineId,
              orderId,
              line.skuId,
              line.productId,
              line.categoryId,
              line.productName,
              line.categoryName,
              line.skuCode,
              JSON.stringify(line.attributes),
              line.quantity,
              line.unitPrice,
              line.lineTotal,
            ],
          );
          await client.query(
            'INSERT INTO merchant.reservations (id,order_line_id,quantity,expires_at) SELECT $1,$2,$3,payment_deadline FROM merchant.orders WHERE id=$4',
            [reservationId, lineId, line.quantity, orderId],
          );
          const balance = await client.query(
            'UPDATE merchant.inventory_balances SET reserved=reserved+$2,version=version+1,updated_at=clock_timestamp() WHERE sku_id=$1 AND physical-reserved >= $2 RETURNING physical,reserved,version::text',
            [line.skuId, line.quantity],
          );
          if (!balance.rowCount) checkoutError('OUT_OF_STOCK', 409);
          const b = balance.rows[0];
          await client.query(
            `INSERT INTO merchant.stock_movements (id,sku_id,effect_type,effect_ref,delta_physical,delta_reserved,physical_after,reserved_after,balance_version,actor_id,reason,correlation_id) VALUES ($1,$2,'RESERVE',$3,0,$4,$5,$6,$7,$8,'order placement',$9)`,
            [
              movementId,
              line.skuId,
              reservationId,
              line.quantity,
              b.physical,
              b.reserved,
              b.version,
              actor.accountId,
              correlation,
            ],
          );
          changes.push(
            {
              entity: 'order_line',
              entity_key: lineId,
              version: 1,
              op: 'upsert',
            },
            {
              entity: 'inventory_balance',
              entity_key: line.skuId,
              version: b.version,
              op: 'upsert',
            },
            {
              entity: 'stock_movement',
              entity_key: movementId,
              version: 1,
              op: 'upsert',
            },
          );
        }
        await client.query(
          'DELETE FROM merchant.cart_lines WHERE cart_id=$1 AND sku_id=ANY($2::uuid[])',
          [snapshot.cartId, snapshot.lines.map((line) => line.skuId)],
        );
        await client.query(
          'UPDATE merchant.carts SET version=version+1,updated_at=clock_timestamp() WHERE id=$1',
          [snapshot.cartId],
        );
        await client.query(
          "INSERT INTO merchant.audit_events (actor_id,action,entity_type,entity_id,outcome,correlation_id) VALUES ($1,$2,'order',$3,'SUCCESS',$4)",
          [actor.accountId, action, orderId, correlation],
        );
        const event = await client.query(
          "INSERT INTO merchant.business_events (event_type,event_version,order_id,aggregate_version,actor_id,occurred_at,correlation_id,traceparent) VALUES ('OrderPlaced',1,$1,1,$2,$3,$4,$5) RETURNING id",
          [
            orderId,
            actor.accountId,
            createdAt,
            correlation,
            activeTraceparent(),
          ],
        );
        await client.query(
          'INSERT INTO merchant.business_event_deliveries (event_id) VALUES ($1)',
          [event.rows[0].id],
        );
        await client.query(
          "INSERT INTO merchant.operation_keys (actor_id,action,key,fingerprint,outcome,result_ref) VALUES ($1,$2,$3,$4,'SUCCESS',$5)",
          [actor.accountId, action, key, fingerprint, orderId],
        );
        const order = await originalOrder(client, actor.accountId, orderId);
        await client.query(
          "SELECT merchant.record_changes((SELECT jsonb_agg(jsonb_set(e,'{version}',to_jsonb((e->>'version')::bigint))) FROM jsonb_array_elements($1::jsonb) e))",
          [JSON.stringify(changes)],
        );
        committing = true;
        await client.query('COMMIT');
        committed = true;
        return { order, replay: false };
      } catch (error) {
        if (!(error instanceof HttpException) || error.getStatus() >= 500)
          throw error;
        await client.query('ROLLBACK TO SAVEPOINT placement');
        const response = error.getResponse();
        const status = error.getStatus();
        const safeResponse =
          typeof response === 'object'
            ? (response as { code: string })
            : { code: 'CONFLICT' };
        const result = { response: safeResponse, status };
        await client.query(
          'INSERT INTO merchant.operation_keys (actor_id,action,key,fingerprint,outcome,result_ref,result_body) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
          [
            actor.accountId,
            action,
            key,
            fingerprint,
            safeResponse.code,
            randomUUID(),
            JSON.stringify(result),
          ],
        );
        committing = true;
        await client.query('COMMIT');
        committed = true;
        throw new HttpException(safeResponse, status);
      }
    } catch (error) {
      if (!committed) {
        try {
          await client.query('ROLLBACK');
        } catch {
          discard = true;
          throw error;
        }
        if (
          !committing &&
          error instanceof pg.DatabaseError &&
          (error.code === '40P01' || error.code === '40001')
        ) {
          throw new RolledBackPlacement(error);
        }
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async lookup(actor: Actor, key: string) {
    const client = await this.db().connect();
    try {
      await client.query('BEGIN');
      await authorize(client, actor);
      const result = await client.query(
        'SELECT outcome,result_ref,result_body FROM merchant.operation_keys WHERE actor_id=$1 AND action=$2 AND key=$3',
        [actor.accountId, action, key],
      );
      if (!result.rowCount) checkoutError('NOT_FOUND', 404);
      const saved = result.rows[0];
      if (saved.outcome !== 'SUCCESS')
        throw new HttpException(
          saved.result_body.response,
          saved.result_body.status,
        );
      const order = await originalOrder(
        client,
        actor.accountId,
        saved.result_ref,
      );
      await client.query('COMMIT');
      return { status: 'COMPLETED', order };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

@Controller('api/v1/orders')
class OrderPlacementController {
  constructor(
    private readonly identity: IdentityAccess,
    private readonly service: OrderPlacementService,
  ) {}
  @Post()
  @Header('Cache-Control', 'no-store')
  async place(
    @Headers('authorization') authorization: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: { status(code: number): void },
  ) {
    const actor = await this.identity.authenticate(authorization);
    const result = await this.service.place(
      actor,
      parseKey(key),
      parseBody(body),
    );
    response.status(result.replay ? 200 : 201);
    return result.order;
  }
  @Get('operations/:key')
  @Header('Cache-Control', 'no-store')
  async lookup(
    @Headers('authorization') authorization: string | undefined,
    @Param('key') key: string,
  ) {
    const actor = await this.identity.authenticate(authorization);
    return this.service.lookup(actor, parseKey(key));
  }
}

@Module({
  imports: [IdentityModule],
  controllers: [OrderPlacementController],
  providers: [OrderPlacementService],
  exports: [OrderPlacementService],
})
export class OrderPlacementModule {}
