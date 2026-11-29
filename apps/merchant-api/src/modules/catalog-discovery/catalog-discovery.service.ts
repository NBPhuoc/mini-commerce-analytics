import { HttpException, Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import { MediaStorage, MediaStorageError } from '../catalog/media-storage.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEDIA_TYPES: Record<string, true> = {
  'image/jpeg': true,
  'image/png': true,
  'image/webp': true,
};

export const CATALOG_MEDIA_STORAGE = Symbol('CATALOG_DISCOVERY_MEDIA_STORAGE');
const UNAVAILABLE_MESSAGE = 'Sản phẩm hiện không khả dụng.';

const PRODUCT_QUERY_KEYS: Record<string, true> = {
  q: true,
  categoryId: true,
  minPrice: true,
  maxPrice: true,
  available: true,
  sort: true,
  page: true,
  pageSize: true,
};

type ProductQuery = {
  q?: unknown;
  categoryId?: unknown;
  minPrice?: unknown;
  maxPrice?: unknown;
  available?: unknown;
  sort?: unknown;
  page?: unknown;
  pageSize?: unknown;
};

type Filters = {
  q: string;
  categoryId?: string;
  minPrice?: string;
  maxPrice?: string;
  available?: boolean;
  sort: 'newest' | 'priceAsc' | 'priceDesc';
  page: number;
  pageSize: number;
};

function fail(code: string, status: number): never {
  throw new HttpException(
    {
      code,
      message: 'Không thể thực hiện yêu cầu.',
      fieldErrors: [],
      correlationId: crypto.randomUUID(),
      retryable: status >= 500,
    },
    status,
  );
}

function parsePage(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value))
    fail('INVALID_INPUT', 400);
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result > max) fail('INVALID_INPUT', 400);
  return result;
}

function parsePrice(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,9})$/.test(value))
    fail('INVALID_INPUT', 400);
  if (BigInt(value) > 1_000_000_000n) fail('INVALID_INPUT', 400);
  return value;
}

function filters(query: ProductQuery): Filters {
  const q = query.q === undefined ? '' : query.q;
  if (typeof q !== 'string') fail('INVALID_INPUT', 400);
  const normalized = q.trim().normalize('NFC');
  if ([...normalized].length > 200 || /[\p{Cc}\p{Cf}]/u.test(normalized))
    fail('INVALID_INPUT', 400);
  let categoryId: string | undefined;
  if (query.categoryId !== undefined) {
    if (typeof query.categoryId !== 'string' || !UUID.test(query.categoryId))
      fail('INVALID_INPUT', 400);
    categoryId = query.categoryId;
  }
  let available: boolean | undefined;
  if (query.available !== undefined) {
    if (query.available !== 'true' && query.available !== 'false')
      fail('INVALID_INPUT', 400);
    available = query.available === 'true';
  }
  const sort = query.sort === undefined ? 'newest' : query.sort;
  if (sort !== 'newest' && sort !== 'priceAsc' && sort !== 'priceDesc')
    fail('INVALID_INPUT', 400);
  const minPrice = parsePrice(query.minPrice);
  const maxPrice = parsePrice(query.maxPrice);
  if (
    minPrice !== undefined &&
    maxPrice !== undefined &&
    BigInt(minPrice) > BigInt(maxPrice)
  )
    fail('INVALID_INPUT', 400);
  return {
    q: normalized,
    categoryId,
    minPrice,
    maxPrice,
    available,
    sort,
    page: parsePage(query.page, 1, Number.MAX_SAFE_INTEGER),
    pageSize: parsePage(query.pageSize, 20, 100),
  };
}

function queryParts(value: Filters): {
  where: string;
  skuWhere: string;
  values: unknown[];
} {
  const values: unknown[] = [];
  const add = (expression: (slot: string) => string, input: unknown) => {
    values.push(input);
    return expression(`$${values.length}`);
  };
  const productConditions = ["p.status = 'ACTIVE'", "c.status = 'ACTIVE'"];
  if (value.q) {
    const search = value.q.toLocaleLowerCase('vi');
    productConditions.push(
      add(
        (slot) =>
          `(position(lower(normalize(${slot}, NFC)) in lower(normalize(p.name, NFC))) > 0 OR position(lower(normalize(${slot}, NFC)) in lower(normalize(p.description, NFC))) > 0)`,
        search,
      ),
    );
  }
  if (value.categoryId)
    productConditions.push(
      add((slot) => `p.category_id = ${slot}::uuid`, value.categoryId),
    );
  const skuConditions = ["s.status = 'ACTIVE'"];
  if (value.minPrice !== undefined)
    skuConditions.push(
      add((slot) => `s.price_vnd >= ${slot}::bigint`, value.minPrice),
    );
  if (value.maxPrice !== undefined)
    skuConditions.push(
      add((slot) => `s.price_vnd <= ${slot}::bigint`, value.maxPrice),
    );
  if (value.available !== undefined)
    skuConditions.push(
      add(
        (slot) => `(coalesce(b.physical - b.reserved, 0) > 0) = ${slot}`,
        value.available,
      ),
    );
  return {
    where: productConditions.join(' AND '),
    skuWhere: skuConditions.join(' AND '),
    values,
  };
}

function publicSku(row: Record<string, unknown>) {
  const attributes = row.attributes as Record<string, string>;
  const availableQuantity = Number(row.available_quantity);
  return {
    id: row.id,
    code: row.code,
    attributes: Object.entries(attributes).map(([name, value]) => ({
      name,
      value,
    })),
    price: String(row.price_vnd),
    availability: availableQuantity > 0 ? 'AVAILABLE' : 'OUT_OF_STOCK',
    availableQuantity,
  };
}

function publicImage(row: Record<string, unknown>) {
  return {
    id: row.id,
    productId: row.product_id,
    mediaType: row.content_type,
    position: row.position,
    url: `/api/v1/catalog/images/${row.id}`,
  };
}

@Injectable()
export class CatalogDiscoveryService {
  constructor(
    @Inject(MERCHANT_POOL) private readonly pool: Pool | null,
    @Inject(CATALOG_MEDIA_STORAGE) private readonly storage: MediaStorage,
  ) {}

  async categories(query: Record<string, unknown>) {
    if (Object.keys(query).some((key) => key !== 'page' && key !== 'pageSize'))
      fail('INVALID_INPUT', 400);
    const page = parsePage(query.page, 1, Number.MAX_SAFE_INTEGER);
    const pageSize = parsePage(query.pageSize, 20, 100);
    const client = await this.client();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const count = await client.query<{ total: string }>(
        "SELECT count(*)::text AS total FROM merchant.categories WHERE status = 'ACTIVE'",
      );
      const result = await client.query(
        `SELECT id, name, status, version::text AS version, created_at, updated_at
           FROM merchant.categories WHERE status = 'ACTIVE'
          ORDER BY created_at DESC, id ASC LIMIT $1 OFFSET $2`,
        [pageSize, (page - 1) * pageSize],
      );
      await client.query('COMMIT');
      return {
        items: result.rows.map((row) => ({
          id: row.id,
          name: row.name,
          status: row.status,
          version: row.version,
          createdAt: row.created_at.toISOString(),
          updatedAt: row.updated_at.toISOString(),
        })),
        page,
        pageSize,
        total: Number(count.rows[0]?.total ?? 0),
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async products(query: ProductQuery) {
    if (Object.keys(query).some((key) => !PRODUCT_QUERY_KEYS[key]))
      fail('INVALID_INPUT', 400);
    const value = filters(query);
    const conditions = queryParts(value);
    const client = await this.client();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const count = await client.query<{ total: string }>(
        `SELECT count(*)::text AS total
           FROM merchant.products p JOIN merchant.categories c ON c.id = p.category_id
          WHERE ${conditions.where}
            AND EXISTS (SELECT 1 FROM merchant.skus s
              LEFT JOIN merchant.inventory_balances b ON b.sku_id = s.id
              WHERE s.product_id = p.id AND ${conditions.skuWhere})`,
        conditions.values,
      );
      const order =
        value.sort === 'newest'
          ? 'p.created_at DESC, p.id ASC'
          : `price.minimum_price ${value.sort === 'priceAsc' ? 'ASC' : 'DESC'}, p.id ASC`;
      const result = await client.query(
        `WITH paged AS MATERIALIZED (
           SELECT p.id, p.name, p.category_id, p.created_at
             FROM merchant.products p JOIN merchant.categories c ON c.id = p.category_id
             ${
               value.sort === 'newest'
                 ? ''
                 : `CROSS JOIN LATERAL (
                      SELECT min(s.price_vnd) AS minimum_price
                        FROM merchant.skus s WHERE s.product_id = p.id AND s.status = 'ACTIVE'
                    ) price`
             }
            WHERE ${conditions.where}
              AND EXISTS (SELECT 1 FROM merchant.skus s
                LEFT JOIN merchant.inventory_balances b ON b.sku_id = s.id
                WHERE s.product_id = p.id AND ${conditions.skuWhere})
            ORDER BY ${order} LIMIT $${conditions.values.length + 1} OFFSET $${conditions.values.length + 2}
         )
         SELECT p.id, p.name, p.category_id, p.created_at,
                price.minimum_price::text AS minimum_price,
                price.maximum_price::text AS maximum_price,
                variants.items AS skus,
                images.items AS images
           FROM paged p
           CROSS JOIN LATERAL (
             SELECT min(s.price_vnd) AS minimum_price, max(s.price_vnd) AS maximum_price
               FROM merchant.skus s WHERE s.product_id = p.id AND s.status = 'ACTIVE'
           ) price
           CROSS JOIN LATERAL (
             SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', s.id, 'code', s.code, 'attributes', s.attributes,
               'price_vnd', s.price_vnd::text,
               'available_quantity', coalesce(b.physical - b.reserved, 0)
             ) ORDER BY s.id), '[]'::jsonb) AS items
               FROM merchant.skus s LEFT JOIN merchant.inventory_balances b ON b.sku_id = s.id
              WHERE s.product_id = p.id AND ${conditions.skuWhere}
           ) variants
           CROSS JOIN LATERAL (
             SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', i.id, 'product_id', i.product_id, 'content_type', i.content_type, 'position', i.position
             ) ORDER BY i.position, i.id), '[]'::jsonb) AS items
               FROM merchant.product_images i WHERE i.product_id = p.id
           ) images
          ORDER BY ${order}`,
        [
          ...conditions.values,
          value.pageSize,
          (value.page - 1) * value.pageSize,
        ],
      );
      await client.query('COMMIT');
      return {
        items: result.rows.map((row) => {
          const skus = row.skus as Record<string, unknown>[];
          const images = row.images as Record<string, unknown>[];
          return {
            id: row.id,
            name: row.name,
            categoryId: row.category_id,
            minimumPrice: row.minimum_price,
            maximumPrice: row.maximum_price,
            skus: skus.map(publicSku),
            images: images.map(publicImage),
            createdAt: row.created_at.toISOString(),
          };
        }),
        page: value.page,
        pageSize: value.pageSize,
        total: Number(count.rows[0]?.total ?? 0),
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async product(productId: string) {
    if (!UUID.test(productId)) fail('NOT_FOUND', 404);
    const pool = this.requirePool();
    const result = await pool.query(
      `SELECT p.id, p.name, p.description, p.category_id, p.status AS product_status,
              c.status AS category_status
         FROM merchant.products p JOIN merchant.categories c ON c.id = p.category_id
        WHERE p.id = $1`,
      [productId],
    );
    const row = result.rows[0];
    if (!row || row.product_status === 'DRAFT') fail('NOT_FOUND', 404);
    if (row.product_status !== 'ACTIVE' || row.category_status !== 'ACTIVE')
      return {
        availability: 'INACTIVE',
        id: row.id,
        message: UNAVAILABLE_MESSAGE,
      };
    const [skuResult, imageResult] = await Promise.all([
      pool.query(
        `SELECT s.id, s.code, s.attributes, s.price_vnd::text AS price_vnd,
                coalesce(b.physical - b.reserved, 0) AS available_quantity
           FROM merchant.skus s LEFT JOIN merchant.inventory_balances b ON b.sku_id = s.id
          WHERE s.product_id = $1 AND s.status = 'ACTIVE' ORDER BY s.id`,
        [productId],
      ),
      pool.query(
        `SELECT id, product_id, content_type, position FROM merchant.product_images
          WHERE product_id = $1 ORDER BY position, id`,
        [productId],
      ),
    ]);
    return {
      availability: 'ACTIVE',
      id: row.id,
      name: row.name,
      description: row.description,
      categoryId: row.category_id,
      skus: skuResult.rows.map(publicSku),
      images: imageResult.rows.map(publicImage),
    };
  }

  async image(
    imageId: string,
  ): Promise<{ bytes: Buffer; contentType: string }> {
    if (!UUID.test(imageId)) fail('NOT_FOUND', 404);
    const result = await this.requirePool().query(
      `SELECT i.product_id, i.id, i.object_key, i.content_type
         FROM merchant.product_images i
         JOIN merchant.products p ON p.id = i.product_id AND p.status = 'ACTIVE'
         JOIN merchant.categories c ON c.id = p.category_id AND c.status = 'ACTIVE'
        WHERE i.id = $1 AND i.object_key = p.id::text || '/' || i.id::text`,
      [imageId],
    );
    const row = result.rows[0];
    if (!row || !MEDIA_TYPES[row.content_type]) fail('NOT_FOUND', 404);
    let bytes: Buffer;
    try {
      bytes = await this.storage.read(row.product_id, row.id);
    } catch (error) {
      if (error instanceof MediaStorageError) fail('UNAVAILABLE', 503);
      throw error;
    }
    if (!this.hasExpectedMagic(bytes, row.content_type))
      fail('UNAVAILABLE', 503);
    return { bytes, contentType: row.content_type };
  }

  private async client(): Promise<PoolClient> {
    return this.requirePool().connect();
  }

  private requirePool(): Pool {
    if (!this.pool) fail('UNAVAILABLE', 503);
    return this.pool;
  }

  private hasExpectedMagic(bytes: Buffer, contentType: string): boolean {
    if (contentType === 'image/jpeg')
      return (
        bytes.length >= 3 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes[2] === 0xff
      );
    if (contentType === 'image/png')
      return (
        bytes.length >= 8 &&
        bytes
          .subarray(0, 8)
          .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      );
    return (
      bytes.length >= 12 &&
      bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP'
    );
  }
}
