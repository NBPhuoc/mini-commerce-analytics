import { createHash, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Headers,
  Get,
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

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const commands = {
  confirm: {
    action: 'order.confirm',
    orderFrom: 'AWAITING_CONFIRMATION',
    orderTo: 'CONFIRMED',
    shipmentFrom: 'NOT_PREPARED',
    shipmentTo: 'NOT_PREPARED',
    event: 'OrderConfirmed',
  },
  prepare: {
    action: 'shipment.prepare',
    orderFrom: 'CONFIRMED',
    orderTo: 'PROCESSING',
    shipmentFrom: 'NOT_PREPARED',
    shipmentTo: 'PREPARING',
    event: 'OrderProcessing',
  },
  pack: {
    action: 'shipment.pack',
    orderFrom: 'PROCESSING',
    orderTo: 'PROCESSING',
    shipmentFrom: 'PREPARING',
    shipmentTo: 'PACKED',
    event: 'ShipmentPacked',
  },
  handover: {
    action: 'shipment.handover',
    orderFrom: 'PROCESSING',
    orderTo: 'IN_FULFILLMENT',
    shipmentFrom: 'PACKED',
    shipmentTo: 'HANDED_OVER',
    event: 'ShipmentHandedOver',
  },
  deliver: {
    action: 'shipment.deliver',
    orderFrom: 'IN_FULFILLMENT',
    orderTo: 'COMPLETED',
    shipmentFrom: 'HANDED_OVER',
    shipmentTo: 'DELIVERED',
    event: 'OrderCompleted',
  },
  fail: {
    action: 'shipment.fail',
    orderFrom: 'IN_FULFILLMENT',
    orderTo: 'DELIVERY_EXCEPTION',
    shipmentFrom: 'HANDED_OVER',
    shipmentTo: 'FAILED',
    event: 'ShipmentFailed',
  },
  retry: {
    action: 'shipment.retry',
    orderFrom: 'DELIVERY_EXCEPTION',
    orderTo: 'IN_FULFILLMENT',
    shipmentFrom: 'FAILED',
    shipmentTo: 'HANDED_OVER',
    event: 'ShipmentRetried',
  },
  inspect: {
    action: 'return.inspect',
    orderFrom: 'DELIVERY_EXCEPTION',
    orderTo: 'DELIVERY_EXCEPTION',
    shipmentFrom: 'FAILED',
    shipmentTo: 'FAILED',
    event: 'ReturnInspected',
  },
  close: {
    action: 'return.close',
    orderFrom: 'DELIVERY_EXCEPTION',
    orderTo: 'CANCELLED',
    shipmentFrom: 'RETURN_RECEIVED',
    shipmentTo: 'RETURN_RECEIVED',
    event: 'OrderCancelled',
  },
} as const;
type Command = keyof typeof commands;
type Input = {
  expectedVersion: string;
  trackingRef: string | null;
  reason: string | null;
  lines: {
    orderLineId: string;
    sellableQuantity: number;
    unsellableQuantity: number;
    reason: string;
  }[];
};
type Change = {
  entity: string;
  entity_key: string;
  version: string | number;
  op: 'upsert';
};

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value))
    checkoutError('INVALID_INPUT', 400);
  return value;
}
function parseInput(value: unknown, command: Command): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    checkoutError('INVALID_INPUT', 400);
  const body = value as Record<string, unknown>;
  const allowed =
    command === 'handover'
      ? ['expectedVersion', 'trackingRef', 'reason']
      : command === 'inspect'
        ? ['expectedVersion', 'lines']
        : ['expectedVersion', 'reason'];
  if (
    Object.keys(body).some((key) => !allowed.includes(key)) ||
    typeof body.expectedVersion !== 'string' ||
    !/^[1-9][0-9]{0,18}$/u.test(body.expectedVersion) ||
    BigInt(body.expectedVersion) > 9223372036854775807n
  )
    checkoutError('INVALID_INPUT', 400);
  const text = (field: string, max: number): string | null => {
    if (body[field] === undefined) return null;
    if (typeof body[field] !== 'string') checkoutError('INVALID_INPUT', 400);
    const result = body[field].normalize('NFC').trim();
    if (!result || [...result].length > max || /[\p{Cc}\p{Cf}]/u.test(result))
      checkoutError('INVALID_INPUT', 400);
    return result;
  };
  const reason = text('reason', 500);
  if ((command === 'fail' || command === 'close') && !reason)
    checkoutError('INVALID_INPUT', 400);
  const lines: Input['lines'] = [];
  if (command === 'inspect') {
    if (
      !Array.isArray(body.lines) ||
      body.lines.length < 1 ||
      body.lines.length > 50
    )
      checkoutError('INVALID_INPUT', 400);
    for (const item of body.lines) {
      if (
        !item ||
        typeof item !== 'object' ||
        Array.isArray(item) ||
        Object.keys(item).some(
          (key) =>
            ![
              'orderLineId',
              'sellableQuantity',
              'unsellableQuantity',
              'reason',
            ].includes(key),
        )
      )
        checkoutError('INVALID_INPUT', 400);
      const orderLineId = identifier(item.orderLineId);
      const sellableQuantity = item.sellableQuantity;
      const unsellableQuantity = item.unsellableQuantity;
      if (
        !Number.isInteger(sellableQuantity) ||
        !Number.isInteger(unsellableQuantity) ||
        sellableQuantity < 0 ||
        unsellableQuantity < 0 ||
        sellableQuantity > 99 ||
        unsellableQuantity > 99 ||
        sellableQuantity + unsellableQuantity < 1 ||
        typeof item.reason !== 'string'
      )
        checkoutError('INVALID_INPUT', 400);
      const lineReason = item.reason.normalize('NFC').trim();
      if (
        !lineReason ||
        [...lineReason].length > 500 ||
        /[\p{Cc}\p{Cf}]/u.test(lineReason) ||
        lines.some((line) => line.orderLineId === orderLineId)
      )
        checkoutError('INVALID_INPUT', 400);
      lines.push({
        orderLineId,
        sellableQuantity,
        unsellableQuantity,
        reason: lineReason,
      });
    }
    lines.sort((a, b) => a.orderLineId.localeCompare(b.orderLineId));
  }
  return {
    expectedVersion: body.expectedVersion,
    trackingRef: text('trackingRef', 120),
    reason,
    lines,
  };
}

async function authorize(client: PoolClient, actor: Actor, adminOnly = false) {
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
    adminOnly
      ? "SELECT 1 FROM merchant.account_roles WHERE account_id=$1 AND role_code='ADMIN'"
      : "SELECT 1 FROM merchant.account_roles WHERE account_id=$1 AND role_code IN ('OPERATOR','ADMIN')",
    [actor.accountId],
  );
  if (!grant.rowCount) checkoutError('FORBIDDEN', 403);
}

// Reconstruct the response using immutable order data and the command's saved state/version.
async function response(
  client: PoolClient,
  orderId: string,
  status: string,
  version: string,
) {
  const result = await client.query(
    'SELECT *,subtotal_vnd::text AS subtotal_text,shipping_fee_vnd::text AS fee_text,total_vnd::text AS total_text FROM merchant.orders WHERE id=$1',
    [orderId],
  );
  const row = result.rows[0];
  const lines = await client.query(
    'SELECT sku_id,sku_code,product_name,quantity,unit_price_vnd::text,line_total_vnd::text FROM merchant.order_lines WHERE order_id=$1 ORDER BY sku_id',
    [orderId],
  );
  const events = await client.query(
    'SELECT event_type,occurred_at,aggregate_version::text FROM merchant.business_events WHERE order_id=$1 AND aggregate_version <= $2::bigint ORDER BY aggregate_version,id',
    [orderId, version],
  );
  return {
    id: row.id,
    orderCode: row.code,
    status,
    paymentMethod: row.payment_method,
    paymentStatus: 'SETTLED',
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
    version,
    timeline: events.rows.map((e) => ({
      type: e.event_type,
      occurredAt: e.occurred_at.toISOString(),
      version: e.aggregate_version,
    })),
  };
}

@Injectable()
export class FulfillmentService {
  constructor(@Inject(MERCHANT_POOL) private readonly pool: Pool | null) {}
  async readReturn(actor: Actor, orderId: string) {
    identifier(orderId);
    if (!this.pool) checkoutError('UNAVAILABLE', 503);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await authorize(client, actor);
      const order = await client.query(
        'SELECT o.status,o.version::text,s.id AS shipment_id,s.status AS shipment_status,s.handed_over_at,s.delivered_at FROM merchant.orders o LEFT JOIN merchant.shipments s ON s.order_id=o.id WHERE o.id=$1',
        [orderId],
      );
      if (!order.rowCount) checkoutError('NOT_FOUND', 404);
      const lines = await client.query(
        'SELECT l.id,l.sku_id,l.sku_code,l.product_name,r.quantity,COALESCE(sum(x.sellable_quantity),0)::int AS sellable,COALESCE(sum(x.unsellable_quantity),0)::int AS unsellable FROM merchant.order_lines l JOIN merchant.reservations r ON r.order_line_id=l.id LEFT JOIN merchant.return_inspections i ON i.shipment_id=$2 LEFT JOIN merchant.return_inspection_lines x ON x.inspection_id=i.id AND x.order_line_id=l.id WHERE l.order_id=$1 GROUP BY l.id,r.quantity ORDER BY l.sku_id',
        [orderId, order.rows[0].shipment_id],
      );
      const inspections = await client.query(
        'SELECT i.id,i.inspected_at,x.order_line_id,x.sellable_quantity,x.unsellable_quantity,x.reason FROM merchant.return_inspections i JOIN merchant.return_inspection_lines x ON x.inspection_id=i.id WHERE i.shipment_id=$1 ORDER BY i.inspected_at,i.id,x.order_line_id',
        [order.rows[0].shipment_id],
      );
      await client.query('COMMIT');
      const row = order.rows[0];
      return {
        orderId,
        status: row.status,
        version: row.version,
        shipment: row.shipment_id
          ? {
              id: row.shipment_id,
              status: row.shipment_status,
              handedOverAt: row.handed_over_at,
              deliveredAt: row.delivered_at,
            }
          : null,
        lines: lines.rows.map((l) => ({
          orderLineId: l.id,
          skuId: l.sku_id,
          skuCode: l.sku_code,
          productName: l.product_name,
          quantity: l.quantity,
          sellableQuantity: l.sellable,
          unsellableQuantity: l.unsellable,
        })),
        inspections: inspections.rows.map((i) => ({
          id: i.id,
          inspectedAt: i.inspected_at,
          orderLineId: i.order_line_id,
          sellableQuantity: i.sellable_quantity,
          unsellableQuantity: i.unsellable_quantity,
          reason: i.reason,
        })),
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  // One dispatcher owns operation identity and transaction ordering for future commands.
  async dispatch(
    actor: Actor,
    orderId: string,
    key: string,
    command: Command,
    input: Input,
  ) {
    identifier(orderId);
    identifier(key);
    if (!this.pool) checkoutError('UNAVAILABLE', 503);
    const spec = commands[command];
    const { lines, ...originalInput } = input;
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify(
          command === 'inspect'
            ? { orderId, ...originalInput, lines }
            : { orderId, ...originalInput },
        ),
      )
      .digest('hex');
    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
        [`${actor.accountId}:${spec.action}:${key}`],
      );
      await authorize(client, actor, command === 'close');
      const existing = await client.query(
        'SELECT fingerprint,outcome,result_ref,result_body FROM merchant.operation_keys WHERE actor_id=$1 AND action=$2 AND key=$3',
        [actor.accountId, spec.action, key],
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
        const result = await response(
          client,
          saved.result_ref,
          saved.result_body.orderStatus,
          saved.result_body.version,
        );
        await client.query('COMMIT');
        committed = true;
        return result;
      }
      await client.query('SAVEPOINT command');
      try {
        const orders = await client.query(
          'SELECT id,status,version::text FROM merchant.orders WHERE id=$1 FOR UPDATE',
          [orderId],
        );
        if (!orders.rowCount) checkoutError('NOT_FOUND', 404);
        const order = orders.rows[0];
        const obligations = await client.query(
          'SELECT id,status,settling_receipt_id FROM merchant.payment_obligations WHERE order_id=$1 FOR UPDATE',
          [orderId],
        );
        if (
          !obligations.rowCount ||
          obligations.rows[0].status !== 'SETTLED' ||
          !obligations.rows[0].settling_receipt_id
        )
          checkoutError('INVALID_TRANSITION', 409);
        if (command === 'close') {
          const receipt = await client.query(
            "SELECT id FROM merchant.receipts WHERE id=$1 AND obligation_id=$2 AND disposition='SETTLEMENT' AND confirmed_at IS NOT NULL",
            [obligations.rows[0].settling_receipt_id, obligations.rows[0].id],
          );
          if (!receipt.rowCount) checkoutError('INVALID_TRANSITION', 409);
        }
        if (order.version !== input.expectedVersion)
          checkoutError('CONFLICT', 409);
        if (order.status !== spec.orderFrom)
          checkoutError('INVALID_TRANSITION', 409);
        let shipments = await client.query(
          'SELECT id,status,version::text FROM merchant.shipments WHERE order_id=$1 FOR UPDATE',
          [orderId],
        );
        if (!shipments.rowCount && command === 'confirm')
          shipments = await client.query(
            "INSERT INTO merchant.shipments (order_id,status) VALUES ($1,'NOT_PREPARED') RETURNING id,status,version::text",
            [orderId],
          );
        if (
          !shipments.rowCount ||
          shipments.rows[0].status !== spec.shipmentFrom
        )
          checkoutError('INVALID_TRANSITION', 409);
        const shipment = shipments.rows[0];
        const reservations = await client.query(
          'SELECT r.id,r.order_line_id,r.quantity,r.status,l.sku_id,l.quantity AS line_quantity FROM merchant.reservations r JOIN merchant.order_lines l ON l.id=r.order_line_id WHERE l.order_id=$1 ORDER BY l.sku_id FOR UPDATE OF r',
          [orderId],
        );
        const count = await client.query(
          'SELECT count(*)::int AS n FROM merchant.order_lines WHERE order_id=$1',
          [orderId],
        );
        const reservationStatus = [
          'deliver',
          'fail',
          'retry',
          'inspect',
          'close',
        ].includes(command)
          ? 'CONSUMED'
          : 'ACTIVE';
        if (
          !reservations.rowCount ||
          reservations.rowCount !== count.rows[0].n ||
          reservations.rows.some(
            (r) =>
              r.status !== reservationStatus || r.quantity !== r.line_quantity,
          )
        )
          checkoutError('INVALID_TRANSITION', 409);
        if (command === 'handover') {
          const pending = await client.query(
            "SELECT id FROM merchant.cancellation_requests WHERE order_id=$1 AND status='PENDING' FOR UPDATE",
            [orderId],
          );
          if (pending.rowCount) checkoutError('INVALID_TRANSITION', 409);
          const balances = await client.query(
            'SELECT sku_id FROM merchant.inventory_balances WHERE sku_id=ANY($1::uuid[]) ORDER BY sku_id FOR UPDATE',
            [reservations.rows.map((r) => r.sku_id)],
          );
          if (balances.rowCount !== reservations.rowCount)
            checkoutError('INVALID_TRANSITION', 409);
        }
        if (command === 'retry') {
          const returned = await client.query(
            'SELECT 1 FROM merchant.return_inspections WHERE shipment_id=$1 LIMIT 1',
            [shipment.id],
          );
          if (returned.rowCount) checkoutError('INVALID_TRANSITION', 409);
        }
        if (command === 'inspect' || command === 'close') {
          const accounted = await client.query(
            'SELECT x.order_line_id,sum(x.sellable_quantity+x.unsellable_quantity)::int AS quantity FROM merchant.return_inspection_lines x JOIN merchant.return_inspections i ON i.id=x.inspection_id WHERE i.shipment_id=$1 GROUP BY x.order_line_id',
            [shipment.id],
          );
          const totals = new Map<string, number>(
            accounted.rows.map((r) => [r.order_line_id, r.quantity]),
          );
          if (command === 'inspect') {
            for (const line of input.lines) {
              const reservation = reservations.rows.find(
                (r) => r.order_line_id === line.orderLineId,
              );
              if (
                !reservation ||
                (totals.get(line.orderLineId) ?? 0) +
                  line.sellableQuantity +
                  line.unsellableQuantity >
                  reservation.quantity
              )
                checkoutError('INVALID_TRANSITION', 409);
            }
            const balances = await client.query(
              'SELECT sku_id FROM merchant.inventory_balances WHERE sku_id=ANY($1::uuid[]) ORDER BY sku_id FOR UPDATE',
              [
                reservations.rows
                  .filter((r) =>
                    input.lines.some(
                      (l) =>
                        l.orderLineId === r.order_line_id &&
                        l.sellableQuantity > 0,
                    ),
                  )
                  .map((r) => r.sku_id),
              ],
            );
            if (
              balances.rowCount !==
              input.lines.filter((l) => l.sellableQuantity > 0).length
            )
              checkoutError('INVALID_TRANSITION', 409);
          } else if (
            reservations.rows.some(
              (r) => (totals.get(r.order_line_id) ?? 0) !== r.quantity,
            )
          ) {
            checkoutError('INVALID_TRANSITION', 409);
          }
        }
        const correlation = randomUUID(),
          effect = randomUUID();
        // Capture after acquiring locks; transaction_timestamp() can predate a competing handover.
        const instant = (
          await client.query('SELECT clock_timestamp()::text AS instant')
        ).rows[0].instant;
        const updated = await client.query(
          "UPDATE merchant.orders SET status=$2,version=version+1,updated_at=$3::timestamptz,confirmed_at=CASE WHEN $2='CONFIRMED' THEN $3::timestamptz ELSE confirmed_at END,completed_at=CASE WHEN $2='COMPLETED' THEN $3::timestamptz ELSE completed_at END WHERE id=$1 RETURNING version::text",
          [orderId, spec.orderTo, instant],
        );
        const orderVersion = updated.rows[0].version;
        const changes: Change[] = [
          {
            entity: 'order',
            entity_key: orderId,
            version: orderVersion,
            op: 'upsert',
          },
        ];
        if (command !== 'confirm') {
          const changed = await client.query(
            "UPDATE merchant.shipments SET status=$2,tracking_ref=CASE WHEN $2='HANDED_OVER' THEN COALESCE($3,tracking_ref) ELSE tracking_ref END,handed_over_at=CASE WHEN $2='HANDED_OVER' THEN COALESCE(handed_over_at,$4::timestamptz) ELSE handed_over_at END,delivered_at=CASE WHEN $2='DELIVERED' THEN $4::timestamptz ELSE delivered_at END,version=version+1,updated_at=$4::timestamptz WHERE id=$1 RETURNING version::text",
            [shipment.id, spec.shipmentTo, input.trackingRef, instant],
          );
          shipment.version = changed.rows[0].version;
          await client.query(
            'INSERT INTO merchant.shipment_events (shipment_id,effect_ref,from_status,to_status,actor_id,reason,occurred_at) VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)',
            [
              shipment.id,
              effect,
              spec.shipmentFrom,
              spec.shipmentTo,
              actor.accountId,
              input.reason,
              instant,
            ],
          );
        }
        changes.push({
          entity: 'shipment',
          entity_key: shipment.id,
          version: shipment.version,
          op: 'upsert',
        });
        if (command === 'handover')
          for (const r of reservations.rows) {
            await client.query(
              "UPDATE merchant.reservations SET status='CONSUMED',version=version+1,updated_at=transaction_timestamp() WHERE id=$1",
              [r.id],
            );
            const balance = await client.query(
              'UPDATE merchant.inventory_balances SET physical=physical-$2,reserved=reserved-$2,version=version+1,updated_at=transaction_timestamp() WHERE sku_id=$1 AND physical >= $2 AND reserved >= $2 RETURNING physical,reserved,version::text',
              [r.sku_id, r.quantity],
            );
            if (!balance.rowCount) checkoutError('INVALID_TRANSITION', 409);
            const b = balance.rows[0],
              movement = randomUUID();
            await client.query(
              "INSERT INTO merchant.stock_movements (id,sku_id,effect_type,effect_ref,delta_physical,delta_reserved,physical_after,reserved_after,balance_version,actor_id,reason,correlation_id,occurred_at) VALUES ($1,$2,'CONSUME',$3,$4,$4,$5,$6,$7,$8,'order handover',$9,transaction_timestamp())",
              [
                movement,
                r.sku_id,
                r.id,
                -r.quantity,
                b.physical,
                b.reserved,
                b.version,
                actor.accountId,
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
        if (command === 'inspect') {
          const inspection = randomUUID();
          await client.query(
            'INSERT INTO merchant.return_inspections (id,shipment_id,effect_ref,actor_id,inspected_at) VALUES ($1,$2,$3,$4,$5::timestamptz)',
            [inspection, shipment.id, effect, actor.accountId, instant],
          );
          for (const line of input.lines) {
            const lineId = randomUUID();
            const reservation = reservations.rows.find(
              (r) => r.order_line_id === line.orderLineId,
            )!;
            await client.query(
              'INSERT INTO merchant.return_inspection_lines (id,inspection_id,order_line_id,sellable_quantity,unsellable_quantity,reason) VALUES ($1,$2,$3,$4,$5,$6)',
              [
                lineId,
                inspection,
                line.orderLineId,
                line.sellableQuantity,
                line.unsellableQuantity,
                line.reason,
              ],
            );
            if (line.sellableQuantity > 0) {
              const balance = await client.query(
                'UPDATE merchant.inventory_balances SET physical=physical+$2,version=version+1,updated_at=$3::timestamptz WHERE sku_id=$1 AND physical::bigint+$2 <= 2147483647 RETURNING physical,reserved,version::text',
                [reservation.sku_id, line.sellableQuantity, instant],
              );
              if (!balance.rowCount) checkoutError('INVALID_TRANSITION', 409);
              const b = balance.rows[0],
                movement = randomUUID();
              await client.query(
                "INSERT INTO merchant.stock_movements (id,sku_id,effect_type,effect_ref,delta_physical,delta_reserved,physical_after,reserved_after,balance_version,actor_id,reason,correlation_id,occurred_at) VALUES ($1,$2,'RETURN',$3,$4,0,$5,$6,$7,$8,$9,$10,$11::timestamptz)",
                [
                  movement,
                  reservation.sku_id,
                  lineId,
                  line.sellableQuantity,
                  b.physical,
                  b.reserved,
                  b.version,
                  actor.accountId,
                  line.reason,
                  correlation,
                  instant,
                ],
              );
              changes.push(
                {
                  entity: 'inventory_balance',
                  entity_key: reservation.sku_id,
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
          }
          const incomplete = await client.query(
            'SELECT 1 FROM merchant.reservations r JOIN merchant.order_lines l ON l.id=r.order_line_id WHERE l.order_id=$1 AND r.quantity <> COALESCE((SELECT sum(x.sellable_quantity+x.unsellable_quantity) FROM merchant.return_inspection_lines x JOIN merchant.return_inspections i ON i.id=x.inspection_id WHERE i.shipment_id=$2 AND x.order_line_id=l.id),0) LIMIT 1',
            [orderId, shipment.id],
          );
          if (!incomplete.rowCount) {
            const received = await client.query(
              "UPDATE merchant.shipments SET status='RETURN_RECEIVED',version=version+1,updated_at=$2::timestamptz WHERE id=$1 RETURNING version::text",
              [shipment.id, instant],
            );
            shipment.status = 'RETURN_RECEIVED';
            shipment.version = received.rows[0].version;
            changes.find((c) => c.entity === 'shipment')!.version =
              shipment.version;
            await client.query(
              "INSERT INTO merchant.shipment_events (shipment_id,effect_ref,from_status,to_status,actor_id,occurred_at) VALUES ($1,$2,'FAILED','RETURN_RECEIVED',$3,$4::timestamptz)",
              [shipment.id, randomUUID(), actor.accountId, instant],
            );
            const receivedEvent = await client.query(
              "INSERT INTO merchant.business_events (event_type,event_version,order_id,aggregate_version,payload,actor_id,occurred_at,correlation_id) VALUES ('ReturnReceived',1,$1,$2,$3::jsonb,$4,$5::timestamptz,$6) RETURNING id",
              [
                orderId,
                orderVersion,
                JSON.stringify({ shipmentId: shipment.id }),
                actor.accountId,
                instant,
                correlation,
              ],
            );
            await client.query(
              'INSERT INTO merchant.business_event_deliveries (event_id) VALUES ($1)',
              [receivedEvent.rows[0].id],
            );
          }
        }
        if (command === 'close') {
          const refund = await client.query(
            "INSERT INTO merchant.refund_obligations (receipt_id,amount_vnd,currency,reason_code) SELECT id,amount_vnd,currency,'FAILED_DELIVERY' FROM merchant.receipts WHERE id=$1 AND obligation_id=$2 AND disposition='SETTLEMENT' AND confirmed_at IS NOT NULL RETURNING id",
            [obligations.rows[0].settling_receipt_id, obligations.rows[0].id],
          );
          if (!refund.rowCount) checkoutError('INVALID_TRANSITION', 409);
          const refundEvent = await client.query(
            "INSERT INTO merchant.business_events (event_type,event_version,order_id,aggregate_version,payload,actor_id,occurred_at,correlation_id) VALUES ('RefundRequired',1,$1,$2,$3::jsonb,$4,$5::timestamptz,$6) RETURNING id",
            [
              orderId,
              orderVersion,
              JSON.stringify({ refundId: refund.rows[0].id }),
              actor.accountId,
              instant,
              correlation,
            ],
          );
          await client.query(
            'INSERT INTO merchant.business_event_deliveries (event_id) VALUES ($1)',
            [refundEvent.rows[0].id],
          );
        }
        await client.query(
          "INSERT INTO merchant.audit_events (actor_id,action,entity_type,entity_id,outcome,reason,before_state,after_state,correlation_id) VALUES ($1,$2,'order',$3,'SUCCESS',$4,$5,$6,$7)",
          [
            actor.accountId,
            spec.action,
            orderId,
            input.reason,
            JSON.stringify({
              status: order.status,
              version: order.version,
              shipmentStatus: spec.shipmentFrom,
            }),
            JSON.stringify({
              status: spec.orderTo,
              version: orderVersion,
              shipmentStatus:
                command === 'inspect' ? shipment.status : spec.shipmentTo,
            }),
            correlation,
          ],
        );
        const event = await client.query(
          'INSERT INTO merchant.business_events (event_type,event_version,order_id,aggregate_version,payload,actor_id,occurred_at,correlation_id) VALUES ($1,1,$2,$3,$4::jsonb,$5,$7::timestamptz,$6) RETURNING id',
          [
            spec.event,
            orderId,
            orderVersion,
            JSON.stringify({ shipmentId: shipment.id }),
            actor.accountId,
            correlation,
            instant,
          ],
        );
        await client.query(
          'INSERT INTO merchant.business_event_deliveries (event_id) VALUES ($1)',
          [event.rows[0].id],
        );
        const result = await response(
          client,
          orderId,
          spec.orderTo,
          orderVersion,
        );
        await client.query(
          "INSERT INTO merchant.operation_keys (actor_id,action,key,fingerprint,outcome,result_ref,result_body) VALUES ($1,$2,$3,$4,'SUCCESS',$5,$6::jsonb)",
          [
            actor.accountId,
            spec.action,
            key,
            fingerprint,
            orderId,
            JSON.stringify({
              orderStatus: spec.orderTo,
              version: orderVersion,
            }),
          ],
        );
        await client.query(
          "SELECT merchant.record_changes((SELECT jsonb_agg(jsonb_set(e,'{version}',to_jsonb((e->>'version')::bigint))) FROM jsonb_array_elements($1::jsonb) e))",
          [JSON.stringify(changes)],
        );
        await client.query('COMMIT');
        committed = true;
        return result;
      } catch (error) {
        if (!(error instanceof HttpException) || error.getStatus() >= 500)
          throw error;
        const body = error.getResponse();
        if (
          !body ||
          typeof body !== 'object' ||
          !('code' in body) ||
          typeof body.code !== 'string'
        )
          throw error;
        await client.query('ROLLBACK TO SAVEPOINT command');
        await client.query(
          'INSERT INTO merchant.operation_keys (actor_id,action,key,fingerprint,outcome,result_ref,result_body) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
          [
            actor.accountId,
            spec.action,
            key,
            fingerprint,
            body.code,
            randomUUID(),
            JSON.stringify({ response: body, status: error.getStatus() }),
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
}

@Controller('api/v1/admin/orders')
class FulfillmentController {
  constructor(
    private readonly identity: IdentityAccess,
    private readonly service: FulfillmentService,
  ) {}
  @Get(':orderId/return')
  async readReturn(
    @Headers('authorization') auth: string | undefined,
    @Param('orderId') orderId: string,
  ) {
    return this.service.readReturn(
      await this.identity.authenticate(auth),
      orderId,
    );
  }
  @Post(':orderId/actions/confirm')
  @HttpCode(200)
  async confirm(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string,
    @Param('orderId') orderId: string,
    @Body() body: unknown,
  ) {
    return this.execute(auth, key, orderId, 'confirm', body);
  }
  @Post(':orderId/actions/prepare')
  @HttpCode(200)
  async prepare(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string,
    @Param('orderId') orderId: string,
    @Body() body: unknown,
  ) {
    return this.execute(auth, key, orderId, 'prepare', body);
  }
  @Post(':orderId/actions/pack')
  @HttpCode(200)
  async pack(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string,
    @Param('orderId') orderId: string,
    @Body() body: unknown,
  ) {
    return this.execute(auth, key, orderId, 'pack', body);
  }
  @Post(':orderId/actions/handover')
  @HttpCode(200)
  async handover(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string,
    @Param('orderId') orderId: string,
    @Body() body: unknown,
  ) {
    return this.execute(auth, key, orderId, 'handover', body);
  }
  @Post(':orderId/actions/deliver')
  @HttpCode(200)
  async deliver(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string,
    @Param('orderId') orderId: string,
    @Body() body: unknown,
  ) {
    return this.execute(auth, key, orderId, 'deliver', body);
  }
  @Post(':orderId/actions/fail')
  @HttpCode(200)
  async fail(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string,
    @Param('orderId') orderId: string,
    @Body() body: unknown,
  ) {
    return this.execute(auth, key, orderId, 'fail', body);
  }
  @Post(':orderId/actions/retry')
  @HttpCode(200)
  async retry(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string,
    @Param('orderId') orderId: string,
    @Body() body: unknown,
  ) {
    return this.execute(auth, key, orderId, 'retry', body);
  }
  @Post(':orderId/actions/inspect')
  @HttpCode(200)
  async inspect(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string,
    @Param('orderId') orderId: string,
    @Body() body: unknown,
  ) {
    return this.execute(auth, key, orderId, 'inspect', body);
  }
  @Post(':orderId/actions/close')
  @HttpCode(200)
  async close(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string,
    @Param('orderId') orderId: string,
    @Body() body: unknown,
  ) {
    return this.execute(auth, key, orderId, 'close', body);
  }
  private async execute(
    auth: string | undefined,
    key: string,
    orderId: string,
    command: Command,
    body: unknown,
  ) {
    const actor = await this.identity.authenticate(auth);
    return this.service.dispatch(
      actor,
      orderId,
      key,
      command,
      parseInput(body, command),
    );
  }
}
@Module({
  imports: [IdentityModule],
  controllers: [FulfillmentController],
  providers: [FulfillmentService],
  exports: [FulfillmentService],
})
export class FulfillmentModule {}
