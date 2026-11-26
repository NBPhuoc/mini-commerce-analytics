import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Module,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { auditEvents, categories, products } from '@mec/merchant-db/schema';
import { IdentityModule } from '../identity/identity.module.js';
import {
  CatalogCommands,
  catalogError as fail,
  catalogUuid as uuid,
} from './catalog-commands.js';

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

@Controller('api/v1/admin/categories')
class CategoryController {
  constructor(private readonly commands: CatalogCommands) {}
  @Get()
  async list(
    @Headers('authorization') auth: string | undefined,
    @Query('page') p?: string,
    @Query('pageSize') s?: string,
    @Query('status') status?: string,
  ) {
    await this.commands.requireActor(auth);
    const page = pageNumber(p, 1, Number.MAX_SAFE_INTEGER);
    const pageSize = pageNumber(s, 20, 100);
    const offset = (page - 1) * pageSize;
    if (
      !Number.isSafeInteger(offset) ||
      (status !== undefined && status !== 'ACTIVE' && status !== 'INACTIVE')
    )
      fail('INVALID_INPUT', 400);
    return this.commands.db().transaction(async (tx) => {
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
  @Post()
  async create(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Body() input: unknown,
    @Res({ passthrough: true }) response: { status(code: number): void },
  ) {
    const categoryName = name(object(input, ['name']).name);
    const output = await this.commands.run(
      auth,
      key,
      'catalog.category.create',
      { name: categoryName },
      async (tx, actorId) => {
        const [row] = await tx
          .insert(categories)
          .values({ name: categoryName })
          .returning();
        await tx.insert(auditEvents).values({
          actorId,
          action: 'catalog.category.create',
          entityType: 'category',
          entityId: row!.id,
          outcome: 'SUCCEEDED',
          correlationId: randomUUID(),
        });
        return {
          status: 201,
          body: present(row!),
          ref: row!.id,
          changes: [{ entity: 'category', id: row!.id, version: row!.version }],
        };
      },
    );
    response.status(output.result.status);
    return output.result.body;
  }
  @Patch(':categoryId')
  async rename(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Param('categoryId') rawId: string,
    @Body() input: unknown,
  ) {
    if (!uuid.test(rawId)) fail('INVALID_INPUT', 400);
    const id = rawId.toLowerCase();
    const value = object(input, ['name', 'expectedVersion']);
    const categoryName = name(value.name);
    const expectedVersion = value.expectedVersion;
    if (
      typeof expectedVersion !== 'string' ||
      !/^[1-9]\d{0,18}$/u.test(expectedVersion) ||
      BigInt(expectedVersion) > 9223372036854775807n
    )
      fail('INVALID_INPUT', 400);
    const { result } = await this.commands.run(
      auth,
      key,
      'catalog.category.update',
      { id, name: categoryName, expectedVersion },
      async (tx, actorId) => {
        const [current] = await tx
          .select()
          .from(categories)
          .where(eq(categories.id, id))
          .for('update');
        if (!current)
          return { status: 404, body: null, ref: id, error: 'NOT_FOUND' };
        if (current.version.toString() !== expectedVersion)
          return { status: 409, body: null, ref: id, error: 'CONFLICT' };
        const [row] = await tx
          .update(categories)
          .set({
            name: categoryName,
            version: sql`${categories.version} + 1`,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(categories.id, id))
          .returning();
        await tx.insert(auditEvents).values({
          actorId,
          action: 'catalog.category.update',
          entityType: 'category',
          entityId: id,
          outcome: 'SUCCEEDED',
          correlationId: randomUUID(),
        });
        return {
          status: 200,
          body: present(row!),
          ref: id,
          changes: [{ entity: 'category', id, version: row!.version }],
        };
      },
    );
    return result.body;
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
    const output = await this.commands.run(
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
        await tx.insert(auditEvents).values({
          actorId,
          action: 'catalog.category.activation',
          entityType: 'category',
          entityId: id,
          beforeState: JSON.stringify({ status: row.status }),
          afterState: JSON.stringify({ status }),
          outcome: 'SUCCEEDED',
          correlationId: randomUUID(),
        });
        return {
          status: 200,
          body: present(updated!),
          ref: id,
          changes: [{ entity: 'category', id, version: updated!.version }],
        };
      },
    );
    return output.result.body;
  }
}

@Module({
  imports: [IdentityModule],
  controllers: [CategoryController],
  providers: [CatalogCommands],
  exports: [CatalogCommands],
})
export class CatalogAdminModule {}
