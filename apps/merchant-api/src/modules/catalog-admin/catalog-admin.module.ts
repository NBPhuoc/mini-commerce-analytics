import { createHash, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Module,
  Param,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import {
  auditEvents,
  categories,
  operationKeys,
  products,
} from '@mec/merchant-db/schema';
import type { Pool } from 'pg';
import { IdentityAccess } from '../identity/identity-access.service.js';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import { IdentityModule } from '../identity/identity.module.js';

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
function fail(code: string, status: number): never {
  throw new HttpException(
    {
      code,
      message: 'Không thể thực hiện yêu cầu.',
      fieldErrors: [],
      correlationId: randomUUID(),
      retryable: false,
    },
    status,
  );
}
function object(input: unknown, fields: string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    fail('INVALID_INPUT', 400);
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).length !== fields.length ||
    fields.some((field) => !Object.hasOwn(value, field))
  )
    fail('INVALID_INPUT', 400);
  return value;
}
function name(input: unknown): string {
  if (typeof input !== 'string') fail('INVALID_INPUT', 400);
  const value = input.trim().normalize('NFC');
  if (!value || [...value].length > 120 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value))
    fail('INVALID_INPUT', 400);
  return value;
}
function pageNumber(
  input: string | undefined,
  fallback: number,
  max: number,
): number {
  if (input === undefined) return fallback;
  if (!/^[1-9]\d*$/u.test(input)) fail('INVALID_INPUT', 400);
  const value = Number(input);
  if (!Number.isSafeInteger(value) || value > max) fail('INVALID_INPUT', 400);
  return value;
}
function present(row: typeof categories.$inferSelect) {
  return {
    ...row,
    version: row.version.toString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
type Result = { status: number; body: unknown; ref: string; error?: string };

@Controller('api/v1/admin/categories')
class CategoryController {
  constructor(
    private readonly identity: IdentityAccess,
    @Inject(MERCHANT_POOL) private readonly pool: Pool | null,
  ) {}
  private async actor(auth: string | undefined) {
    const actor = await this.identity.authenticate(auth);
    if (!actor.roles.includes('ADMIN') && !actor.roles.includes('OPERATOR'))
      fail('FORBIDDEN', 403);
    return actor;
  }
  private db() {
    if (!this.pool) fail('UNAVAILABLE', 503);
    return drizzle(this.pool);
  }
  @Get()
  async list(
    @Headers('authorization') auth: string | undefined,
    @Query('page') p?: string,
    @Query('pageSize') s?: string,
    @Query('status') status?: string,
  ) {
    await this.actor(auth);
    const page = pageNumber(p, 1, Number.MAX_SAFE_INTEGER);
    const pageSize = pageNumber(s, 20, 100);
    const offset = (page - 1) * pageSize;
    if (
      !Number.isSafeInteger(offset) ||
      (status !== undefined && status !== 'ACTIVE' && status !== 'INACTIVE')
    )
      fail('INVALID_INPUT', 400);
    return this.db().transaction(async (tx) => {
      await tx.execute(
        sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`,
      );
      const where = status ? eq(categories.status, status) : undefined;
      const rows = await tx
        .select()
        .from(categories)
        .where(where)
        .orderBy(categories.createdAt, categories.id)
        .limit(pageSize)
        .offset(offset);
      const [count] = await tx
        .select({ value: sql<number>`count(*)::int` })
        .from(categories)
        .where(where);
      return { items: rows.map(present), page, pageSize, total: count!.value };
    });
  }
  private async command(
    auth: string | undefined,
    key: string | undefined,
    action: string,
    payload: Record<string, string>,
    perform: (
      tx: Parameters<
        Parameters<ReturnType<CategoryController['db']>['transaction']>[0]
      >[0],
      actorId: string,
    ) => Promise<Result>,
  ): Promise<{ result: Result; replay: boolean }> {
    const actor = await this.actor(auth);
    if (!key || !uuid.test(key)) fail('INVALID_INPUT', 400);
    key = key.toLowerCase();
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(payload))
      .digest('hex');
    const output = await this.db().transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${actor.accountId}:${action}:${key}`}, 0))`,
      );
      const [previous] = await tx
        .select()
        .from(operationKeys)
        .where(
          and(
            eq(operationKeys.actorId, actor.accountId),
            eq(operationKeys.action, action),
            eq(operationKeys.key, key),
          ),
        );
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          fail('IDEMPOTENCY_CONFLICT', 409);
        return { result: previous.resultBody as Result, replay: true };
      }
      const result = await perform(tx, actor.accountId);
      await tx
        .insert(operationKeys)
        .values({
          actorId: actor.accountId,
          action,
          key,
          fingerprint,
          outcome: result.error ?? 'SUCCESS',
          resultRef: result.ref,
          resultBody: result,
        });
      if (!result.error)
        await tx.execute(
          sql`SELECT merchant.record_changes(jsonb_build_array(jsonb_build_object('entity', 'category', 'entity_key', ${result.ref}::text, 'version', ${(result.body as { version: string }).version}::bigint, 'op', 'upsert')))`,
        );
      return { result, replay: false };
    });
    if (output.result.error) fail(output.result.error, output.result.status);
    return output;
  }
  @Post()
  async create(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Body() input: unknown,
    @Res({ passthrough: true }) response: { status(code: number): void },
  ) {
    const categoryName = name(object(input, ['name']).name);
    const output = await this.command(
      auth,
      key,
      'catalog.category.create',
      { name: categoryName },
      async (tx, actorId) => {
        const [row] = await tx
          .insert(categories)
          .values({ name: categoryName })
          .returning();
        await tx
          .insert(auditEvents)
          .values({
            actorId,
            action: 'catalog.category.create',
            entityType: 'category',
            entityId: row!.id,
            outcome: 'SUCCESS',
            correlationId: randomUUID(),
          });
        return { status: 201, body: present(row!), ref: row!.id };
      },
    );
    response.status(output.replay ? 200 : 201);
    return output.result.body;
  }
  @Put(':categoryId/activation')
  @HttpCode(200)
  async activate(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Param('categoryId') rawId: string,
    @Body() input: unknown,
  ) {
    if (!uuid.test(rawId)) fail('INVALID_INPUT', 400);
    const id = rawId.toLowerCase();
    const value = object(input, ['status', 'expectedVersion']);
    if (
      (value.status !== 'ACTIVE' && value.status !== 'INACTIVE') ||
      typeof value.expectedVersion !== 'string' ||
      !/^[1-9]\d*$/u.test(value.expectedVersion) ||
      BigInt(value.expectedVersion) > 9223372036854775807n
    )
      fail('INVALID_INPUT', 400);
    const status = value.status;
    const expectedVersion = value.expectedVersion;
    const output = await this.command(
      auth,
      key,
      'catalog.category.activation',
      { id, status, expectedVersion },
      async (tx, actorId) => {
        const [row] = await tx
          .select()
          .from(categories)
          .where(eq(categories.id, id))
          .for('update');
        if (!row)
          return { status: 404, body: null, ref: id, error: 'NOT_FOUND' };
        if (row.version.toString() !== expectedVersion)
          return { status: 409, body: null, ref: id, error: 'CONFLICT' };
        if (status === 'INACTIVE') {
          const active = await tx
            .select({ id: products.id })
            .from(products)
            .where(
              and(eq(products.categoryId, id), eq(products.status, 'ACTIVE')),
            )
            .limit(1);
          if (active.length)
            return {
              status: 409,
              body: null,
              ref: id,
              error: 'INVALID_TRANSITION',
            };
        }
        const [updated] = await tx
          .update(categories)
          .set({
            status,
            version: sql`${categories.version} + 1`,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(categories.id, id))
          .returning();
        await tx
          .insert(auditEvents)
          .values({
            actorId,
            action: 'catalog.category.activation',
            entityType: 'category',
            entityId: id,
            beforeState: JSON.stringify({ status: row.status }),
            afterState: JSON.stringify({ status }),
            outcome: 'SUCCESS',
            correlationId: randomUUID(),
          });
        return { status: 200, body: present(updated!), ref: id };
      },
    );
    return output.result.body;
  }
}

@Module({ imports: [IdentityModule], controllers: [CategoryController] })
export class CatalogAdminModule {}
