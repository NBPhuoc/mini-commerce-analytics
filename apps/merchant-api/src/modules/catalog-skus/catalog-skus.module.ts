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
} from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import {
  auditEvents,
  categories,
  inventoryBalances,
  products,
  skus,
} from '@mec/merchant-db/schema';
import {
  canonicalSkuAttributes,
  normalizeSkuCode,
  parseUnitPriceVnd,
} from '@mec/domain';
import { CatalogAdminModule } from '../catalog-admin/catalog-admin.module.js';
import {
  CatalogCommands,
  catalogError as fail,
  catalogUuid as uuid,
} from '../catalog-admin/catalog-commands.js';

type Attributes = Record<string, string>;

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

function expectedVersion(input: unknown): string {
  if (
    typeof input !== 'string' ||
    !/^[1-9]\d{0,18}$/u.test(input) ||
    BigInt(input) > 9223372036854775807n
  )
    fail('INVALID_INPUT', 400);
  return input;
}

function attributes(input: unknown): Attributes {
  if (!Array.isArray(input) || input.length > 10) fail('INVALID_INPUT', 400);
  const values: Record<string, string> = {};
  const names = new Set<string>();
  for (const pair of input) {
    const entry = object(pair, ['name', 'value']);
    if (typeof entry.name !== 'string' || typeof entry.value !== 'string')
      fail('INVALID_INPUT', 400);
    const canonical = canonicalSkuAttributes({ [entry.name]: entry.value });
    if (!canonical) fail('INVALID_INPUT', 400);
    const name = Object.keys(canonical)[0]!;
    if (names.has(name)) fail('INVALID_INPUT', 400);
    names.add(name);
    values[name] = canonical[name]!;
  }
  return canonicalSkuAttributes(values)!;
}

function skuInput(input: unknown, updating: boolean) {
  const fields = ['code', 'attributes', 'price', 'status'];
  if (updating) fields.push('expectedVersion');
  const value = object(input, fields);
  const code = normalizeSkuCode(value.code);
  const canonicalAttributes = attributes(value.attributes);
  const priceVnd = parseUnitPriceVnd(value.price);
  if (
    !code ||
    priceVnd === undefined ||
    (value.status !== 'ACTIVE' && value.status !== 'INACTIVE')
  )
    fail('INVALID_INPUT', 400);
  return {
    code,
    attributes: canonicalAttributes,
    priceVnd,
    status: value.status,
    expectedVersion: updating
      ? expectedVersion(value.expectedVersion)
      : undefined,
  };
}

function versionedReason(input: unknown) {
  const value = object(input, ['expectedVersion', 'reason']);
  const version = expectedVersion(value.expectedVersion);
  if (typeof value.reason !== 'string') fail('INVALID_INPUT', 400);
  const reason = value.reason.trim().normalize('NFC');
  if (
    !reason ||
    [...reason].length > 500 ||
    /[\p{Cc}\p{Cf}\p{Cs}]/u.test(reason)
  )
    fail('INVALID_INPUT', 400);
  return { expectedVersion: version, reason };
}

function present(row: typeof skus.$inferSelect) {
  return {
    id: row.id,
    productId: row.productId,
    code: row.code,
    attributes: Object.entries(row.attributes).map(([name, value]) => ({
      name,
      value,
    })),
    price: row.priceVnd.toString(),
    status: row.status,
    version: row.version.toString(),
  };
}

function uniqueSkuViolation(error: unknown): boolean {
  const cause = error instanceof Error && error.cause ? error.cause : error;
  if (!cause || typeof cause !== 'object') return false;
  const dbError = cause as { code?: string; constraint?: string };
  return (
    dbError.code === '23505' &&
    (dbError.constraint === 'skus_code_uidx' ||
      dbError.constraint === 'skus_product_attributes_uidx')
  );
}

async function lockProduct(
  tx: Parameters<
    Parameters<ReturnType<CatalogCommands['db']>['transaction']>[0]
  >[0],
  productId: string,
) {
  const [hint] = await tx
    .select({ categoryId: products.categoryId })
    .from(products)
    .where(eq(products.id, productId));
  if (!hint) return undefined;
  await tx
    .select({ id: categories.id })
    .from(categories)
    .where(eq(categories.id, hint.categoryId))
    .for('update');
  const [product] = await tx
    .select()
    .from(products)
    .where(
      and(eq(products.id, productId), eq(products.categoryId, hint.categoryId)),
    )
    .for('update');
  return product;
}

@Controller('api/v1/admin')
class CatalogSkusController {
  constructor(private readonly commands: CatalogCommands) {}

  @Post('products/:productId/skus')
  async create(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Param('productId') rawProductId: string,
    @Body() input: unknown,
  ) {
    if (!uuid.test(rawProductId)) fail('INVALID_INPUT', 400);
    const productId = rawProductId.toLowerCase();
    const value = skuInput(input, false);
    const payload = {
      productId,
      code: value.code,
      attributes: value.attributes,
      price: value.priceVnd.toString(),
      status: value.status,
    };
    const output = await this.commands.run(
      auth,
      key,
      'catalog.sku.create',
      payload,
      async (tx, actorId) => {
        const product = await lockProduct(tx, productId);
        if (!product)
          return {
            status: 404,
            body: null,
            ref: productId,
            error: 'NOT_FOUND',
          };
        if (product.status === 'ARCHIVED')
          return {
            status: 409,
            body: null,
            ref: productId,
            error: 'INVALID_TRANSITION',
          };
        await tx.execute(sql.raw('SAVEPOINT catalog_sku_write'));
        try {
          const [row] = await tx
            .insert(skus)
            .values({
              productId,
              code: value.code,
              attributes: value.attributes,
              priceVnd: value.priceVnd,
              status: value.status,
            })
            .returning();
          await tx.insert(inventoryBalances).values({ skuId: row!.id });
          await tx.execute(sql.raw('RELEASE SAVEPOINT catalog_sku_write'));
          await tx.insert(auditEvents).values({
            actorId,
            action: 'catalog.sku.create',
            entityType: 'sku',
            entityId: row!.id,
            afterState: JSON.stringify({
              code: row!.code,
              price: row!.priceVnd.toString(),
              status: row!.status,
              version: row!.version.toString(),
            }),
            outcome: 'SUCCEEDED',
            correlationId: randomUUID(),
          });
          return {
            status: 201,
            body: present(row!),
            ref: row!.id,
            changes: [
              { entity: 'sku' as const, id: row!.id, version: row!.version },
              {
                entity: 'inventory_balance' as const,
                id: row!.id,
                version: 1n,
              },
            ],
          };
        } catch (error) {
          if (!uniqueSkuViolation(error)) throw error;
          await tx.execute(sql.raw('ROLLBACK TO SAVEPOINT catalog_sku_write'));
          await tx.execute(sql.raw('RELEASE SAVEPOINT catalog_sku_write'));
          return {
            status: 409,
            body: null,
            ref: productId,
            error: 'CONFLICT',
          };
        }
      },
    );
    return output.result.body;
  }

  @Patch('skus/:skuId')
  async update(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Param('skuId') rawSkuId: string,
    @Body() input: unknown,
  ) {
    if (!uuid.test(rawSkuId)) fail('INVALID_INPUT', 400);
    const id = rawSkuId.toLowerCase();
    const value = skuInput(input, true);
    const payload = {
      id,
      code: value.code,
      attributes: value.attributes,
      price: value.priceVnd.toString(),
      status: value.status,
      expectedVersion: value.expectedVersion!,
    };
    const { result } = await this.commands.run(
      auth,
      key,
      'catalog.sku.update',
      payload,
      async (tx, actorId) => {
        const [hint] = await tx
          .select({ productId: skus.productId })
          .from(skus)
          .where(eq(skus.id, id));
        if (!hint)
          return { status: 404, body: null, ref: id, error: 'NOT_FOUND' };
        const product = await lockProduct(tx, hint.productId);
        if (!product)
          return { status: 404, body: null, ref: id, error: 'NOT_FOUND' };
        const [current] = await tx
          .select()
          .from(skus)
          .where(and(eq(skus.id, id), eq(skus.productId, product.id)))
          .for('update');
        if (!current)
          return { status: 404, body: null, ref: id, error: 'NOT_FOUND' };
        if (current.version.toString() !== value.expectedVersion)
          return { status: 409, body: null, ref: id, error: 'CONFLICT' };
        if (current.status === 'ARCHIVED' || product.status === 'ARCHIVED')
          return {
            status: 409,
            body: null,
            ref: id,
            error: 'INVALID_TRANSITION',
          };
        if (
          product.status === 'ACTIVE' &&
          current.status === 'ACTIVE' &&
          value.status !== 'ACTIVE'
        ) {
          const [count] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(skus)
            .where(
              and(
                eq(skus.productId, product.id),
                eq(skus.status, 'ACTIVE'),
                sql`${skus.id} <> ${id}::uuid`,
              ),
            );
          if (count!.count === 0)
            return {
              status: 409,
              body: null,
              ref: id,
              error: 'INVALID_TRANSITION',
            };
        }
        await tx.execute(sql.raw('SAVEPOINT catalog_sku_write'));
        try {
          const [row] = await tx
            .update(skus)
            .set({
              code: value.code,
              attributes: value.attributes,
              priceVnd: value.priceVnd,
              status: value.status,
              version: sql`${skus.version} + 1`,
              updatedAt: sql`clock_timestamp()`,
            })
            .where(eq(skus.id, id))
            .returning();
          await tx.execute(sql.raw('RELEASE SAVEPOINT catalog_sku_write'));
          await tx.insert(auditEvents).values({
            actorId,
            action: 'catalog.sku.update',
            entityType: 'sku',
            entityId: id,
            beforeState: JSON.stringify({
              code: current.code,
              price: current.priceVnd.toString(),
              status: current.status,
              version: current.version.toString(),
            }),
            afterState: JSON.stringify({
              code: row!.code,
              price: row!.priceVnd.toString(),
              status: row!.status,
              version: row!.version.toString(),
            }),
            outcome: 'SUCCEEDED',
            correlationId: randomUUID(),
          });
          return {
            status: 200,
            body: present(row!),
            ref: id,
            changes: [{ entity: 'sku' as const, id, version: row!.version }],
          };
        } catch (error) {
          if (!uniqueSkuViolation(error)) throw error;
          await tx.execute(sql.raw('ROLLBACK TO SAVEPOINT catalog_sku_write'));
          await tx.execute(sql.raw('RELEASE SAVEPOINT catalog_sku_write'));
          return { status: 409, body: null, ref: id, error: 'CONFLICT' };
        }
      },
    );
    return result.body;
  }

  @Post('skus/:skuId/archive')
  @HttpCode(200)
  async archive(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Param('skuId') rawSkuId: string,
    @Body() input: unknown,
  ) {
    if (!uuid.test(rawSkuId)) fail('INVALID_INPUT', 400);
    const id = rawSkuId.toLowerCase();
    const value = versionedReason(input);
    const { result } = await this.commands.run(
      auth,
      key,
      'catalog.sku.archive',
      { id, expectedVersion: value.expectedVersion, reason: value.reason },
      async (tx, actorId) => {
        const [hint] = await tx
          .select({ productId: skus.productId })
          .from(skus)
          .where(eq(skus.id, id));
        if (!hint)
          return { status: 404, body: null, ref: id, error: 'NOT_FOUND' };
        const product = await lockProduct(tx, hint.productId);
        if (!product)
          return { status: 404, body: null, ref: id, error: 'NOT_FOUND' };
        const [current] = await tx
          .select()
          .from(skus)
          .where(and(eq(skus.id, id), eq(skus.productId, product.id)))
          .for('update');
        if (!current)
          return { status: 404, body: null, ref: id, error: 'NOT_FOUND' };
        if (current.version.toString() !== value.expectedVersion)
          return { status: 409, body: null, ref: id, error: 'CONFLICT' };
        if (current.status === 'ARCHIVED')
          return {
            status: 409,
            body: null,
            ref: id,
            error: 'INVALID_TRANSITION',
          };
        if (product.status === 'ACTIVE' && current.status === 'ACTIVE') {
          const [count] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(skus)
            .where(
              and(
                eq(skus.productId, product.id),
                eq(skus.status, 'ACTIVE'),
                sql`${skus.id} <> ${id}::uuid`,
              ),
            );
          if (count!.count === 0)
            return {
              status: 409,
              body: null,
              ref: id,
              error: 'INVALID_TRANSITION',
            };
        }
        const [row] = await tx
          .update(skus)
          .set({
            status: 'ARCHIVED',
            version: sql`${skus.version} + 1`,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(skus.id, id))
          .returning();
        await tx.insert(auditEvents).values({
          actorId,
          action: 'catalog.sku.archive',
          entityType: 'sku',
          entityId: id,
          beforeState: JSON.stringify({
            status: current.status,
            version: current.version.toString(),
          }),
          afterState: JSON.stringify({
            status: row!.status,
            version: row!.version.toString(),
          }),
          outcome: 'SUCCEEDED',
          correlationId: randomUUID(),
        });
        return {
          status: 200,
          body: present(row!),
          ref: id,
          changes: [{ entity: 'sku' as const, id, version: row!.version }],
        };
      },
    );
    return result.body;
  }
}

@Module({
  imports: [CatalogAdminModule],
  controllers: [CatalogSkusController],
})
export class CatalogSkusModule {}
