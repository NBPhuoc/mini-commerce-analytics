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
const container = `mec-m4-fulfillment-${randomBytes(8).toString('hex')}`;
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
    '--tmpfs',
    '/var/lib/postgresql/data',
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
  process.env.JWT_ISSUER = 'm4-fulfillment';
  process.env.JWT_AUDIENCE = 'm4-fulfillment';
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { FulfillmentModule } =
    await import('../../../apps/merchant-api/dist/modules/fulfillment/fulfillment.module.js');
  const { signAccessToken } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-token.js');
  async function actor(role) {
    const account = randomUUID();
    await admin.query(
      "INSERT INTO merchant.accounts (id,email_normalized,password_hash,display_name) VALUES ($1,$2,'synthetic','Synthetic')",
      [account, `${account}@example.invalid`],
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
  const owner = await actor('CUSTOMER'),
    operator = await actor('OPERATOR'),
    administrator = await actor('ADMIN'),
    analyst = await actor('ANALYST');
  const category = randomUUID(),
    product = randomUUID(),
    sku = randomUUID(),
    address = randomUUID(),
    cart = randomUUID();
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
  await admin.query(
    "INSERT INTO merchant.addresses (id,account_id,recipient,phone,locality,detail) VALUES ($1,$2,'Synthetic','12345678','Local','Synthetic')",
    [address, owner.account],
  );
  await admin.query(
    'INSERT INTO merchant.carts (id,account_id) VALUES ($1,$2)',
    [cart, owner.account],
  );
  async function order(paid) {
    const quote = randomUUID(),
      id = randomUUID(),
      line = randomUUID(),
      reservation = randomUUID();
    await admin.query(
      "INSERT INTO merchant.checkout_quotes (id,account_id,cart_id,cart_version,address_id,address_version,settings_version,recipient,phone,locality,address_detail,lines,subtotal_vnd,shipping_fee_vnd,total_vnd,fingerprint,issued_at,expires_at) SELECT $1,$2,$3,1,$4,1,1,'Synthetic','12345678','Local','Synthetic','[{}]',100,0,100,$5,t,t+interval '10 minutes' FROM (SELECT clock_timestamp() t) c",
      [quote, owner.account, cart, address, 'a'.repeat(64)],
    );
    await admin.query(
      "INSERT INTO merchant.orders (id,code,account_id,quote_id,recipient,phone,locality,address_detail,subtotal_vnd,shipping_fee_vnd,total_vnd,created_at,updated_at,payment_deadline) SELECT $1,$2,$3,$4,'Synthetic','12345678','Local','Synthetic',100,0,100,t,t,t+interval '15 minutes' FROM (SELECT clock_timestamp() t) c",
      [id, randomUUID(), owner.account, quote],
    );
    await admin.query(
      "INSERT INTO merchant.order_lines (id,order_id,sku_id,product_id,category_id,product_name,category_name,sku_code,attributes,quantity,unit_price_vnd,line_total_vnd) VALUES ($1,$2,$3,$4,$5,'Product','Category','SKU-1','{}',1,100,100)",
      [line, id, sku, product, category],
    );
    await admin.query(
      'INSERT INTO merchant.reservations (id,order_line_id,quantity,expires_at) SELECT $1,$2,1,payment_deadline FROM merchant.orders WHERE id=$3',
      [reservation, line, id],
    );
    const obligation = (
      await admin.query(
        'INSERT INTO merchant.payment_obligations (order_id,amount_vnd) VALUES ($1,100) RETURNING id',
        [id],
      )
    ).rows[0].id;
    await admin.query(
      'UPDATE merchant.inventory_balances SET reserved=reserved+1 WHERE sku_id=$1',
      [sku],
    );
    if (paid) {
      const attempt = (
        await admin.query(
          'INSERT INTO merchant.payment_attempts (obligation_id,attempt_ref,idempotency_key) VALUES ($1,$2,$3) RETURNING id',
          [obligation, randomUUID(), randomUUID()],
        )
      ).rows[0].id;
      const ingress = (
        await admin.query(
          "INSERT INTO merchant.payment_ingress (obligation_id,attempt_id,source,provider_receipt_ref,amount_vnd,currency,provider_effective_at,fingerprint) VALUES ($1,$2,'QUERY',$3,100,'VND',clock_timestamp(),$4) RETURNING id",
          [obligation, attempt, randomUUID(), 'b'.repeat(64)],
        )
      ).rows[0].id;
      assert.ok(
        (
          await admin.query(
            'SELECT merchant.materialize_payment_ingress($1) AS t',
            [ingress],
          )
        ).rows[0].t,
      );
      const receipt = (
        await admin.query(
          "INSERT INTO merchant.receipts (obligation_id,ingress_id,provider_receipt_ref,amount_vnd,currency,disposition,provider_effective_at,confirmed_at) SELECT i.obligation_id,i.id,i.provider_receipt_ref,i.amount_vnd,i.currency,'SETTLEMENT',i.provider_effective_at,c.committed_at FROM merchant.payment_ingress i JOIN merchant.payment_ingress_commits c ON c.ingress_id=i.id WHERE i.id=$1 RETURNING id",
          [ingress],
        )
      ).rows[0].id;
      await admin.query(
        "UPDATE merchant.payment_obligations SET status='SETTLED',settling_receipt_id=$2 WHERE id=$1",
        [obligation, receipt],
      );
      await admin.query(
        "UPDATE merchant.orders SET status='AWAITING_CONFIRMATION',version=version+1 WHERE id=$1",
        [id],
      );
    }
    return { id, reservation };
  }
  app = await NestFactory.create(FulfillmentModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1/admin/orders`;
  async function command(id, action, who, body, key = randomUUID()) {
    const r = await fetch(`${base}/${id}/actions/${action}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${who.token}`,
        'content-type': 'application/json',
        'idempotency-key': key,
      },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  }
  const unpaid = await order(false);
  const unpaidState = async () =>
    (
      await admin.query(
        `SELECT o.status,o.version::text,p.status AS payment,r.status AS reservation,
         b.physical,b.reserved,
         (SELECT count(*)::int FROM merchant.shipments WHERE order_id=o.id) AS shipments,
         (SELECT count(*)::int FROM merchant.business_events WHERE order_id=o.id) AS events,
         (SELECT count(*)::int FROM merchant.stock_movements WHERE sku_id=$3) AS stock_movements,
         (SELECT count(*)::int FROM merchant.receipts WHERE obligation_id=p.id) AS receipts
        FROM merchant.orders o JOIN merchant.payment_obligations p ON p.order_id=o.id
        JOIN merchant.reservations r ON r.id=$2 JOIN merchant.inventory_balances b ON b.sku_id=$3
        WHERE o.id=$1`,
        [unpaid.id, unpaid.reservation, sku],
      )
    ).rows[0];
  const before = await unpaidState();
  assert.deepEqual(before, {
    status: 'AWAITING_PAYMENT',
    version: '1',
    payment: 'UNPAID',
    reservation: 'ACTIVE',
    physical: 10,
    reserved: 1,
    shipments: 0,
    events: 0,
    stock_movements: 0,
    receipts: 0,
  });
  for (const action of ['confirm', 'prepare', 'pack', 'handover', 'deliver']) {
    const denied = await command(unpaid.id, action, operator, {
      expectedVersion: '1',
    });
    assert.equal(denied.status, 409);
    assert.equal(denied.body.code, 'INVALID_TRANSITION');
    assert.deepEqual(await unpaidState(), before, action);
  }
  assert.equal(
    (await command(unpaid.id, 'confirm', analyst, { expectedVersion: '1' }))
      .status,
    403,
  );
  const paid = await order(true);
  let r = await command(paid.id, 'confirm', operator, { expectedVersion: '2' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'CONFIRMED');
  r = await command(paid.id, 'prepare', administrator, {
    expectedVersion: '3',
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await command(paid.id, 'pack', operator, { expectedVersion: '4' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const request = randomUUID();
  await admin.query(
    "INSERT INTO merchant.cancellation_requests (id,order_id,requested_by,request_reason) VALUES ($1,$2,$3,'Synthetic')",
    [request, paid.id, owner.account],
  );
  assert.equal(
    (await command(paid.id, 'handover', operator, { expectedVersion: '5' }))
      .body.code,
    'INVALID_TRANSITION',
  );
  await admin.query(
    "UPDATE merchant.cancellation_requests SET status='REJECTED',decided_by=$2,decision_reason='Synthetic',decided_at=now() WHERE id=$1",
    [request, administrator.account],
  );
  const key = randomUUID(),
    payload = { expectedVersion: '5', trackingRef: 'SYNTHETIC' };
  const [a, b] = await Promise.all([
    command(paid.id, 'handover', operator, payload, key),
    command(paid.id, 'handover', operator, payload, key),
  ]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.deepEqual(a, b);
  assert.equal(
    (
      await command(
        paid.id,
        'handover',
        operator,
        { ...payload, trackingRef: 'DIFFERENT' },
        key,
      )
    ).body.code,
    'IDEMPOTENCY_CONFLICT',
  );
  const stock = (
    await admin.query(
      "SELECT b.physical,b.reserved,(SELECT count(*)::int FROM merchant.stock_movements WHERE effect_type='CONSUME' AND effect_ref=$2) AS movements FROM merchant.inventory_balances b WHERE b.sku_id=$1",
      [sku, paid.reservation],
    )
  ).rows[0];
  assert.deepEqual(stock, { physical: 9, reserved: 1, movements: 1 });
  assert.deepEqual(
    (
      await admin.query(
        'SELECT entity FROM merchant.change_journal WHERE revision=(SELECT max(revision) FROM merchant.change_journal) ORDER BY entity',
      )
    ).rows.map((x) => x.entity),
    ['inventory_balance', 'order', 'shipment', 'stock_movement'],
  );
  r = await command(paid.id, 'deliver', operator, { expectedVersion: '6' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'COMPLETED');
  assert.equal(
    (
      await admin.query(
        'SELECT o.completed_at=s.delivered_at AS equal FROM merchant.orders o JOIN merchant.shipments s ON s.order_id=o.id WHERE o.id=$1',
        [paid.id],
      )
    ).rows[0].equal,
    true,
  );
  assert.deepEqual(
    await command(paid.id, 'handover', operator, payload, key),
    a,
  );
  console.log('M4 fulfillment PostgreSQL acceptance passed');
} finally {
  if (app) await app.close();
  if (admin) await admin.end();
  if (started) docker('rm', '-f', '-v', container);
}
