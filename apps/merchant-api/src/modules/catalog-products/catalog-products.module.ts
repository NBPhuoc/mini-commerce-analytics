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
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  auditEvents,
  categories,
  productImages,
  products,
  skus,
} from '@mec/merchant-db/schema';
import { CatalogAdminModule } from '../catalog-admin/catalog-admin.module.js';
import {
  CatalogCommands,
  catalogError as fail,
  catalogUuid,
  type CatalogTransaction,
} from '../catalog-admin/catalog-commands.js';

const maxVersion = 9223372036854775807n;
function object(
  input: unknown,
  allowed: string[],
  required: string[],
): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    fail('INVALID_INPUT', 400);
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).some((key) => !allowed.includes(key)) ||
    required.some((key) => !Object.hasOwn(value, key))
  )
    fail('INVALID_INPUT', 400);
  return value;
}
function text(
  input: unknown,
  max: number,
  multiline = false,
  empty = false,
): string {
  if (typeof input !== 'string') fail('INVALID_INPUT', 400);
  const value = input.trim().normalize('NFC');
  if (
    (!empty && !value) ||
    [...value].length > max ||
    /[\p{Cc}\p{Cf}\p{Cs}]/u.test(
      multiline ? value.replace(/[\n\r\t]/gu, '') : value,
    )
  )
    fail('INVALID_INPUT', 400);
  return value;
}
function id(input: unknown): string {
  if (typeof input !== 'string' || !catalogUuid.test(input))
    fail('INVALID_INPUT', 400);
  return input.toLowerCase();
}
function version(input: unknown): string {
  if (
    typeof input !== 'string' ||
    !/^(0|[1-9]\d{0,18})$/u.test(input) ||
    BigInt(input) > maxVersion
  )
    fail('INVALID_INPUT', 400);
  return input;
}
function pageNumber(
  input: string | undefined,
  fallback: number,
  max: number,
): number {
  if (input === undefined) return fallback;
  if (typeof input !== 'string' || !/^[1-9]\d*$/u.test(input))
    fail('INVALID_INPUT', 400);
  const value = Number(input);
  if (!Number.isSafeInteger(value) || value > max) fail('INVALID_INPUT', 400);
  return value;
}
function productInput(input: unknown, update: boolean) {
  const value = object(
    input,
    ['name', 'description', 'categoryId', 'expectedVersion'],
    update ? ['name', 'categoryId', 'expectedVersion'] : ['name', 'categoryId'],
  );
  return {
    name: text(value.name, 200),
    ...(value.description === undefined && update
      ? {}
      : {
          description:
            value.description === undefined
              ? ''
              : text(value.description, 5000, true, true),
        }),
    categoryId: id(value.categoryId),
    ...(update || value.expectedVersion !== undefined
      ? { expectedVersion: version(value.expectedVersion) }
      : {}),
  };
}
type Product = typeof products.$inferSelect;
async function present(tx: CatalogTransaction, rows: Product[]) {
  if (!rows.length) return [];
  const ids = rows.map((row) => row.id);
  const variants = await tx
    .select()
    .from(skus)
    .where(inArray(skus.productId, ids))
    .orderBy(skus.id);
  const images = await tx
    .select()
    .from(productImages)
    .where(inArray(productImages.productId, ids))
    .orderBy(productImages.position, productImages.id);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    categoryId: row.categoryId,
    status: row.status,
    skus: variants
      .filter((sku) => sku.productId === row.id)
      .map((sku) => ({
        id: sku.id,
        productId: sku.productId,
        code: sku.code,
        attributes: Object.entries(sku.attributes)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, value]) => ({ name, value })),
        price: sku.priceVnd.toString(),
        status: sku.status,
        version: sku.version.toString(),
      })),
    images: images
      .filter((image) => image.productId === row.id)
      .map((image) => ({
        id: image.id,
        productId: image.productId,
        mediaType: image.contentType,
        position: image.position,
        url: `/api/v1/catalog/images/${image.id}`,
      })),
    version: row.version.toString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}
const rejected = (ref: string, error: string, status = 409) => ({
  ref,
  error,
  status,
  body: null,
});

@Controller('api/v1/admin/products')
class CatalogProductsController {
  constructor(private readonly commands: CatalogCommands) {}

  @Get()
  async list(
    @Headers('authorization') auth: string | undefined,
    @Query() query: Record<string, unknown>,
  ) {
    await this.commands.requireActor(auth);
    if (
      Object.keys(query).some(
        (key) =>
          !['q', 'categoryId', 'status', 'page', 'pageSize'].includes(key),
      )
    )
      fail('INVALID_INPUT', 400);
    const page = pageNumber(
      query.page as string | undefined,
      1,
      Number.MAX_SAFE_INTEGER,
    );
    const pageSize = pageNumber(query.pageSize as string | undefined, 20, 100);
    const offset = (page - 1) * pageSize;
    if (!Number.isSafeInteger(offset)) fail('INVALID_INPUT', 400);
    const categoryId =
      query.categoryId === undefined ? undefined : id(query.categoryId);
    const status = query.status;
    if (
      status !== undefined &&
      (typeof status !== 'string' ||
        !['DRAFT', 'ACTIVE', 'INACTIVE', 'ARCHIVED'].includes(status))
    )
      fail('INVALID_INPUT', 400);
    const q =
      query.q === undefined ? undefined : text(query.q, 200, false, true);
    const where = and(
      categoryId ? eq(products.categoryId, categoryId) : undefined,
      typeof status === 'string' ? eq(products.status, status) : undefined,
      q
        ? sql`lower(${products.name}) like lower(${`%${q.replace(/[\\%_]/gu, '\\$&')}%`}) escape '\\'`
        : undefined,
    );
    return this.commands.db().transaction(async (tx) => {
      await tx.execute(
        sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`,
      );
      const rows = await tx
        .select()
        .from(products)
        .where(where)
        .orderBy(products.createdAt, products.id)
        .limit(pageSize)
        .offset(offset);
      const [count] = await tx
        .select({ value: sql<number>`count(*)::int` })
        .from(products)
        .where(where);
      return {
        items: await present(tx, rows),
        page,
        pageSize,
        total: count!.value,
      };
    });
  }

  @Get(':productId')
  async detail(
    @Headers('authorization') auth: string | undefined,
    @Param('productId') rawId: string,
  ) {
    await this.commands.requireActor(auth);
    const productId = id(rawId);
    return this.commands.db().transaction(async (tx) => {
      await tx.execute(
        sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`,
      );
      const [row] = await tx
        .select()
        .from(products)
        .where(eq(products.id, productId));
      if (!row) fail('NOT_FOUND', 404);
      return (await present(tx, [row]))[0];
    });
  }

  @Post()
  async create(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: { status(code: number): void },
  ) {
    const input = productInput(body, false);
    const output = await this.commands.run(
      auth,
      key,
      'catalog.product.create',
      input,
      async (tx, actorId) => {
        const [category] = await tx
          .select()
          .from(categories)
          .where(eq(categories.id, input.categoryId))
          .for('update');
        if (!category) return rejected(input.categoryId, 'NOT_FOUND', 404);
        const [row] = await tx
          .insert(products)
          .values({
            name: input.name,
            description: input.description,
            categoryId: input.categoryId,
          })
          .returning();
        await tx
          .insert(auditEvents)
          .values({
            actorId,
            action: 'catalog.product.create',
            entityType: 'product',
            entityId: row!.id,
            outcome: 'SUCCEEDED',
            correlationId: randomUUID(),
            afterState: JSON.stringify({
              status: row!.status,
              categoryId: row!.categoryId,
            }),
          });
        return {
          status: 201,
          body: (await present(tx, [row!]))[0],
          ref: row!.id,
          changes: [{ entity: 'product', id: row!.id, version: row!.version }],
        };
      },
    );
    response.status(output.result.status);
    return output.result.body;
  }

  @Patch(':productId')
  async update(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Param('productId') rawId: string,
    @Body() body: unknown,
  ) {
    const productId = id(rawId);
    const input = productInput(body, true);
    return this.mutate(
      auth,
      key,
      'catalog.product.update',
      productId,
      input,
      input.categoryId,
      async (tx, row) => {
        if (row.status === 'ARCHIVED') return 'INVALID_TRANSITION';
        if (row.status === 'ACTIVE') {
          const [category] = await tx
            .select()
            .from(categories)
            .where(eq(categories.id, input.categoryId));
          if (!category || category.status !== 'ACTIVE')
            return 'INVALID_TRANSITION';
        }
        return {
          name: input.name,
          description: input.description,
          categoryId: input.categoryId,
        };
      },
    );
  }

  @Put(':productId/activation')
  @HttpCode(200)
  async activation(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Param('productId') rawId: string,
    @Body() body: unknown,
  ) {
    const productId = id(rawId);
    const value = object(
      body,
      ['status', 'expectedVersion'],
      ['status', 'expectedVersion'],
    );
    if (value.status !== 'ACTIVE' && value.status !== 'INACTIVE')
      fail('INVALID_INPUT', 400);
    const status = value.status;
    const input = { status, expectedVersion: version(value.expectedVersion) };
    return this.mutate(
      auth,
      key,
      'catalog.product.activation',
      productId,
      input,
      undefined,
      async (tx, row) => {
        if (
          row.status === 'ARCHIVED' ||
          (status === 'INACTIVE' && row.status === 'DRAFT')
        )
          return 'INVALID_TRANSITION';
        if (status === 'ACTIVE') {
          const [category] = await tx
            .select()
            .from(categories)
            .where(eq(categories.id, row.categoryId));
          const variants = await tx
            .select()
            .from(skus)
            .where(eq(skus.productId, productId))
            .orderBy(skus.id)
            .for('update');
          const [image] = await tx
            .select({ id: productImages.id })
            .from(productImages)
            .where(eq(productImages.productId, productId))
            .limit(1);
          if (
            !category ||
            category.status !== 'ACTIVE' ||
            !row.name.trim() ||
            !image ||
            !variants.some((sku) => sku.status === 'ACTIVE')
          )
            return 'INVALID_TRANSITION';
        }
        return { status };
      },
    );
  }

  @Post(':productId/archive')
  @HttpCode(200)
  async archive(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Param('productId') rawId: string,
    @Body() body: unknown,
  ) {
    const productId = id(rawId);
    const value = object(
      body,
      ['expectedVersion', 'reason'],
      ['expectedVersion', 'reason'],
    );
    const input = {
      expectedVersion: version(value.expectedVersion),
      reason: text(value.reason, 500),
    };
    return this.mutate(
      auth,
      key,
      'catalog.product.archive',
      productId,
      input,
      undefined,
      async (_tx, row) =>
        row.status === 'ARCHIVED'
          ? 'INVALID_TRANSITION'
          : { status: 'ARCHIVED' },
    );
  }

  private async mutate(
    auth: string | undefined,
    key: string | undefined,
    action: string,
    productId: string,
    input: { expectedVersion?: string },
    targetCategory: string | undefined,
    change: (
      tx: CatalogTransaction,
      row: Product,
    ) => Promise<
      | 'INVALID_TRANSITION'
      | Partial<Pick<Product, 'name' | 'description' | 'categoryId' | 'status'>>
    >,
  ) {
    const { result } = await this.commands.run(
      auth,
      key,
      action,
      { id: productId, ...input },
      async (tx, actorId) => {
        const [observed] = await tx
          .select({ categoryId: products.categoryId })
          .from(products)
          .where(eq(products.id, productId));
        if (!observed) return rejected(productId, 'NOT_FOUND', 404);
        const categoryIds = [
          ...new Set([
            observed.categoryId,
            ...(targetCategory ? [targetCategory] : []),
          ]),
        ].sort();
        const locked = await tx
          .select()
          .from(categories)
          .where(inArray(categories.id, categoryIds))
          .orderBy(categories.id)
          .for('update');
        const [row] = await tx
          .select()
          .from(products)
          .where(eq(products.id, productId))
          .for('update');
        if (!row) return rejected(productId, 'NOT_FOUND', 404);
        if (
          row.categoryId !== observed.categoryId ||
          row.version.toString() !== input.expectedVersion
        )
          return rejected(productId, 'CONFLICT');
        if (
          targetCategory &&
          !locked.some((category) => category.id === targetCategory)
        )
          return rejected(productId, 'NOT_FOUND', 404);
        const patch = await change(tx, row);
        if (typeof patch === 'string') return rejected(productId, patch);
        const [updated] = await tx
          .update(products)
          .set({
            ...patch,
            version: sql`${products.version} + 1`,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(products.id, productId))
          .returning();
        await tx
          .insert(auditEvents)
          .values({
            actorId,
            action,
            entityType: 'product',
            entityId: productId,
            outcome: 'SUCCEEDED',
            correlationId: randomUUID(),
            beforeState: JSON.stringify({
              status: row.status,
              categoryId: row.categoryId,
            }),
            afterState: JSON.stringify({
              status: updated!.status,
              categoryId: updated!.categoryId,
            }),
          });
        return {
          status: 200,
          body: (await present(tx, [updated!]))[0],
          ref: productId,
          changes: [
            { entity: 'product', id: productId, version: updated!.version },
          ],
        };
      },
    );
    return result.body;
  }
}

@Module({
  imports: [CatalogAdminModule],
  controllers: [CatalogProductsController],
})
export class CatalogProductsModule {}
