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
const container = `mec-m2-skus-${randomBytes(8).toString('hex')}`;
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
let started = false;
let admin;
let app;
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
  process.env.JWT_ISSUER = 'm2-skus-fixture';
  process.env.JWT_AUDIENCE = 'm2-skus-fixture';
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { CatalogSkusModule } =
    await import('../../../apps/merchant-api/dist/modules/catalog-skus/catalog-skus.module.js');
  const { signAccessToken } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-token.js');
  async function actor(role) {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO merchant.accounts (id,email_normalized,password_hash,display_name) VALUES ($1,$2,'fixture-only','Synthetic')`,
      [id, `${id}@example.invalid`],
    );
    await admin.query(
      'INSERT INTO merchant.account_roles (account_id,role_code) VALUES ($1,$2)',
      [id, role],
    );
    const session = await admin.query(
      `INSERT INTO merchant.sessions (account_id,expires_at) VALUES ($1,clock_timestamp() + interval '1 day') RETURNING id`,
      [id],
    );
    return `Bearer ${signAccessToken(id, session.rows[0].id)}`;
  }
  const operator = await actor('OPERATOR');
  const customer = await actor('CUSTOMER');
  const categoryId = randomUUID();
  const productId = randomUUID();
  await admin.query(
    'INSERT INTO merchant.categories (id,name) VALUES ($1,$2)',
    [categoryId, 'SKU fixture'],
  );
  await admin.query(
    `INSERT INTO merchant.products (id,category_id,name,status) VALUES ($1,$2,'Active SKU fixture','ACTIVE')`,
    [productId, categoryId],
  );
  app = await NestFactory.create(CatalogSkusModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1/admin`;
  async function request(auth, path, method = 'GET', body, key) {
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
  const endpoint = `/products/${productId}/skus`;
  const make = (code, name, value, status = 'ACTIVE', price = '0') => ({
    code,
    attributes: [{ name, value }],
    price,
    status,
  });
  assert.equal(
    (
      await request(
        customer,
        endpoint,
        'POST',
        make('NOPE', 'color', 'red'),
        randomUUID(),
      )
    ).status,
    403,
  );

  const key = randomUUID();
  const created = await request(
    operator,
    endpoint,
    'POST',
    make(' sku-a ', ' MÀU ', ' ĐỎ ', 'INACTIVE', '1000000000'),
    key,
  );
  assert.equal(created.status, 201);
  assert.equal(created.body.code, 'SKU-A');
  assert.deepEqual(created.body.attributes, [{ name: 'màu', value: 'đỏ' }]);
  assert.equal(created.body.price, '1000000000');
  const skuWrites = async () =>
    (
      await admin.query(
        `SELECT (SELECT count(*)::int FROM merchant.skus) AS skus,
                (SELECT count(*)::int FROM merchant.inventory_balances) AS balances,
                (SELECT count(*)::int FROM merchant.audit_events) AS audits,
                (SELECT count(*)::int FROM merchant.change_journal) AS journal,
                (SELECT count(*)::int FROM merchant.operation_keys) AS operations`,
      )
    ).rows[0];
  const maxAttributes = Array.from({ length: 10 }, (_, index) => ({
    name: index === 0 ? '名'.repeat(64) : `feature-${index}`,
    value: '😀'.repeat(64),
  }));
  const boundarySkuInput = {
    code: 'A'.repeat(64),
    attributes: maxAttributes,
    price: '1000000000',
    status: 'INACTIVE',
  };
  const boundarySku = await request(
    operator,
    endpoint,
    'POST',
    boundarySkuInput,
    randomUUID(),
  );
  assert.equal(boundarySku.status, 201);
  assert.equal(boundarySku.body.code, 'A'.repeat(64));
  assert.equal(boundarySku.body.attributes.length, 10);
  assert.equal(
    boundarySku.body.attributes.find(({ name }) => name === '名'.repeat(64))
      .value,
    '😀'.repeat(64),
  );
  assert.equal(boundarySku.body.price, '1000000000');
  async function rejectSku(body) {
    const before = await skuWrites();
    const rejected = await request(
      operator,
      endpoint,
      'POST',
      body,
      randomUUID(),
    );
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.code, 'INVALID_INPUT');
    assert.deepEqual(await skuWrites(), before);
  }
  await rejectSku({ ...boundarySkuInput, code: 'A'.repeat(65) });
  await rejectSku({
    ...boundarySkuInput,
    code: 'SKU-INVALID-NAME',
    attributes: [{ name: '名'.repeat(65), value: 'valid' }],
  });
  await rejectSku({
    ...boundarySkuInput,
    code: 'SKU-INVALID-VALUE',
    attributes: [{ name: 'valid', value: '😀'.repeat(65) }],
  });
  await rejectSku({
    ...boundarySkuInput,
    code: 'SKU-TOO-MANY-ATTRIBUTES',
    attributes: [...maxAttributes, { name: 'extra', value: 'one' }],
  });
  await rejectSku({
    ...boundarySkuInput,
    code: 'SKU-OVER-PRICE-CAP',
    price: '1000000001',
  });
  await rejectSku({
    ...boundarySkuInput,
    code: 'SKU-NON-INTEGER-PRICE',
    price: '1.5',
  });
  await rejectSku({
    ...boundarySkuInput,
    code: 'SKU-NON-STRING-PRICE',
    price: 1,
  });
  await rejectSku({
    ...boundarySkuInput,
    code: 'SKU-DUPLICATE-CANONICAL-ATTRIBUTE',
    attributes: [
      { name: 'café', value: 'one' },
      { name: 'cafe\u0301', value: 'two' },
    ],
  });
  await rejectSku({
    ...boundarySkuInput,
    code: 'SKU-😇',
    attributes: [{ name: 'size', value: 'large' }],
  });
  const skuDomainWrites = async () =>
    (
      await admin.query(
        `SELECT (SELECT count(*)::int FROM merchant.skus) AS skus,
                (SELECT count(*)::int FROM merchant.inventory_balances) AS balances,
                (SELECT count(*)::int FROM merchant.change_journal) AS journal`,
      )
    ).rows[0];
  const duplicateCodeBefore = await skuDomainWrites();
  const duplicateKey = randomUUID();
  const duplicatePayload = make('SKU-A', 'color', 'blue');
  const duplicateCode = await request(
    operator,
    endpoint,
    'POST',
    duplicatePayload,
    duplicateKey,
  );
  assert.equal(duplicateCode.body.code, 'CONFLICT');
  assert.deepEqual(await skuDomainWrites(), duplicateCodeBefore);
  assert.deepEqual(
    await request(operator, endpoint, 'POST', duplicatePayload, duplicateKey),
    duplicateCode,
  );
  assert.deepEqual(await skuDomainWrites(), duplicateCodeBefore);
  const replay = await request(
    operator,
    endpoint,
    'POST',
    make('SKU-A', 'màu', 'đỏ', 'INACTIVE', '1000000000'),
    key,
  );
  assert.deepEqual(replay, created);
  assert.equal(
    (
      await request(
        operator,
        endpoint,
        'POST',
        make('SKU-A', 'color', 'blue'),
        randomUUID(),
      )
    ).body.code,
    'CONFLICT',
  );
  assert.equal(
    (
      await request(
        operator,
        endpoint,
        'POST',
        make('SKU-DUP', ' Size ', 'm', 'ACTIVE'),
        randomUUID(),
      )
    ).status,
    201,
  );
  const duplicateAttributesBefore = await skuDomainWrites();
  const duplicateAttributes = await request(
    operator,
    endpoint,
    'POST',
    {
      ...make('SKU-DUP2', 'size', 'm'),
      attributes: [{ name: 'Size', value: 'M' }],
    },
    randomUUID(),
  );
  assert.equal(duplicateAttributes.body.code, 'CONFLICT');
  assert.deepEqual(await skuDomainWrites(), duplicateAttributesBefore);
  assert.equal(
    (
      await request(
        operator,
        endpoint,
        'POST',
        {
          ...make('SKU-BAD', 'café', 'x'),
          attributes: [
            { name: 'café', value: 'x' },
            { name: 'cafe\u0301', value: 'y' },
          ],
        },
        randomUUID(),
      )
    ).body.code,
    'INVALID_INPUT',
  );

  const firstId = created.body.id;
  const balance = await admin.query(
    'SELECT physical,reserved,version::text FROM merchant.inventory_balances WHERE sku_id=$1',
    [firstId],
  );
  assert.deepEqual(balance.rows[0], { physical: 0, reserved: 0, version: '1' });
  const activated = await request(
    operator,
    `/skus/${firstId}`,
    'PATCH',
    {
      ...make('SKU-A', 'màu', 'đỏ', 'ACTIVE', '0'),
      expectedVersion: '1',
    },
    randomUUID(),
  );
  assert.equal(activated.status, 200);
  assert.equal(activated.body.version, '2');
  const otherId = (
    await admin.query(
      "SELECT id FROM merchant.skus WHERE product_id=$1 AND code='SKU-DUP'",
      [productId],
    )
  ).rows[0].id;
  const inactive = await request(
    operator,
    `/skus/${otherId}`,
    'PATCH',
    {
      ...make('SKU-DUP', 'size', 'm', 'INACTIVE'),
      expectedVersion: '1',
    },
    randomUUID(),
  );
  assert.equal(inactive.status, 200);
  assert.equal(
    (
      await request(
        operator,
        `/skus/${firstId}`,
        'PATCH',
        {
          ...make('SKU-A', 'màu', 'đỏ', 'INACTIVE'),
          expectedVersion: '2',
        },
        randomUUID(),
      )
    ).body.code,
    'INVALID_TRANSITION',
  );
  const archiveKey = randomUUID();
  const archiveBody = {
    expectedVersion: '2',
    reason: 'Retired synthetic variant',
  };
  const archived = await request(
    operator,
    `/skus/${firstId}/archive`,
    'POST',
    archiveBody,
    archiveKey,
  );
  assert.equal(archived.body.code, 'INVALID_TRANSITION');
  const blockedSku = await admin.query(
    'SELECT status,version::text FROM merchant.skus WHERE id=$1',
    [firstId],
  );
  assert.deepEqual(blockedSku.rows[0], { status: 'ACTIVE', version: '2' });
  const blockedJournal = await admin.query(
    "SELECT count(*)::int AS n FROM merchant.change_journal WHERE entity='sku' AND entity_key=$1",
    [firstId],
  );
  assert.equal(blockedJournal.rows[0].n, 2);
  assert.deepEqual(
    await request(
      operator,
      `/skus/${firstId}/archive`,
      'POST',
      archiveBody,
      archiveKey,
    ),
    archived,
  );
  assert.equal(
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM merchant.operation_keys WHERE key=$1 AND outcome='INVALID_TRANSITION'",
        [archiveKey],
      )
    ).rows[0].n,
    1,
  );

  const remaining = await request(
    operator,
    `/skus/${otherId}`,
    'PATCH',
    {
      ...make('SKU-DUP', 'size', 'm', 'ACTIVE'),
      expectedVersion: '2',
    },
    randomUUID(),
  );
  assert.equal(remaining.status, 200);
  const lastArchive = await request(
    operator,
    `/skus/${firstId}/archive`,
    'POST',
    archiveBody,
    archiveKey,
  );
  assert.deepEqual(lastArchive, archived);
  const successArchive = await request(
    operator,
    `/skus/${firstId}/archive`,
    'POST',
    { expectedVersion: '2', reason: 'Retired synthetic variant' },
    randomUUID(),
  );
  assert.equal(successArchive.status, 200);
  assert.equal(successArchive.body.status, 'ARCHIVED');
  const archivedUpdate = await request(
    operator,
    `/skus/${firstId}`,
    'PATCH',
    {
      ...make('SKU-A', 'màu', 'đỏ', 'ACTIVE'),
      expectedVersion: '3',
    },
    randomUUID(),
  );
  assert.equal(archivedUpdate.body.code, 'INVALID_TRANSITION');
  const terminalSku = await admin.query(
    'SELECT status,version::text FROM merchant.skus WHERE id=$1',
    [firstId],
  );
  assert.deepEqual(terminalSku.rows[0], { status: 'ARCHIVED', version: '3' });
  assert.equal(
    (
      await admin.query(
        'SELECT count(*)::int AS n FROM merchant.inventory_balances WHERE sku_id=$1',
        [firstId],
      )
    ).rows[0].n,
    1,
  );
  const journal = await admin.query(
    'SELECT entity,version::text FROM merchant.change_journal WHERE entity_key=$1 ORDER BY revision, entity DESC',
    [firstId],
  );
  assert.deepEqual(
    journal.rows.map((row) => [row.entity, row.version]),
    [
      ['sku', '1'],
      ['inventory_balance', '1'],
      ['sku', '2'],
      ['sku', '3'],
    ],
  );
  const safeAudit = await admin.query(
    `SELECT count(*)::int AS n FROM merchant.audit_events
       WHERE entity_id=$1 AND concat(before_state, after_state, reason) LIKE '%Retired synthetic variant%'`,
    [firstId],
  );
  assert.equal(safeAudit.rows[0].n, 0);
  console.log(
    'M2 SKU canonicalization, authorization, durable replay, uniqueness, lifecycle and zero-balance journal passed',
  );
} finally {
  if (app) await app.close();
  if (admin) await admin.end();
  if (started) docker('rm', '-f', '-v', container);
}
