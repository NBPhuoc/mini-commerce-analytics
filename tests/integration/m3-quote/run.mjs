import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };
import pg from '../../../apps/merchant-api/node_modules/pg/lib/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const passwords = Object.fromEntries(
  [
    'postgres',
    'merchant_migrator',
    'merchant_runtime',
    'merchant_extractor',
    'mock_migrator',
    'mock_runtime',
  ].map((x) => [x, randomBytes(24).toString('hex')]),
);
const container = `mec-m3-quote-${randomBytes(8).toString('hex')}`;
function docker(...args) {
  const result = spawnSync('docker', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: passwords.postgres },
  });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}
function run(file, env) {
  const result = spawnSync(process.execPath, [file], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) throw new Error(`${file} failed: ${result.stderr}`);
}
const url = (role, port) =>
  `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/postgres`;
let started = false,
  admin,
  app,
  runtime;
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
  for (let i = 0; i < 60; i++) {
    admin = new pg.Client({ connectionString: adminUrl });
    try {
      await admin.connect();
      break;
    } catch (e) {
      await admin.end().catch(() => {});
      admin = undefined;
      if (i === 59) throw e;
      await new Promise((r) => setTimeout(r, 500));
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
  process.env.JWT_ISSUER = 'm3-quote';
  process.env.JWT_AUDIENCE = 'm3-quote';
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { CheckoutModule } =
    await import('../../../apps/merchant-api/dist/modules/checkout/checkout.module.js');
  const { signAccessToken } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-token.js');
  const { calculateCheckoutSnapshot } =
    await import('../../../apps/merchant-api/dist/modules/checkout/checkout-snapshot.js');
  const account = randomUUID(),
    address = randomUUID(),
    cart = randomUUID(),
    category = randomUUID(),
    product = randomUUID(),
    sku = randomUUID();
  await admin.query(
    "INSERT INTO merchant.accounts (id,email_normalized,password_hash,display_name) VALUES ($1,'quote@example.invalid','synthetic','Synthetic')",
    [account],
  );
  await admin.query(
    "INSERT INTO merchant.account_roles (account_id,role_code) VALUES ($1,'CUSTOMER')",
    [account],
  );
  const session = (
    await admin.query(
      "INSERT INTO merchant.sessions (account_id,expires_at) VALUES ($1,clock_timestamp()+interval '1 day') RETURNING id",
      [account],
    )
  ).rows[0].id;
  await admin.query(
    "INSERT INTO merchant.addresses (id,account_id,recipient,phone,locality,detail) VALUES ($1,$2,'Synthetic','12345678','TP.HCM','Synthetic')",
    [address, account],
  );
  await admin.query(
    "INSERT INTO merchant.store_settings (locality,shipping_fee_vnd) VALUES ('TP.HCM',10)",
  );
  await admin.query(
    "INSERT INTO merchant.categories (id,name,status) VALUES ($1,'Category','ACTIVE')",
    [category],
  );
  await admin.query(
    "INSERT INTO merchant.products (id,category_id,name,description,status) VALUES ($1,$2,'Product','','ACTIVE')",
    [product, category],
  );
  await admin.query(
    "INSERT INTO merchant.skus (id,product_id,code,attributes,price_vnd,status) VALUES ($1,$2,'SKU-1','{}',100,'ACTIVE')",
    [sku, product],
  );
  await admin.query(
    'INSERT INTO merchant.inventory_balances (sku_id,physical,reserved) VALUES ($1,10,2)',
    [sku],
  );
  await admin.query(
    'INSERT INTO merchant.carts (id,account_id) VALUES ($1,$2)',
    [cart, account],
  );
  await admin.query(
    'INSERT INTO merchant.cart_lines (cart_id,sku_id,slot,quantity,observed_price_vnd) VALUES ($1,$2,1,2,100)',
    [cart, sku],
  );
  app = await NestFactory.create(CheckoutModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const endpoint = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1/checkout/quotes`;
  const base = {
    cartVersion: '1',
    addressId: address,
    addressVersion: '1',
    orderNote: '  e\u0301  ',
  };
  async function quote(body = base) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${signAccessToken(account, session)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  const first = await quote();
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.total, '210');
  assert.equal(first.body.orderNote, 'é');
  assert.equal(
    Date.parse(first.body.expiresAt) - Date.parse(first.body.issuedAt),
    600000,
  );
  const stored = await admin.query(
    'SELECT lines FROM merchant.checkout_quotes WHERE id=$1',
    [first.body.id],
  );
  assert.deepEqual(stored.rows[0].lines[0], {
    skuId: sku,
    productId: product,
    categoryId: category,
    skuVersion: '1',
    productVersion: '1',
    categoryVersion: '1',
    skuCode: 'SKU-1',
    productName: 'Product',
    categoryName: 'Category',
    attributes: {},
    quantity: 2,
    unitPrice: '100',
    lineTotal: '200',
  });
  runtime = new pg.Client({
    connectionString: process.env.MERCHANT_DATABASE_URL,
  });
  await runtime.connect();
  async function revalidate(id, fingerprint, input) {
    await runtime.query('BEGIN');
    try {
      return await calculateCheckoutSnapshot(runtime, input, {
        id,
        fingerprint,
      });
    } finally {
      await runtime.query('ROLLBACK');
    }
  }
  const snapshotInput = {
    orderNote: 'é',
    addressVersion: '1',
    addressId: address,
    cartVersion: '1',
    accountId: account,
  };
  assert.equal(
    (await revalidate(first.body.id, first.body.fingerprint, snapshotInput))
      .fingerprint,
    first.body.fingerprint,
  );
  await admin.query(
    "UPDATE merchant.checkout_quotes SET issued_at=t, expires_at=t+interval '10 minutes' FROM (SELECT clock_timestamp()-interval '11 minutes' AS t) x WHERE id=$1",
    [first.body.id],
  );
  await assert.rejects(
    revalidate(first.body.id, first.body.fingerprint, snapshotInput),
    (error) => error.getResponse().code === 'QUOTE_EXPIRED',
  );
  assert.equal((await quote({ ...base, addressId: randomUUID() })).status, 404);
  assert.equal(
    (await quote({ ...base, orderNote: 'x'.repeat(501) })).body.code,
    'INVALID_INPUT',
  );
  assert.equal(
    (await quote({ ...base, total: '1' })).body.code,
    'INVALID_INPUT',
  );
  async function orderEffects() {
    return (
      await admin.query(
        `SELECT (SELECT count(*)::int FROM merchant.orders) AS orders,
        (SELECT count(*)::int FROM merchant.reservations) AS reservations,
        (SELECT count(*)::int FROM merchant.stock_movements) AS movements,
        (SELECT count(*)::int FROM merchant.payment_attempts) AS attempts,
        (SELECT count(*)::int FROM merchant.receipts) AS receipts,
        (SELECT count(*)::int FROM mock_payment.transactions) AS transactions`,
      )
    ).rows[0];
  }
  const empty = {
    orders: 0,
    reservations: 0,
    movements: 0,
    attempts: 0,
    receipts: 0,
    transactions: 0,
  };
  assert.equal(
    (await quote({ ...base, paymentMethod: 'COD' })).body.code,
    'INVALID_INPUT',
  );
  assert.deepEqual(await orderEffects(), empty);
  await admin.query(
    'UPDATE merchant.skus SET price_vnd=150, version=version+1 WHERE id=$1',
    [sku],
  );
  assert.equal((await quote()).body.code, 'PRICE_CHANGED');
  await admin.query(
    'UPDATE merchant.cart_lines SET observed_price_vnd=150 WHERE cart_id=$1',
    [cart],
  );
  const changed = await quote();
  assert.equal(changed.body.total, '310');
  assert.notEqual(changed.body.fingerprint, first.body.fingerprint);
  await admin.query(
    "UPDATE merchant.addresses SET detail='Changed',version=version+1 WHERE id=$1",
    [address],
  );
  assert.equal((await quote()).body.code, 'CONFLICT');
  const next = { ...base, addressVersion: '2' };
  const addressQuote = await quote(next);
  assert.notEqual(addressQuote.body.fingerprint, changed.body.fingerprint);
  await admin.query(
    'UPDATE merchant.store_settings SET shipping_fee_vnd=20,version=version+1',
  );
  const configQuote = await quote(next);
  assert.equal(configQuote.body.total, '320');
  assert.notEqual(configQuote.body.fingerprint, addressQuote.body.fingerprint);
  await assert.rejects(
    revalidate(addressQuote.body.id, addressQuote.body.fingerprint, {
      ...snapshotInput,
      addressVersion: '2',
    }),
    (error) => error.getResponse().code === 'QUOTE_CHANGED',
  );
  await admin.query(
    'UPDATE merchant.skus SET price_vnd=0,version=version+1 WHERE id=$1',
    [sku],
  );
  await admin.query(
    'UPDATE merchant.cart_lines SET observed_price_vnd=0 WHERE cart_id=$1',
    [cart],
  );
  await admin.query(
    'UPDATE merchant.store_settings SET shipping_fee_vnd=0,version=version+1',
  );
  assert.equal((await quote(next)).body.code, 'ZERO_TOTAL_NOT_ALLOWED');
  assert.deepEqual(await orderEffects(), empty);
  const effects = await admin.query(
    'SELECT (SELECT count(*) FROM merchant.checkout_quotes)::int AS quotes, (SELECT count(*) FROM merchant.stock_movements)::int AS movements, (SELECT count(*) FROM merchant.reservations)::int AS reservations, (SELECT reserved FROM merchant.inventory_balances WHERE sku_id=$1) AS reserved',
    [sku],
  );
  assert.deepEqual(effects.rows[0], {
    quotes: 4,
    movements: 0,
    reservations: 0,
    reserved: 2,
  });
  console.log('M3 quote PostgreSQL acceptance passed');
} finally {
  if (app) await app.close();
  if (runtime) await runtime.end();
  if (admin) await admin.end();
  if (started) docker('rm', '-f', '-v', container);
}
