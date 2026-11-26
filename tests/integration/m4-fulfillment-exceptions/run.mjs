import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };
import pg from '../../../apps/merchant-api/node_modules/pg/lib/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const roles = [
  'postgres',
  'merchant_migrator',
  'merchant_runtime',
  'merchant_extractor',
  'mock_migrator',
  'mock_runtime',
];
const passwords = Object.fromEntries(
  roles.map((role) => [role, randomBytes(24).toString('hex')]),
);
const container = `mec-m4-exceptions-${randomBytes(8).toString('hex')}`;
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
  const url = (role) =>
    `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/postgres`;
  for (let n = 0; n < 60; n++) {
    admin = new pg.Client({ connectionString: url('postgres') });
    try {
      await admin.connect();
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  const env = {
    APP_ENV: 'test',
    BOOTSTRAP_ADMIN_DATABASE_URL: url('postgres'),
    MERCHANT_MIGRATOR_PASSWORD: passwords.merchant_migrator,
    MERCHANT_RUNTIME_PASSWORD: passwords.merchant_runtime,
    MERCHANT_EXTRACTOR_PASSWORD: passwords.merchant_extractor,
    MOCK_MIGRATOR_PASSWORD: passwords.mock_migrator,
    MOCK_RUNTIME_PASSWORD: passwords.mock_runtime,
  };
  run('infra/postgres/oltp/bootstrap.mjs', env);
  run('scripts/migrate.mjs', {
    ...env,
    MERCHANT_MIGRATOR_DATABASE_URL: url('merchant_migrator'),
    MOCK_MIGRATOR_DATABASE_URL: url('mock_migrator'),
  });
  Object.assign(process.env, {
    APP_ENV: 'test',
    MERCHANT_DATABASE_URL: url('merchant_runtime'),
    JWT_SECRET: randomBytes(32).toString('hex'),
    JWT_ISSUER: 'exceptions',
    JWT_AUDIENCE: 'exceptions',
  });
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { FulfillmentModule } =
    await import('../../../apps/merchant-api/dist/modules/fulfillment/fulfillment.module.js');
  const { signAccessToken } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-token.js');
  async function actor(role) {
    const id = randomUUID();
    await admin.query(
      "INSERT INTO merchant.accounts (id,email_normalized,password_hash,display_name) VALUES ($1,$2,'synthetic','Synthetic')",
      [id, `${id}@example.invalid`],
    );
    await admin.query(
      'INSERT INTO merchant.account_roles (account_id,role_code) VALUES ($1,$2)',
      [id, role],
    );
    const session = (
      await admin.query(
        "INSERT INTO merchant.sessions (account_id,expires_at) VALUES ($1,clock_timestamp()+interval '1 day') RETURNING id",
        [id],
      )
    ).rows[0].id;
    return { id, token: signAccessToken(id, session) };
  }
  const owner = await actor('CUSTOMER'),
    operator = await actor('OPERATOR'),
    administrator = await actor('ADMIN');
  const category = randomUUID(),
    product = randomUUID(),
    sku = randomUUID(),
    address = randomUUID(),
    cart = randomUUID(),
    quote = randomUUID(),
    id = randomUUID(),
    line = randomUUID(),
    reservation = randomUUID();
  await admin.query(
    "INSERT INTO merchant.categories (id,name,status) VALUES ($1,'Category','ACTIVE')",
    [category],
  );
  await admin.query(
    "INSERT INTO merchant.products (id,category_id,name,description,status) VALUES ($1,$2,'Product','','ACTIVE')",
    [product, category],
  );
  await admin.query(
    "INSERT INTO merchant.skus (id,product_id,code,attributes,price_vnd,status) VALUES ($1,$2,'SKU-EX','{}',100,'ACTIVE')",
    [sku, product],
  );
  await admin.query(
    'INSERT INTO merchant.inventory_balances (sku_id,physical,reserved) VALUES ($1,10,2)',
    [sku],
  );
  await admin.query(
    "INSERT INTO merchant.addresses (id,account_id,recipient,phone,locality,detail) VALUES ($1,$2,'Synthetic','12345678','Local','Synthetic')",
    [address, owner.id],
  );
  await admin.query(
    'INSERT INTO merchant.carts (id,account_id) VALUES ($1,$2)',
    [cart, owner.id],
  );
  await admin.query(
    "INSERT INTO merchant.checkout_quotes (id,account_id,cart_id,cart_version,address_id,address_version,settings_version,recipient,phone,locality,address_detail,lines,subtotal_vnd,shipping_fee_vnd,total_vnd,fingerprint,issued_at,expires_at) SELECT $1,$2,$3,1,$4,1,1,'Synthetic','12345678','Local','Synthetic','[{}]',200,0,200,$5,t,t+interval '10 minutes' FROM (SELECT clock_timestamp() t) c",
    [quote, owner.id, cart, address, 'a'.repeat(64)],
  );
  await admin.query(
    "INSERT INTO merchant.orders (id,code,account_id,quote_id,recipient,phone,locality,address_detail,subtotal_vnd,shipping_fee_vnd,total_vnd,created_at,updated_at,payment_deadline) SELECT $1,$2,$3,$4,'Synthetic','12345678','Local','Synthetic',200,0,200,t,t,t+interval '15 minutes' FROM (SELECT clock_timestamp() t) c",
    [id, randomUUID(), owner.id, quote],
  );
  await admin.query(
    "INSERT INTO merchant.order_lines (id,order_id,sku_id,product_id,category_id,product_name,category_name,sku_code,attributes,quantity,unit_price_vnd,line_total_vnd) VALUES ($1,$2,$3,$4,$5,'Product','Category','SKU-EX','{}',2,100,200)",
    [line, id, sku, product, category],
  );
  await admin.query(
    'INSERT INTO merchant.reservations (id,order_line_id,quantity,expires_at) SELECT $1,$2,2,payment_deadline FROM merchant.orders WHERE id=$3',
    [reservation, line, id],
  );
  const obligation = (
    await admin.query(
      'INSERT INTO merchant.payment_obligations (order_id,amount_vnd) VALUES ($1,200) RETURNING id',
      [id],
    )
  ).rows[0].id;
  const attempt = (
    await admin.query(
      'INSERT INTO merchant.payment_attempts (obligation_id,attempt_ref,idempotency_key) VALUES ($1,$2,$3) RETURNING id',
      [obligation, randomUUID(), randomUUID()],
    )
  ).rows[0].id;
  const ingress = (
    await admin.query(
      "INSERT INTO merchant.payment_ingress (obligation_id,attempt_id,source,provider_receipt_ref,amount_vnd,currency,provider_effective_at,fingerprint) VALUES ($1,$2,'QUERY',$3,200,'VND',clock_timestamp(),$4) RETURNING id",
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
  app = await NestFactory.create(FulfillmentModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1/admin/orders/${id}`;
  async function command(action, who, body, key = randomUUID()) {
    const r = await fetch(`${base}/actions/${action}`, {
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
  async function ok(action, who, body, key) {
    const r = await command(action, who, body, key);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r;
  }
  for (const [action, version] of [
    ['confirm', '2'],
    ['prepare', '3'],
    ['pack', '4'],
    ['handover', '5'],
  ])
    await ok(action, operator, { expectedVersion: version });
  const stock = async () =>
    (
      await admin.query(
        'SELECT physical,reserved FROM merchant.inventory_balances WHERE sku_id=$1',
        [sku],
      )
    ).rows[0];
  assert.deepEqual(await stock(), { physical: 8, reserved: 0 });
  await ok('fail', operator, {
    expectedVersion: '6',
    reason: 'Unable to deliver',
  });
  assert.deepEqual(await stock(), { physical: 8, reserved: 0 });
  await ok('retry', operator, { expectedVersion: '7' });
  assert.deepEqual(await stock(), { physical: 8, reserved: 0 });
  await ok('fail', operator, { expectedVersion: '8', reason: 'Returned' });
  assert.equal(
    (
      await command('close', administrator, {
        expectedVersion: '9',
        reason: 'Close',
      })
    ).body.code,
    'INVALID_TRANSITION',
  );
  const inspectKey = randomUUID(),
    first = {
      expectedVersion: '9',
      lines: [
        {
          orderLineId: line,
          sellableQuantity: 1,
          unsellableQuantity: 0,
          reason: 'Intact',
        },
      ],
    };
  const [a, b] = await Promise.all([
    command('inspect', operator, first, inspectKey),
    command('inspect', operator, first, inspectKey),
  ]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.deepEqual(a, b);
  assert.equal(
    (
      await command(
        'inspect',
        operator,
        {
          ...first,
          lines: [
            { ...first.lines[0], sellableQuantity: 0, unsellableQuantity: 1 },
          ],
        },
        inspectKey,
      )
    ).body.code,
    'IDEMPOTENCY_CONFLICT',
  );
  assert.deepEqual(await stock(), { physical: 9, reserved: 0 });
  assert.equal(
    (await command('retry', operator, { expectedVersion: '10' })).body.code,
    'INVALID_TRANSITION',
  );
  assert.equal(
    (
      await command('inspect', operator, {
        expectedVersion: '10',
        lines: [
          {
            orderLineId: line,
            sellableQuantity: 2,
            unsellableQuantity: 0,
            reason: 'Over',
          },
        ],
      })
    ).body.code,
    'INVALID_TRANSITION',
  );
  await ok('inspect', operator, {
    expectedVersion: '10',
    lines: [
      {
        orderLineId: line,
        sellableQuantity: 0,
        unsellableQuantity: 1,
        reason: 'Damaged',
      },
    ],
  });
  assert.deepEqual(await stock(), { physical: 9, reserved: 0 });
  const read = await fetch(`${base}/return`, {
    headers: { authorization: `Bearer ${operator.token}` },
  });
  const view = await read.json();
  assert.equal(read.status, 200);
  assert.equal(view.shipment.status, 'RETURN_RECEIVED');
  assert.equal(view.lines[0].sellableQuantity, 1);
  assert.equal(view.lines[0].unsellableQuantity, 1);
  assert.equal(
    (
      await command('close', operator, {
        expectedVersion: '11',
        reason: 'Close',
      })
    ).status,
    403,
  );
  const closeKey = randomUUID(),
    close = { expectedVersion: '11', reason: 'Fully returned' };
  const closed = await ok('close', administrator, close, closeKey);
  assert.equal(closed.body.status, 'CANCELLED');
  assert.deepEqual(
    await command('close', administrator, close, closeKey),
    closed,
  );
  assert.equal(
    (
      await command('close', administrator, {
        expectedVersion: '12',
        reason: 'Again',
      })
    ).body.code,
    'INVALID_TRANSITION',
  );
  assert.equal(
    (
      await command('fail', operator, {
        expectedVersion: '12',
        reason: 'Again',
      })
    ).body.code,
    'INVALID_TRANSITION',
  );
  const refund = await admin.query(
    'SELECT amount_vnd::text,currency,reason_code,status FROM merchant.refund_obligations WHERE receipt_id=$1',
    [receipt],
  );
  assert.deepEqual(refund.rows, [
    {
      amount_vnd: '200',
      currency: 'VND',
      reason_code: 'FAILED_DELIVERY',
      status: 'REQUIRED',
    },
  ]);
  assert.equal(
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM merchant.stock_movements WHERE effect_type='RETURN' AND sku_id=$1",
        [sku],
      )
    ).rows[0].n,
    1,
  );
  const events = await admin.query(
    "SELECT event_type,count(*)::int AS n FROM merchant.business_events WHERE order_id=$1 AND event_type IN ('ShipmentFailed','ShipmentRetried','ReturnInspected','ReturnReceived','OrderCancelled','RefundRequired') GROUP BY event_type ORDER BY event_type",
    [id],
  );
  assert.deepEqual(events.rows, [
    { event_type: 'OrderCancelled', n: 1 },
    { event_type: 'RefundRequired', n: 1 },
    { event_type: 'ReturnInspected', n: 2 },
    { event_type: 'ReturnReceived', n: 1 },
    { event_type: 'ShipmentFailed', n: 2 },
    { event_type: 'ShipmentRetried', n: 1 },
  ]);
  assert.equal(
    (
      await admin.query(
        'SELECT count(*)::int AS n FROM merchant.business_events e LEFT JOIN merchant.business_event_deliveries d ON d.event_id=e.id WHERE e.order_id=$1 AND d.event_id IS NULL',
        [id],
      )
    ).rows[0].n,
    0,
  );
  assert.equal(
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM merchant.audit_events WHERE entity_id=$1 AND action IN ('shipment.fail','shipment.retry','return.inspect','return.close') AND outcome='SUCCESS'",
        [id],
      )
    ).rows[0].n,
    6,
  );
  console.log('M4 fulfillment exceptions PostgreSQL acceptance passed');
} finally {
  if (app) await app.close();
  if (admin) await admin.end();
  if (started) docker('rm', '-f', '-v', container);
}
