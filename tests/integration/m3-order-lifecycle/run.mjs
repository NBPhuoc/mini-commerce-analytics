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
const container = `mec-m3-lifecycle-${randomBytes(8).toString('hex')}`;
function docker(...args) {
  const r = spawnSync('docker', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: passwords.postgres },
  });
  if (r.status !== 0) throw new Error(`docker ${args[0]} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function run(file, env) {
  const r = spawnSync(process.execPath, [file], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (r.status !== 0) throw new Error(`${file} failed: ${r.stderr}`);
}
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
    '-c',
    'track_commit_timestamp=on',
  );
  started = true;
  const port = docker('port', container, '5432/tcp').split(':').at(-1);
  for (let i = 0; i < 60; i++) {
    admin = new pg.Client({ connectionString: url('postgres', port) });
    try {
      await admin.connect();
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  const env = {
    APP_ENV: 'test',
    BOOTSTRAP_ADMIN_DATABASE_URL: url('postgres', port),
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
  process.env.JWT_ISSUER = 'm3-lifecycle';
  process.env.JWT_AUDIENCE = 'm3-lifecycle';
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { OrderLifecycleModule, OrderLifecycleService } =
    await import('../../../apps/merchant-api/dist/modules/orders/order-lifecycle.module.js');
  const { signAccessToken } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-token.js');
  async function actor(role, index) {
    const account = randomUUID();
    await admin.query(
      "INSERT INTO merchant.accounts (id,email_normalized,password_hash,display_name) VALUES ($1,$2,'synthetic','Synthetic')",
      [account, `lifecycle${index}@example.invalid`],
    );
    await admin.query(
      'INSERT INTO merchant.account_roles (account_id,role_code) VALUES ($1,$2)',
      [account, role],
    );
    const session = (
      await admin.query(
        "INSERT INTO merchant.sessions (account_id,expires_at) VALUES ($1,clock_timestamp()+interval '1 day') RETURNING id",
        [account],
      )
    ).rows[0].id;
    return { account, token: signAccessToken(account, session) };
  }
  const owner = await actor('CUSTOMER', 1),
    other = await actor('CUSTOMER', 2),
    operator = await actor('OPERATOR', 3),
    administrator = await actor('ADMIN', 4);
  const category = randomUUID(),
    product = randomUUID(),
    sku = randomUUID();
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
    'INSERT INTO merchant.inventory_balances (sku_id,physical,reserved) VALUES ($1,10,0)',
    [sku],
  );
  const address = randomUUID(),
    cart = randomUUID();
  await admin.query(
    "INSERT INTO merchant.addresses (id,account_id,recipient,phone,locality,detail) VALUES ($1,$2,'Synthetic','12345678','Local','Synthetic')",
    [address, owner.account],
  );
  await admin.query(
    'INSERT INTO merchant.carts (id,account_id) VALUES ($1,$2)',
    [cart, owner.account],
  );
  async function order(expired = false) {
    const quote = randomUUID(),
      orderId = randomUUID(),
      line = randomUUID(),
      reservation = randomUUID();
    await admin.query(
      `INSERT INTO merchant.checkout_quotes (id,account_id,cart_id,cart_version,address_id,address_version,settings_version,recipient,phone,locality,address_detail,lines,subtotal_vnd,shipping_fee_vnd,total_vnd,fingerprint,issued_at,expires_at) SELECT $1,$2,$3,1,$4,1,1,'Synthetic','12345678','Local','Synthetic','[{}]',100,0,100,$5,t,t+interval '10 minutes' FROM (SELECT clock_timestamp() t) c`,
      [quote, owner.account, cart, address, 'a'.repeat(64)],
    );
    await admin.query(
      `INSERT INTO merchant.orders (id,code,account_id,quote_id,recipient,phone,locality,address_detail,subtotal_vnd,shipping_fee_vnd,total_vnd,created_at,updated_at,payment_deadline) SELECT $1,$2,$3,$4,'Synthetic','12345678','Local','Synthetic',100,0,100,t,t,t+interval '15 minutes' FROM (SELECT clock_timestamp()-($5::int * interval '20 minutes') t) c`,
      [orderId, randomUUID(), owner.account, quote, expired ? 1 : 0],
    );
    await admin.query(
      "INSERT INTO merchant.order_lines (id,order_id,sku_id,product_id,category_id,product_name,category_name,sku_code,attributes,quantity,unit_price_vnd,line_total_vnd) VALUES ($1,$2,$3,$4,$5,'Product','Category','SKU-1','{}',1,100,100)",
      [line, orderId, sku, product, category],
    );
    await admin.query(
      'INSERT INTO merchant.reservations (id,order_line_id,quantity,expires_at) SELECT $1,$2,1,payment_deadline FROM merchant.orders WHERE id=$3',
      [reservation, line, orderId],
    );
    await admin.query(
      'INSERT INTO merchant.payment_obligations (order_id,amount_vnd) VALUES ($1,100)',
      [orderId],
    );
    await admin.query(
      'UPDATE merchant.inventory_balances SET reserved=reserved+1 WHERE sku_id=$1',
      [sku],
    );
    return orderId;
  }
  app = await NestFactory.create(OrderLifecycleModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
  async function request(path, who, body, key = randomUUID()) {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${who.token}`,
        ...(body
          ? { 'content-type': 'application/json', 'idempotency-key': key }
          : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  }
  const first = await order();
  assert.equal((await request(`/orders/${first}`, other)).status, 404);
  assert.equal((await request(`/admin/orders/${first}`, operator)).status, 200);
  assert.equal(
    (
      await request(`/admin/orders/${first}/actions/cancel`, operator, {
        expectedVersion: '1',
        reason: 'test',
      })
    ).status,
    403,
  );
  assert.equal((await request('/orders?pageSize=1', owner)).body.total, 1);
  const key = randomUUID(),
    payload = { expectedVersion: '1', reason: 'test' };
  const [a, b] = await Promise.all([
    request(`/orders/${first}/cancel`, owner, payload, key),
    request(`/orders/${first}/cancel`, owner, payload, key),
  ]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.deepEqual(a, b);
  assert.equal(a.body.status, 'CANCELLED');
  assert.equal(
    (
      await request(
        `/orders/${first}/cancel`,
        owner,
        { ...payload, reason: 'changed' },
        key,
      )
    ).body.code,
    'IDEMPOTENCY_CONFLICT',
  );
  assert.equal(
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM merchant.stock_movements WHERE effect_type='RELEASE'",
      )
    ).rows[0].n,
    1,
  );
  assert.deepEqual(
    (
      await admin.query(
        'SELECT entity FROM merchant.change_journal WHERE revision=(SELECT max(revision) FROM merchant.change_journal) ORDER BY entity',
      )
    ).rows.map((r) => r.entity),
    ['inventory_balance', 'order', 'stock_movement'],
  );
  const blocked = await order(true);
  const obligation = (
    await admin.query(
      'SELECT id FROM merchant.payment_obligations WHERE order_id=$1',
      [blocked],
    )
  ).rows[0].id;
  const attempt = (
    await admin.query(
      'INSERT INTO merchant.payment_attempts (obligation_id,attempt_ref,idempotency_key) VALUES ($1,$2,$3) RETURNING id',
      [obligation, randomUUID(), randomUUID()],
    )
  ).rows[0].id;
  await admin.query(
    "INSERT INTO merchant.payment_ingress (obligation_id,attempt_id,source,provider_receipt_ref,amount_vnd,currency,provider_effective_at,fingerprint) VALUES ($1,$2,'QUERY',$3,100,'VND',clock_timestamp(),$4)",
    [obligation, attempt, randomUUID(), 'b'.repeat(64)],
  );
  const service = app.get(OrderLifecycleService);
  await assert.rejects(
    service.expire(blocked, administrator.account),
    (e) => e.getResponse().code === 'PAYMENT_PENDING',
  );
  assert.equal(
    (
      await request(`/orders/${blocked}/cancel`, owner, {
        expectedVersion: '1',
      })
    ).body.code,
    'PAYMENT_PENDING',
  );
  assert.equal(
    (
      await admin.query('SELECT status FROM merchant.orders WHERE id=$1', [
        blocked,
      ])
    ).rows[0].status,
    'AWAITING_PAYMENT',
  );
  const expiring = await order(true);
  assert.equal(
    await service.expire(expiring, administrator.account),
    'EXPIRED',
  );
  assert.equal(
    await service.expire(expiring, administrator.account),
    'TERMINAL',
  );
  assert.equal(
    (await request(`/orders/${expiring}`, owner)).body.timeline.at(-1).type,
    'OrderExpired',
  );
  const adminOrder = await order();
  assert.equal(
    (
      await request(
        `/admin/orders/${adminOrder}/actions/cancel`,
        administrator,
        { expectedVersion: '1', reason: 'operations' },
      )
    ).status,
    200,
  );
  console.log('M3 order lifecycle PostgreSQL acceptance passed');
} finally {
  if (app) await app.close();
  if (admin) await admin.end();
  if (started) docker('rm', '-f', '-v', container);
}
