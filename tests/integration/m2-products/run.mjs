import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };
import pg from '../../../apps/merchant-api/node_modules/pg/lib/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const secret = () => randomBytes(24).toString('hex');
const passwords = Object.fromEntries(
  [
    'postgres',
    'merchant_migrator',
    'merchant_runtime',
    'merchant_extractor',
    'mock_migrator',
    'mock_runtime',
  ].map((role) => [role, secret()]),
);
const container = `mec-m2-products-${randomBytes(8).toString('hex')}`;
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
let started = false,
  admin,
  app;
try {
  const image = pins.images.postgres;
  docker(
    'run',
    '-d',
    '--name',
    container,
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
  const env = {
    APP_ENV: 'test',
    BOOTSTRAP_ADMIN_DATABASE_URL: adminUrl,
    MERCHANT_MIGRATOR_PASSWORD: passwords.merchant_migrator,
    MERCHANT_RUNTIME_PASSWORD: passwords.merchant_runtime,
    MERCHANT_EXTRACTOR_PASSWORD: passwords.merchant_extractor,
    MOCK_MIGRATOR_PASSWORD: passwords.mock_migrator,
    MOCK_RUNTIME_PASSWORD: passwords.mock_runtime,
  };
  run('infra/postgres/oltp/bootstrap.mjs', env);
  run('scripts/migrate.mjs', {
    ...env,
    MERCHANT_MIGRATOR_DATABASE_URL: url('merchant_migrator', port),
    MOCK_MIGRATOR_DATABASE_URL: url('mock_migrator', port),
  });
  process.env.APP_ENV = 'test';
  process.env.MERCHANT_DATABASE_URL = url('merchant_runtime', port);
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.JWT_ISSUER = 'm2-products-fixture';
  process.env.JWT_AUDIENCE = 'm2-products-fixture';
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { CatalogProductsModule } =
    await import('../../../apps/merchant-api/dist/modules/catalog-products/catalog-products.module.js');
  const { signAccessToken } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-token.js');
  async function actor(role) {
    const actorId = randomUUID();
    await admin.query(
      "INSERT INTO merchant.accounts (id,email_normalized,password_hash,display_name) VALUES ($1,$2,'fixture','Synthetic')",
      [actorId, `${actorId}@example.invalid`],
    );
    await admin.query(
      'INSERT INTO merchant.account_roles (account_id,role_code) VALUES ($1,$2)',
      [actorId, role],
    );
    const session = await admin.query(
      "INSERT INTO merchant.sessions (account_id,expires_at) VALUES ($1,clock_timestamp() + interval '1 day') RETURNING id",
      [actorId],
    );
    return `Bearer ${signAccessToken(actorId, session.rows[0].id)}`;
  }
  const operator = await actor('OPERATOR');
  const adminAuth = await actor('ADMIN');
  const customer = await actor('CUSTOMER');
  const category = (
    await admin.query(
      "INSERT INTO merchant.categories (name) VALUES ('Fixture') RETURNING id",
    )
  ).rows[0].id;
  const inactiveCategory = (
    await admin.query(
      "INSERT INTO merchant.categories (name,status) VALUES ('Inactive','INACTIVE') RETURNING id",
    )
  ).rows[0].id;
  app = await NestFactory.create(CatalogProductsModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1/admin/products`;
  async function request(auth, path = '', method = 'GET', body, key) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        authorization: auth,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(key ? { 'idempotency-key': key } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  }
  const command = (path, method, body, key = randomUUID(), auth = operator) =>
    request(auth, path, method, body, key);
  assert.equal((await request(customer)).status, 403);
  const key = randomUUID();
  const created = await command(
    '',
    'POST',
    { name: ' Cafe\u0301 ', categoryId: category },
    key,
  );
  assert.equal(created.status, 201);
  assert.equal(created.body.name, 'Café');
  assert.equal(created.body.status, 'DRAFT');
  assert.deepEqual(created.body.skus, []);
  assert.deepEqual(created.body.images, []);
  const productId = created.body.id;
  assert.deepEqual(
    await command(
      '',
      'POST',
      { name: 'Café', description: '', categoryId: category },
      key,
    ),
    created,
  );
  assert.equal(
    (await command('', 'POST', { name: 'Other', categoryId: category }, key))
      .body.code,
    'IDEMPOTENCY_CONFLICT',
  );
  assert.equal((await request(adminAuth, `/${productId}`)).body.id, productId);
  assert.equal(
    (await request(operator, '?q=caf%C3%A9&status=DRAFT')).body.total,
    1,
  );
  assert.equal((await request(operator, '?q=%25')).body.total, 0);
  const activation = { status: 'ACTIVE', expectedVersion: '1' };
  const blockedKey = randomUUID();
  assert.equal(
    (await command(`/${productId}/activation`, 'PUT', activation, blockedKey))
      .body.code,
    'INVALID_TRANSITION',
  );
  const sku = (
    await admin.query(
      "INSERT INTO merchant.skus (product_id,code,attributes,price_vnd,status) VALUES ($1,'FIXTURE-1','{\"size\":\"m\"}',15000,'ACTIVE') RETURNING id",
      [productId],
    )
  ).rows[0].id;
  const imageId = (
    await admin.query(
      "INSERT INTO merchant.product_images (product_id,object_key,position,content_type,size_bytes) VALUES ($1,$2,0,'image/png',100) RETURNING id",
      [productId, randomUUID()],
    )
  ).rows[0].id;
  assert.equal(
    (await command(`/${productId}/activation`, 'PUT', activation, blockedKey))
      .body.code,
    'INVALID_TRANSITION',
  );
  const active = await command(`/${productId}/activation`, 'PUT', activation);
  assert.equal(active.status, 200);
  assert.equal(active.body.version, '2');
  assert.deepEqual(active.body.skus, [
    {
      id: sku,
      productId,
      code: 'FIXTURE-1',
      attributes: [{ name: 'size', value: 'm' }],
      price: '15000',
      status: 'ACTIVE',
      version: '1',
    },
  ]);
  assert.deepEqual(active.body.images, [
    {
      id: imageId,
      productId,
      mediaType: 'image/png',
      position: 0,
      url: `/api/v1/catalog/images/${imageId}`,
    },
  ]);
  assert.deepEqual(
    (await request(operator, `/${productId}`)).body,
    active.body,
  );
  assert.equal(
    (
      await command(`/${productId}`, 'PATCH', {
        name: 'Moved',
        categoryId: inactiveCategory,
        expectedVersion: '2',
      })
    ).body.code,
    'INVALID_TRANSITION',
  );
  assert.equal(
    (
      await command(`/${productId}`, 'PATCH', {
        name: 'Stale',
        categoryId: category,
        expectedVersion: '1',
      })
    ).body.code,
    'CONFLICT',
  );
  const updated = await command(`/${productId}`, 'PATCH', {
    name: ' Changed ',
    description: 'Line 1\nLine 2',
    categoryId: category,
    expectedVersion: '2',
  });
  assert.equal(updated.body.version, '3');
  assert.equal(updated.body.name, 'Changed');
  const preserved = await command(`/${productId}`, 'PATCH', {
    name: 'Changed again',
    categoryId: category,
    expectedVersion: '3',
  });
  assert.equal(preserved.body.description, 'Line 1\nLine 2');
  const archived = await command(`/${productId}/archive`, 'POST', {
    expectedVersion: '4',
    reason: 'Retired fixture',
  });
  assert.equal(archived.body.status, 'ARCHIVED');
  assert.equal(archived.body.version, '5');
  assert.equal(
    (
      await command(`/${productId}/activation`, 'PUT', {
        status: 'ACTIVE',
        expectedVersion: '5',
      })
    ).body.code,
    'INVALID_TRANSITION',
  );
  assert.equal(
    (
      await command(`/${productId}`, 'PATCH', {
        name: 'No',
        categoryId: category,
        expectedVersion: '5',
      })
    ).body.code,
    'INVALID_TRANSITION',
  );
  assert.deepEqual(
    (await request(operator, `/${productId}`)).body.skus,
    active.body.skus,
  );
  assert.deepEqual(
    (await request(operator, `/${productId}`)).body.images,
    active.body.images,
  );
  const audit = await admin.query(
    "SELECT count(*)::int AS n FROM merchant.audit_events WHERE entity_id=$1 AND outcome='SUCCEEDED'",
    [productId],
  );
  const journal = await admin.query(
    "SELECT version::text FROM merchant.change_journal WHERE entity='product' AND entity_key=$1 ORDER BY version",
    [productId],
  );
  assert.equal(audit.rows[0].n, 5);
  assert.deepEqual(
    journal.rows.map((row) => row.version),
    ['1', '2', '3', '4', '5'],
  );
  const productWrites = async () =>
    (
      await admin.query(
        `SELECT (SELECT count(*)::int FROM merchant.products) AS products,
                (SELECT count(*)::int FROM merchant.audit_events) AS audits,
                (SELECT count(*)::int FROM merchant.change_journal) AS journal,
                (SELECT count(*)::int FROM merchant.operation_keys) AS operations`,
      )
    ).rows[0];
  const boundaryProductInput = {
    name: '😀'.repeat(200),
    description: '😀'.repeat(5000),
    categoryId: category,
  };
  const boundaryProduct = await command('', 'POST', boundaryProductInput);
  assert.equal(boundaryProduct.status, 201);
  assert.equal(boundaryProduct.body.name, boundaryProductInput.name);
  assert.equal(
    boundaryProduct.body.description,
    boundaryProductInput.description,
  );
  async function rejectProduct(body) {
    const before = await productWrites();
    const rejected = await command('', 'POST', body);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.code, 'INVALID_INPUT');
    assert.deepEqual(await productWrites(), before);
  }
  await rejectProduct({
    ...boundaryProductInput,
    name: '😀'.repeat(201),
  });
  await rejectProduct({
    ...boundaryProductInput,
    description: '😀'.repeat(5001),
  });
  await rejectProduct({
    ...boundaryProductInput,
    name: ' ',
  });
  await rejectProduct({
    ...boundaryProductInput,
    extra: true,
  });
  console.log(
    'M2 product authorization, normalized replay, lifecycle, persisted children, audit and journal passed',
  );
} finally {
  if (app) await app.close();
  if (admin) await admin.end();
  if (started) docker('rm', '-f', '-v', container);
}
