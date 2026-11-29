import { createHash, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Module,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { adjustInventory } from '@mec/domain';
import { containsSensitiveReasonContent } from '../sensitive-reason.js';
import { trace } from '@opentelemetry/api';
import type { Pool } from 'pg';
import {
  IdentityAccess,
  type Actor,
} from '../identity/identity-access.service.js';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import { IdentityModule } from '../identity/identity.module.js';

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const action = 'inventory.adjust';
const maxVersion = 9223372036854775807n;

type AdjustmentInput = {
  delta: number;
  reason: string;
  expectedVersion: string;
};
function error(
  code: string,
  status: number,
  correlationId: string = randomUUID(),
) {
  return {
    code,
    message: 'Không thể thực hiện yêu cầu.',
    fieldErrors: [],
    correlationId,
    retryable: status === 503,
  };
}
function fail(code: string, status: number): never {
  throw new HttpException(error(code, status), status);
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value))
    fail('INVALID_INPUT', 400);
  return value.toLowerCase();
}
function pagination(pageValue?: string, sizeValue?: string) {
  const parse = (value: string | undefined, fallback: number, max: number) => {
    if (value === undefined) return fallback;
    if (!/^[1-9]\d*$/u.test(value)) fail('INVALID_INPUT', 400);
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n > max) fail('INVALID_INPUT', 400);
    return n;
  };
  const page = parse(pageValue, 1, Number.MAX_SAFE_INTEGER);
  const pageSize = parse(sizeValue, 20, 100);
  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(offset)) fail('INVALID_INPUT', 400);
  return { page, pageSize, offset };
}
function input(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail('INVALID_INPUT', 400);
  const body = value as Record<string, unknown>;
  if (
    Object.keys(body).length !== 3 ||
    !['deltaPhysical', 'reason', 'expectedVersion'].every((k) =>
      Object.hasOwn(body, k),
    )
  )
    fail('INVALID_INPUT', 400);
  const delta = body.deltaPhysical;
  if (
    typeof delta !== 'number' ||
    !Number.isInteger(delta) ||
    delta === 0 ||
    Math.abs(delta) > 2147483647
  )
    fail('INVALID_INPUT', 400);
  if (typeof body.reason !== 'string') fail('INVALID_INPUT', 400);
  const reason = body.reason.trim().normalize('NFC');
  if (
    !reason ||
    [...reason].length > 500 ||
    /[\p{Cc}\p{Cf}]/u.test(reason) ||
    containsSensitiveReasonContent(reason)
  )
    fail('INVALID_INPUT', 400);
  if (
    typeof body.expectedVersion !== 'string' ||
    !/^[1-9]\d{0,18}$/u.test(body.expectedVersion) ||
    BigInt(body.expectedVersion) > maxVersion
  )
    fail('INVALID_INPUT', 400);
  return { delta, reason, expectedVersion: body.expectedVersion };
}
type BalanceRow = {
  sku_id: string;
  code: string;
  product_id: string;
  physical: number;
  reserved: number;
  version: string;
  threshold: number;
};
function balance(row: BalanceRow) {
  const available = row.physical - row.reserved;
  return {
    skuId: row.sku_id,
    skuCode: row.code,
    productId: row.product_id,
    physical: row.physical,
    reserved: row.reserved,
    available,
    lowStockThreshold: row.threshold,
    lowStock: available <= row.threshold,
    version: row.version,
  };
}
function movement(
  row: BalanceRow & {
    id: string;
    delta_physical: number;
    delta_reserved: number;
    effect_type: string;
    reason: string;
    actor_id: string;
    occurred_at: Date;
  },
) {
  return {
    id: row.id,
    skuId: row.sku_id,
    deltaPhysical: row.delta_physical,
    deltaReserved: row.delta_reserved,
    effectType: row.effect_type,
    reason: row.reason,
    actorId: row.actor_id,
    occurredAt: row.occurred_at.toISOString(),
    balanceAfter: balance(row),
  };
}
const balanceColumns =
  's.id AS sku_id, s.code, s.product_id, b.physical, b.reserved, b.version::text AS version, COALESCE(s.low_stock_threshold, 5) AS threshold';
const movementColumns =
  'm.id, m.sku_id, s.code, s.product_id, m.delta_physical, m.delta_reserved, m.effect_type, m.reason, m.actor_id, m.occurred_at, m.physical_after AS physical, m.reserved_after AS reserved, m.balance_version::text AS version, COALESCE(s.low_stock_threshold, 5) AS threshold';

class InventoryService {
  constructor(private readonly pool: Pool | null) {}
  private db(): Pool {
    if (!this.pool) fail('UNAVAILABLE', 503);
    return this.pool;
  }
  async list(
    page: number,
    pageSize: number,
    offset: number,
    q?: string,
    lowStock?: string,
  ) {
    if (
      q !== undefined &&
      (typeof q !== 'string' ||
        [...q].length > 200 ||
        /[\p{Cc}\p{Cf}]/u.test(q))
    )
      fail('INVALID_INPUT', 400);
    if (lowStock !== undefined && lowStock !== 'true' && lowStock !== 'false')
      fail('INVALID_INPUT', 400);
    const query =
      q
        ?.trim()
        .normalize('NFC')
        .replace(/[\\%_]/gu, '\\$&') ?? null;
    const client = await this.db().connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const where = `FROM merchant.inventory_balances b JOIN merchant.skus s ON s.id=b.sku_id JOIN merchant.products p ON p.id=s.product_id WHERE ($1::text IS NULL OR s.code ILIKE '%' || $1 || '%' OR p.name ILIKE '%' || $1 || '%') AND ($2::boolean IS NULL OR (b.physical-b.reserved <= COALESCE(s.low_stock_threshold,5))=$2)`;
      const args = [query, lowStock === undefined ? null : lowStock === 'true'];
      const count = await client.query(
        `SELECT count(*)::int AS total ${where}`,
        args,
      );
      const rows = await client.query<BalanceRow>(
        `SELECT ${balanceColumns} ${where} ORDER BY s.code, s.id LIMIT $3 OFFSET $4`,
        [...args, pageSize, offset],
      );
      await client.query('COMMIT');
      return {
        items: rows.rows.map(balance),
        page,
        pageSize,
        total: count.rows[0].total,
      };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
  async history(sku: string, page: number, pageSize: number, offset: number) {
    const client = await this.db().connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const exists = await client.query(
        'SELECT 1 FROM merchant.skus WHERE id=$1',
        [sku],
      );
      if (!exists.rowCount) fail('NOT_FOUND', 404);
      const count = await client.query(
        'SELECT count(*)::int AS total FROM merchant.stock_movements WHERE sku_id=$1',
        [sku],
      );
      const rows = await client.query(
        `SELECT ${movementColumns} FROM merchant.stock_movements m JOIN merchant.skus s ON s.id=m.sku_id WHERE m.sku_id=$1 ORDER BY m.occurred_at DESC, m.id DESC LIMIT $2 OFFSET $3`,
        [sku, pageSize, offset],
      );
      await client.query('COMMIT');
      return {
        items: rows.rows.map(movement),
        page,
        pageSize,
        total: count.rows[0].total,
      };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
  async adjust(
    actor: Actor,
    sku: string,
    key: string,
    payload: AdjustmentInput,
    correlation: string,
  ) {
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          sku,
          payload.delta,
          payload.reason,
          payload.expectedVersion,
        ]),
      )
      .digest('hex');
    const client = await this.db().connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`${actor.accountId}:${action}:${key}`],
      );
      // Account lock coordinates role/status writers; session lock coordinates logout/reset.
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
        fail('UNAUTHENTICATED', 401);
      const grant = await client.query(
        "SELECT 1 FROM merchant.account_roles WHERE account_id=$1 AND role_code IN ('ADMIN','OPERATOR')",
        [actor.accountId],
      );
      if (!grant.rowCount) fail('FORBIDDEN', 403);
      const existing = await client.query(
        'SELECT fingerprint, outcome, result_body FROM merchant.operation_keys WHERE actor_id=$1 AND action=$2 AND key=$3',
        [actor.accountId, action, key],
      );
      if (existing.rowCount) {
        if (existing.rows[0].fingerprint !== fingerprint)
          fail('IDEMPOTENCY_CONFLICT', 409);
        await client.query('COMMIT');
        const saved = existing.rows[0];
        if (saved.outcome !== 'SUCCESS')
          throw new HttpException(
            saved.result_body,
            saved.outcome === 'NOT_FOUND'
              ? 404
              : saved.outcome === 'INVALID_INPUT'
                ? 400
                : 409,
          );
        return saved.result_body;
      }
      // M3 must acquire SKU rows in UUID order, then balance rows in SKU UUID order.
      const skuRow = await client.query(
        'SELECT id FROM merchant.skus WHERE id=$1 FOR UPDATE',
        [sku],
      );
      const current = skuRow.rowCount
        ? await client.query<BalanceRow>(
            `SELECT ${balanceColumns} FROM merchant.inventory_balances b JOIN merchant.skus s ON s.id=b.sku_id WHERE b.sku_id=$1 FOR UPDATE OF b`,
            [sku],
          )
        : null;
      let journalVersion = '';
      let outcome = 'SUCCESS';
      let result: Record<string, unknown> = {};
      const ref = randomUUID();
      const before = current?.rows[0];
      if (!before) outcome = 'NOT_FOUND';
      else if (before.version !== payload.expectedVersion) outcome = 'CONFLICT';
      else {
        const next = adjustInventory(
          before.physical,
          before.reserved,
          payload.delta,
        );
        if ('error' in next) {
          if (next.error === 'INVENTORY_INVARIANT') {
            console.error(
              JSON.stringify({
                severity: 'ERROR',
                event: 'inventory.invariant_violation',
                sku_id: sku,
                correlation_id: correlation,
                trace_id: trace.getActiveSpan()?.spanContext().traceId,
              }),
            );
            throw new Error('inventory invariant violated');
          }
          outcome = next.error;
        } else {
          const updated = await client.query<BalanceRow>(
            `UPDATE merchant.inventory_balances b SET physical=$2, version=b.version+1, updated_at=clock_timestamp() FROM merchant.skus s WHERE b.sku_id=$1 AND s.id=b.sku_id RETURNING ${balanceColumns}`,
            [sku, next.physical],
          );
          const updatedBalance = updated.rows[0];
          if (!updatedBalance) throw new Error('inventory balance disappeared');
          journalVersion = updatedBalance.version;
          const inserted = await client.query(
            `INSERT INTO merchant.stock_movements (id,sku_id,effect_type,effect_ref,delta_physical,delta_reserved,physical_after,reserved_after,balance_version,actor_id,reason,correlation_id) VALUES ($1,$2,'ADJUSTMENT',$1,$3,0,$4,$5,$6::bigint,$7,$8,$9) RETURNING occurred_at`,
            [
              ref,
              sku,
              payload.delta,
              next.physical,
              next.reserved,
              updatedBalance.version,
              actor.accountId,
              payload.reason,
              correlation,
            ],
          );
          const after = balance(updatedBalance);
          result = {
            balance: after,
            movement: {
              id: ref,
              skuId: sku,
              deltaPhysical: payload.delta,
              deltaReserved: 0,
              effectType: 'ADJUSTMENT',
              reason: payload.reason,
              actorId: actor.accountId,
              occurredAt: inserted.rows[0].occurred_at.toISOString(),
              balanceAfter: after,
            },
          };
          await client.query(
            `INSERT INTO merchant.audit_events (actor_id,action,entity_type,entity_id,outcome,reason,before_state,after_state,correlation_id) VALUES ($1,$2,'inventory_balance',$3,'SUCCESS',$4,$5,$6,$7)`,
            [
              actor.accountId,
              action,
              sku,
              payload.reason,
              JSON.stringify({
                physical: before.physical,
                reserved: before.reserved,
                version: before.version,
              }),
              JSON.stringify({
                physical: next.physical,
                reserved: next.reserved,
                version: after.version,
              }),
              correlation,
            ],
          );
        }
      }
      if (outcome !== 'SUCCESS') {
        result = error(
          outcome,
          outcome === 'NOT_FOUND'
            ? 404
            : outcome === 'INVALID_INPUT'
              ? 400
              : 409,
          correlation,
        );
        await client.query(
          `INSERT INTO merchant.audit_events (actor_id,action,entity_type,entity_id,outcome,correlation_id) VALUES ($1,$2,'inventory_balance',$3,$4,$5)`,
          [actor.accountId, action, sku, outcome, correlation],
        );
      }
      await client.query(
        'INSERT INTO merchant.operation_keys (actor_id,action,key,fingerprint,outcome,result_ref,result_body) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
        [
          actor.accountId,
          action,
          key,
          fingerprint,
          outcome,
          ref,
          JSON.stringify(result),
        ],
      );
      if (outcome === 'SUCCESS') {
        await client.query(
          `SELECT merchant.record_changes(jsonb_build_array(jsonb_build_object('entity','inventory_balance','entity_key',$1::text,'version',$2::bigint,'op','upsert'),jsonb_build_object('entity','stock_movement','entity_key',$3::text,'version',1::bigint,'op','upsert')))`,
          [sku, journalVersion, ref],
        );
      }
      await client.query('COMMIT');
      if (outcome !== 'SUCCESS')
        throw new HttpException(
          result,
          outcome === 'NOT_FOUND'
            ? 404
            : outcome === 'INVALID_INPUT'
              ? 400
              : 409,
        );
      return result;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
}

@Controller('api/v1/admin/inventory')
class InventoryController {
  constructor(
    private readonly identity: IdentityAccess,
    private readonly service: InventoryService,
  ) {}
  private async authorize(auth?: string) {
    const actor = await this.identity.authenticate(auth);
    if (!actor.roles.includes('ADMIN') && !actor.roles.includes('OPERATOR'))
      fail('FORBIDDEN', 403);
    return actor;
  }
  @Get()
  async list(
    @Headers('authorization') auth: string | undefined,
    @Query('page') p?: string,
    @Query('pageSize') s?: string,
    @Query('q') q?: string,
    @Query('lowStock') low?: string,
  ) {
    await this.authorize(auth);
    const { page, pageSize, offset } = pagination(p, s);
    return this.service.list(page, pageSize, offset, q, low);
  }
  @Get(':skuId/movements')
  async history(
    @Headers('authorization') auth: string | undefined,
    @Param('skuId') sku: string,
    @Query('page') p?: string,
    @Query('pageSize') s?: string,
  ) {
    await this.authorize(auth);
    const { page, pageSize, offset } = pagination(p, s);
    return this.service.history(id(sku), page, pageSize, offset);
  }
  @Post(':skuId/adjustments')
  @HttpCode(200)
  async adjust(
    @Headers('authorization') auth: string | undefined,
    @Param('skuId') sku: string,
    @Headers('idempotency-key') key: string | undefined,
    @Headers('x-correlation-id') correlation: string | undefined,
    @Body() body: unknown,
  ) {
    const actor = await this.authorize(auth);
    return this.service.adjust(
      actor,
      id(sku),
      id(key),
      input(body),
      correlation && uuid.test(correlation)
        ? correlation.toLowerCase()
        : randomUUID(),
    );
  }
}
@Module({
  imports: [IdentityModule],
  controllers: [InventoryController],
  providers: [
    {
      provide: InventoryService,
      inject: [MERCHANT_POOL],
      useFactory: (pool: Pool | null) => new InventoryService(pool),
    },
  ],
})
export class InventoryModule {}
