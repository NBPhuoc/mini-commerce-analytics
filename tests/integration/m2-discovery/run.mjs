import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };
import pg from '../../../apps/merchant-api/node_modules/pg/lib/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const secret = () => randomBytes(24).toString('hex');
const passwords = {
  postgres: secret(),
  merchant_migrator: secret(),
  merchant_runtime: secret(),
  merchant_extractor: secret(),
  mock_migrator: secret(),
  mock_runtime: secret(),
};
const container = `mec-m2-discovery-${randomBytes(8).toString('hex')}`;
const docker = (...args) => {
  const result = spawnSync('docker', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: passwords.postgres },
  });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
};
const run = (file, env) => {
  const result = spawnSync(process.execPath, [file], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) throw new Error(`${file} failed: ${result.stderr}`);
};
const url = (role, port) =>
  `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/postgres`;
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);

let started = false;
let admin;
let fixture;
let app;
let storage;
try {
  const image = pins.images.postgres;
  docker(
    'run',
    '-d',
    '--name',
    container,
    '--tmpfs',
    '/var/lib/postgresql/data',
    '-e',
    'POSTGRES_PASSWORD',
    '-p',
    '127.0.0.1::5432',
    `${image.repository}:${image.tag}@${image.digest}`,
  );
  started = true;
  const port = docker('port', container, '5432/tcp').split(':').at(-1);
  const adminUrl = url('postgres', port);
  for (let attempt = 0; attempt < 60; attempt++) {
    admin = new pg.Client({ connectionString: adminUrl });
    try {
      await admin.connect();
      break;
    } catch (error) {
      await admin.end().catch(() => {});
      admin = undefined;
      if (attempt === 59) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  const bootstrapEnv = {
    APP_ENV: 'test',
    BOOTSTRAP_ADMIN_DATABASE_URL: adminUrl,
    MERCHANT_MIGRATOR_PASSWORD: passwords.merchant_migrator,
    MERCHANT_RUNTIME_PASSWORD: passwords.merchant_runtime,
    MERCHANT_EXTRACTOR_PASSWORD: passwords.merchant_extractor,
    MOCK_MIGRATOR_PASSWORD: passwords.mock_migrator,
    MOCK_RUNTIME_PASSWORD: passwords.mock_runtime,
  };
  run('infra/postgres/oltp/bootstrap.mjs', bootstrapEnv);
  run('scripts/migrate.mjs', {
    ...bootstrapEnv,
    MERCHANT_MIGRATOR_DATABASE_URL: url('merchant_migrator', port),
    MOCK_MIGRATOR_DATABASE_URL: url('mock_migrator', port),
  });
  process.env.APP_ENV = 'test';
  process.env.MERCHANT_DATABASE_URL = url('merchant_runtime', port);
  process.env.S3_ENDPOINT = 'http://127.0.0.1:9000';
  process.env.S3_BUCKET = 'mec-media';
  process.env.S3_ACCESS_KEY = 'synthetic-access-key';
  process.env.S3_SECRET_KEY = 'synthetic-secret-key';
  fixture = new pg.Pool({ connectionString: adminUrl });
  storage = createServer((_request, response) => {
    response.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': png.length,
    });
    response.end(png);
  });
  storage.listen(0, '127.0.0.1');
  await once(storage, 'listening');
  process.env.S3_ENDPOINT = `http://127.0.0.1:${storage.address().port}`;

  const categoryActive = randomUUID();
  const categoryInactive = randomUUID();
  const createdAt = '2026-01-01T00:00:00Z';
  await fixture.query(
    `INSERT INTO merchant.categories (id, name, status, created_at, updated_at)
     VALUES ($1, 'Đồ mặc', 'ACTIVE', $3, $3), ($2, 'Ẩn', 'INACTIVE', $3, $3)`,
    [categoryActive, categoryInactive, createdAt],
  );
  const productIds = {
    eligible: '00000000-0000-4000-8000-000000000001',
    cross: '00000000-0000-4000-8000-000000000002',
    second: '00000000-0000-4000-8000-000000000003',
    inactive: randomUUID(),
    archived: randomUUID(),
    draft: randomUUID(),
    hiddenCategory: randomUUID(),
  };
  const insertProduct = async (
    id,
    name,
    status = 'ACTIVE',
    category = categoryActive,
  ) => {
    await fixture.query(
      `INSERT INTO merchant.products (id, category_id, name, description, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'synthetic detail', $4, $5, $5)`,
      [id, category, name, status, createdAt],
    );
  };
  await insertProduct(productIds.eligible, 'Áo Đỏ 1');
  await insertProduct(productIds.cross, 'Áo Đỏ 2');
  await insertProduct(productIds.second, 'Áo Đỏ 3');
  await insertProduct(productIds.inactive, 'Private inactive name', 'INACTIVE');
  await insertProduct(productIds.archived, 'Private archived name', 'ARCHIVED');
  await insertProduct(productIds.draft, 'Private draft name', 'DRAFT');
  await insertProduct(
    productIds.hiddenCategory,
    'Private category name',
    'ACTIVE',
    categoryInactive,
  );

  const imageId = randomUUID();
  const insertSku = async (productId, code, price, physical, reserved = 0) => {
    const skuId = randomUUID();
    await fixture.query(
      `INSERT INTO merchant.skus (id, product_id, code, attributes, price_vnd, status)
       VALUES ($1, $2, $3, $4::jsonb, $5, 'ACTIVE')`,
      [
        skuId,
        productId,
        code,
        JSON.stringify({ size: code.toLowerCase() }),
        price,
      ],
    );
    await fixture.query(
      `INSERT INTO merchant.inventory_balances (sku_id, physical, reserved) VALUES ($1, $2, $3)`,
      [skuId, physical, reserved],
    );
    return skuId;
  };
  const eligibleOutOfStock = await insertSku(
    productIds.eligible,
    'ELIGIBLE-LOW',
    1000,
    1,
    1,
  );
  const eligibleInStock = await insertSku(
    productIds.eligible,
    'ELIGIBLE-HIGH',
    2000,
    7,
    2,
  );
  await insertSku(productIds.cross, 'CROSS-CHEAP', 1000, 8);
  await insertSku(productIds.cross, 'CROSS-EXPENSIVE', 2000, 2, 2);
  await insertSku(productIds.second, 'SECOND', 3000, 5);
  await insertSku(productIds.inactive, 'INACTIVE-SKU', 500, 20);
  await insertSku(productIds.hiddenCategory, 'HIDDEN-SKU', 1000, 5);
  await fixture.query(
    `INSERT INTO merchant.product_images (id, product_id, object_key, position, content_type, size_bytes)
     VALUES ($1, $2, $3, 0, 'image/png', $4)`,
    [
      imageId,
      productIds.eligible,
      `${productIds.eligible}/${imageId}`,
      png.length,
    ],
  );

  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { CatalogDiscoveryModule } =
    await import('../../../apps/merchant-api/dist/modules/catalog-discovery/catalog-discovery.module.js');
  app = await NestFactory.create(CatalogDiscoveryModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  const base = `http://127.0.0.1:${address.port}`;
  const get = (path) => fetch(`${base}${path}`);
  const categories = await (await get('/api/v1/categories')).json();
  assert.equal(categories.total, 1);
  assert.deepEqual(
    categories.items.map((item) => item.id),
    [categoryActive],
  );
  assert.equal(Object.hasOwn(categories.items[0], 'objectKey'), false);

  const combined = await (
    await get('/api/v1/products?minPrice=1500&maxPrice=2500&available=true')
  ).json();
  assert.deepEqual(
    combined.items.map((item) => item.id),
    [productIds.eligible],
  );
  assert.equal(combined.total, 1);
  assert.deepEqual(
    combined.items[0].skus.map((sku) => sku.id),
    [eligibleInStock],
  );
  assert.equal(combined.items[0].skus[0].price, '2000');
  assert.equal(combined.items[0].skus[0].availableQuantity, 5);
  for (const key of ['objectKey', 'description', 'status', 'version'])
    assert.equal(Object.hasOwn(combined.items[0], key), false);
  assert.equal(combined.items[0].minimumPrice, '1000');
  assert.equal(combined.items[0].maximumPrice, '2000');

  const literal = await (await get('/api/v1/products?q=%25')).json();
  assert.equal(literal.total, 0);
  const vietnamese = await (
    await get('/api/v1/products?q=%C4%90O%CC%89')
  ).json();
  assert.equal(vietnamese.total, 3);
  const pageOne = await (
    await get('/api/v1/products?q=%C4%90%E1%BB%8F&pageSize=1&page=1')
  ).json();
  const pageTwo = await (
    await get('/api/v1/products?q=%C4%90%E1%BB%8F&pageSize=1&page=2')
  ).json();
  assert.equal(pageOne.total, 3);
  assert.notEqual(pageOne.items[0].id, pageTwo.items[0].id);
  for (const [sort, expected] of [
    ['priceAsc', [productIds.eligible, productIds.cross, productIds.second]],
    ['priceDesc', [productIds.second, productIds.eligible, productIds.cross]],
  ]) {
    for (let page = 1; page <= 3; page++) {
      const result = await (
        await get(`/api/v1/products?sort=${sort}&pageSize=1&page=${page}`)
      ).json();
      assert.equal(result.total, 3);
      assert.deepEqual(
        result.items.map((item) => item.id),
        [expected[page - 1]],
      );
    }
  }
  assert.equal((await get(`/api/v1/products/${productIds.draft}`)).status, 404);
  for (const id of [
    productIds.inactive,
    productIds.archived,
    productIds.hiddenCategory,
  ]) {
    const unavailableResponse = await get(`/api/v1/products/${id}`);
    assert.equal(unavailableResponse.status, 200);
    const unavailable = await unavailableResponse.json();
    assert.deepEqual(Object.keys(unavailable).sort(), [
      'availability',
      'id',
      'message',
    ]);
    assert.equal(unavailable.availability, 'INACTIVE');
  }
  const activeDetail = await (
    await get(`/api/v1/products/${productIds.eligible}`)
  ).json();
  assert.deepEqual(
    activeDetail.skus.map((sku) => sku.id),
    [eligibleOutOfStock, eligibleInStock].sort(),
  );
  assert.equal(activeDetail.images[0].id, imageId);
  assert.equal(activeDetail.images[0].url, `/api/v1/catalog/images/${imageId}`);

  const media = await get(`/api/v1/catalog/images/${imageId}`);
  assert.equal(media.status, 200);
  assert.equal(media.headers.get('content-type'), 'image/png');
  assert.equal(media.headers.get('x-content-type-options'), 'nosniff');
  assert.match(media.headers.get('cache-control'), /max-age=300/);
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), png);
  const inactiveImage = await fixture.query(
    `INSERT INTO merchant.product_images (product_id, object_key, position, content_type, size_bytes)
     VALUES ($1, $2, 0, 'image/png', $3) RETURNING id`,
    [productIds.inactive, `${productIds.inactive}/${randomUUID()}`, png.length],
  );
  assert.equal(
    (await get(`/api/v1/catalog/images/${inactiveImage.rows[0].id}`)).status,
    404,
  );
  assert.equal((await get('/api/v1/catalog/images/not-a-uuid')).status, 404);
  console.log(
    'm2-discovery: public projections, same-SKU filters, NFC/literal search, stable paging, lifecycle privacy, and controlled media passed',
  );
} finally {
  if (app) await app.close();
  await Promise.all([fixture?.end(), admin?.end()].filter(Boolean));
  if (storage) await new Promise((resolve) => storage.close(resolve));
  if (started) docker('rm', '-f', '-v', container);
}
