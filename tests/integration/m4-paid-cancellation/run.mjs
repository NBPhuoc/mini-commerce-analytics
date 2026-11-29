import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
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
const container = `mec-m4-cancel-${randomBytes(8).toString('hex')}`;
function docker(...args) {
  const r = spawnSync('docker', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: passwords.postgres },
  });
  if (r.status !== 0) throw new Error(`docker ${args[0]}: ${r.stderr}`);
  return r.stdout.trim();
}
function run(file, env) {
  const r = spawnSync(process.execPath, [file], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (r.status !== 0) throw new Error(`${file}: ${r.stderr}`);
}
let started = false,
  nativeDir,
  nativeStarted = false,
  admin,
  app,
  pool;
try {
  let port;
  if (process.env.M4_TEST_NATIVE_POSTGRES === '1') {
    nativeDir = mkdtempSync(join(tmpdir(), 'm4-cancel-pg-'));
    const probe = createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const init = spawnSync(
      'initdb',
      ['-D', nativeDir, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8'],
      { encoding: 'utf8' },
    );
    if (init.status !== 0) throw new Error(`initdb failed: ${init.stderr}`);
    const start = spawnSync(
      'pg_ctl',
      [
        '-D',
        nativeDir,
        '-l',
        join(nativeDir, 'server.log'),
        '-o',
        `-h 127.0.0.1 -p ${port} -c track_commit_timestamp=on`,
        '-w',
        'start',
      ],
      { stdio: 'ignore' },
    );
    if (start.status !== 0) throw new Error('pg_ctl start failed');
    nativeStarted = true;
  } else {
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
    port = docker('port', container, '5432/tcp').split(':').at(-1);
  }
  const url = (role) =>
    `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/postgres`;
  for (let i = 0; i < 60; i++) {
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
    JWT_ISSUER: 'm4-cancel',
    JWT_AUDIENCE: 'm4-cancel',
  });
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { OrderLifecycleModule } =
    await import('../../../apps/merchant-api/dist/modules/orders/order-lifecycle.module.js');
  const { FulfillmentService } =
    await import('../../../apps/merchant-api/dist/modules/fulfillment/fulfillment.module.js');
  const { CaptureService } =
    await import('../../../apps/merchant-api/dist/modules/settlement/capture.service.js');
  const { signAccessToken } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-token.js');
  pool = new pg.Pool({ connectionString: url('merchant_runtime') });
  const capture = new CaptureService(pool, 'merchant-test');
  const fulfillment = new FulfillmentService(pool);
  async function actor(role, index) {
    const accountId = randomUUID();
    await admin.query(
      "INSERT INTO merchant.accounts (id,email_normalized,password_hash,display_name) VALUES ($1,$2,'synthetic','Synthetic')",
      [accountId, `cancel${index}@example.invalid`],
    );
    await admin.query(
      'INSERT INTO merchant.account_roles (account_id,role_code) VALUES ($1,$2)',
      [accountId, role],
    );
    const sessionId = (
      await admin.query(
        "INSERT INTO merchant.sessions (account_id,expires_at) VALUES ($1,clock_timestamp()+interval '1 day') RETURNING id",
        [accountId],
      )
    ).rows[0].id;
    return {
      accountId,
      sessionId,
      token: signAccessToken(accountId, sessionId),
    };
  }
  const owner = await actor('CUSTOMER', 1),
    other = await actor('CUSTOMER', 2),
    administrator = await actor('ADMIN', 3),
    operator = await actor('OPERATOR', 4);
  await admin.query(
    "INSERT INTO merchant.account_roles (account_id,role_code) VALUES ($1,'OPERATOR')",
    [owner.accountId],
  );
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
    'INSERT INTO merchant.inventory_balances (sku_id,physical,reserved) VALUES ($1,100,0)',
    [sku],
  );
  await admin.query(
    "INSERT INTO merchant.addresses (id,account_id,recipient,phone,locality,detail) VALUES ($1,$2,'Synthetic','12345678','Local','Synthetic')",
    [address, owner.accountId],
  );
  await admin.query(
    'INSERT INTO merchant.carts (id,account_id) VALUES ($1,$2)',
    [cart, owner.accountId],
  );
  const foreignAddress = randomUUID(),
    foreignCart = randomUUID();
  await admin.query(
    "INSERT INTO merchant.addresses (id,account_id,recipient,phone,locality,detail) VALUES ($1,$2,'Synthetic','12345678','Local','Synthetic')",
    [foreignAddress, other.accountId],
  );
  await admin.query(
    'INSERT INTO merchant.carts (id,account_id) VALUES ($1,$2)',
    [foreignCart, other.accountId],
  );
  async function paidOrder(paid = true, customer = owner) {
    const quote = randomUUID(),
      orderId = randomUUID(),
      line = randomUUID(),
      reservation = randomUUID();
    await admin.query(
      `INSERT INTO merchant.checkout_quotes (id,account_id,cart_id,cart_version,address_id,address_version,settings_version,recipient,phone,locality,address_detail,lines,subtotal_vnd,shipping_fee_vnd,total_vnd,fingerprint,issued_at,expires_at) SELECT $1,$2,$3,1,$4,1,1,'Synthetic','12345678','Local','Synthetic','[{}]',100,0,100,$5,t,t+interval '10 minutes' FROM (SELECT clock_timestamp() t) c`,
      [
        quote,
        customer.accountId,
        customer === owner ? cart : foreignCart,
        customer === owner ? address : foreignAddress,
        'a'.repeat(64),
      ],
    );
    await admin.query(
      `INSERT INTO merchant.orders (id,code,account_id,quote_id,recipient,phone,locality,address_detail,subtotal_vnd,shipping_fee_vnd,total_vnd,created_at,updated_at,payment_deadline) SELECT $1,$2,$3,$4,'Synthetic','12345678','Local','Synthetic',100,0,100,t,t,t+interval '15 minutes' FROM (SELECT clock_timestamp() t) c`,
      [orderId, randomUUID(), customer.accountId, quote],
    );
    await admin.query(
      "INSERT INTO merchant.order_lines (id,order_id,sku_id,product_id,category_id,product_name,category_name,sku_code,attributes,quantity,unit_price_vnd,line_total_vnd) VALUES ($1,$2,$3,$4,$5,'Product','Category','SKU-1','{}',1,100,100)",
      [line, orderId, sku, product, category],
    );
    await admin.query(
      'INSERT INTO merchant.reservations (id,order_line_id,quantity,expires_at) SELECT $1,$2,1,payment_deadline FROM merchant.orders WHERE id=$3',
      [reservation, line, orderId],
    );
    const obligation = (
      await admin.query(
        'INSERT INTO merchant.payment_obligations (order_id,amount_vnd) VALUES ($1,100) RETURNING id',
        [orderId],
      )
    ).rows[0].id;
    await admin.query(
      'UPDATE merchant.inventory_balances SET reserved=reserved+1 WHERE sku_id=$1',
      [sku],
    );
    if (!paid) return { orderId, reservation };
    const attemptRef = randomUUID(),
      transactionId = randomUUID();
    await admin.query(
      'INSERT INTO merchant.payment_attempts (obligation_id,attempt_ref,idempotency_key,provider_transaction_ref) VALUES ($1,$2,$3,$4)',
      [obligation, attemptRef, randomUUID(), transactionId],
    );
    const result = await capture.accept(
      {
        merchantId: 'merchant-test',
        orderRef: orderId,
        attemptRef,
        transactionId,
        receiptId: randomUUID(),
        amount: '100',
        currency: 'VND',
        providerEventAt: new Date().toISOString(),
      },
      { kind: 'QUERY' },
    );
    assert.equal(result.disposition, 'SETTLEMENT');
    return { orderId, reservation, receiptId: result.receiptId };
  }
  app = await NestFactory.create(OrderLifecycleModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
  async function post(path, who, body, key = randomUUID()) {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${who.token}`,
        'content-type': 'application/json',
        'idempotency-key': key,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  async function effects(item) {
    return (
      await admin.query(
        `SELECT o.status,p.status AS payment,r.status AS reservation,ro.amount_vnd::text,ro.status AS refund,s.status AS shipment FROM merchant.orders o JOIN merchant.payment_obligations p ON p.order_id=o.id JOIN merchant.reservations r ON r.id=$2 LEFT JOIN merchant.refund_obligations ro ON ro.receipt_id=p.settling_receipt_id LEFT JOIN merchant.shipments s ON s.order_id=o.id WHERE o.id=$1`,
        [item.orderId, item.reservation],
      )
    ).rows[0];
  }
  // T57: one explicit Customer + Operator session retains ownership and no Admin grant.
  const foreign = await paidOrder(false, other);
  const unionOwn = await paidOrder(false);
  const get = async (path, who) => {
    const response = await fetch(base + path, {
      headers: { authorization: `Bearer ${who.token}` },
    });
    return { status: response.status, body: await response.json() };
  };
  const ownRead = await get(`/orders/${unionOwn.orderId}`, owner);
  assert.equal(ownRead.status, 200);
  assert.equal(ownRead.body.id, unionOwn.orderId);
  assert.equal((await get(`/orders/${foreign.orderId}`, owner)).status, 404);
  const operations = await get('/admin/orders', owner);
  assert.equal(operations.status, 200);
  assert(operations.body.items.some((entry) => entry.id === foreign.orderId));
  const snapshot = async () => {
    const tables = [
      'orders',
      'order_lines',
      'reservations',
      'payment_obligations',
      'cancellation_requests',
      'payment_attempts',
      'receipts',
      'refund_obligations',
      'inventory_balances',
      'stock_movements',
      'audit_events',
      'change_journal',
      'business_events',
      'business_event_deliveries',
      'notifications',
      'notification_attempts',
      'operation_keys',
    ];
    const state = {};
    for (const table of tables) {
      state[table] = (
        await admin.query(
          `SELECT COALESCE(jsonb_agg(row_data ORDER BY row_data::text), '[]'::jsonb) AS rows FROM (SELECT to_jsonb(t) AS row_data FROM merchant.${table} t) s`,
        )
      ).rows[0].rows;
    }
    return state;
  };
  const auditFailureOrder = await paidOrder(false);
  const beforeAuditFailure = await snapshot();
  await admin.query(`
    CREATE FUNCTION merchant.reject_test_audit_failure() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.action = 'order.cancel' THEN
        RAISE EXCEPTION 'synthetic critical audit failure';
      END IF;
      RETURN NEW;
    END
    $$
  `);
  await admin.query(`
    CREATE TRIGGER reject_test_audit_failure
    BEFORE INSERT ON merchant.audit_events
    FOR EACH ROW EXECUTE FUNCTION merchant.reject_test_audit_failure()
  `);
  try {
    const result = await post(
      `/orders/${auditFailureOrder.orderId}/cancel`,
      owner,
      { expectedVersion: '1', reason: 'Synthetic audit rollback' },
    );
    assert.equal(result.status, 500);
    assert.deepEqual(await snapshot(), beforeAuditFailure);
  } finally {
    await admin.query(
      'DROP TRIGGER reject_test_audit_failure ON merchant.audit_events',
    );
    await admin.query('DROP FUNCTION merchant.reject_test_audit_failure()');
  }
  const beforeDenials = await snapshot();
  const missing = randomUUID();
  for (const target of [foreign.orderId, missing]) {
    for (const suffix of ['cancel', 'cancellation-requests']) {
      const result = await post(`/orders/${target}/${suffix}`, owner, {
        expectedVersion: '1',
        reason: 'Synthetic denial',
      });
      assert.equal(result.status, 404);
      assert.equal(result.body.code, 'NOT_FOUND');
      assert.deepEqual(await snapshot(), beforeDenials);
    }
  }
  for (const suffix of [
    'actions/cancel',
    `cancellation-requests/${randomUUID()}/approve`,
    `cancellation-requests/${randomUUID()}/reject`,
  ]) {
    const result = await post(
      `/admin/orders/${missing}/${suffix}`,
      administrator,
      {
        expectedVersion: '1',
        reason: 'Synthetic denial',
      },
    );
    assert.equal(result.status, 404);
    assert.equal(result.body.code, 'NOT_FOUND');
    assert.deepEqual(await snapshot(), beforeDenials);
  }
  assert.equal(
    (
      await post(`/admin/orders/${foreign.orderId}/actions/cancel`, owner, {
        expectedVersion: '1',
        reason: 'Synthetic denial',
      })
    ).status,
    403,
  );
  assert.equal((await get(`/orders/${foreign.orderId}`, owner)).status, 404);
  assert.deepEqual(await snapshot(), beforeDenials);
  for (const [suffix, action, requestId] of [
    ['cancel', 'order.cancelOwn', undefined],
    ['cancellation-requests', 'order.requestCancellation', null],
  ]) {
    const key = randomUUID();
    const input = { expectedVersion: '999', reason: 'Synthetic conflict' };
    const path = `/orders/${unionOwn.orderId}/${suffix}`;
    const failure = await post(path, owner, input, key);
    assert.equal(failure.status, 409);
    assert.deepEqual(await post(path, owner, input, key), failure);
    const conflict = await post(
      `/orders/${foreign.orderId}/${suffix}`,
      owner,
      input,
      key,
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'IDEMPOTENCY_CONFLICT');

    const historicalKey = randomUUID();
    const payload =
      requestId === undefined
        ? { orderId: foreign.orderId, ...input }
        : { orderId: foreign.orderId, requestId, ...input };
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(payload))
      .digest('hex');
    const historicalResponse = {
      code: 'NOT_FOUND',
      message: 'Historical failure',
    };
    await admin.query(
      `INSERT INTO merchant.operation_keys (actor_id,action,key,fingerprint,outcome,result_ref,result_body)
       VALUES ($1,$2,$3,$4,'NOT_FOUND',$5,$6::jsonb)`,
      [
        owner.accountId,
        action,
        historicalKey,
        fingerprint,
        randomUUID(),
        JSON.stringify({ response: historicalResponse, status: 404 }),
      ],
    );
    const historical = await post(
      `/orders/${foreign.orderId}/${suffix}`,
      owner,
      input,
      historicalKey,
    );
    assert.equal(historical.status, 404);
    assert.deepEqual(historical.body, historicalResponse);
    const historicalConflict = await post(path, owner, input, historicalKey);
    assert.equal(historicalConflict.status, 409);
    assert.equal(historicalConflict.body.code, 'IDEMPOTENCY_CONFLICT');
  }
  assert.equal(
    (
      await post(`/orders/${unionOwn.orderId}/cancel`, owner, {
        expectedVersion: '1',
      })
    ).status,
    200,
  );
  assert.equal((await effects(unionOwn)).reservation, 'RELEASED');
  const expiring = await paidOrder(false);
  assert.equal((await get(`/orders/${expiring.orderId}`, owner)).status, 200);
  await admin.query(
    "UPDATE merchant.sessions SET created_at = clock_timestamp() - interval '2 seconds', expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
    [owner.sessionId],
  );
  const beforeExpiryDenials = await snapshot();
  assert.equal((await get(`/orders/${expiring.orderId}`, owner)).status, 401);
  assert.equal((await get('/admin/orders', owner)).status, 401);
  assert.equal(
    (
      await post(`/orders/${expiring.orderId}/cancel`, owner, {
        expectedVersion: '1',
      })
    ).status,
    401,
  );
  assert.deepEqual(await snapshot(), beforeExpiryDenials);
  // Preserve the original scenarios, which use this actor's existing token.
  await admin.query(
    "UPDATE merchant.sessions SET expires_at = clock_timestamp() + interval '1 day' WHERE id = $1",
    [owner.sessionId],
  );
  const unpaid = await paidOrder(false);
  const unpaidCancel = await post(`/orders/${unpaid.orderId}/cancel`, owner, {
    expectedVersion: '1',
  });
  assert.equal(unpaidCancel.status, 200, JSON.stringify(unpaidCancel.body));
  assert.deepEqual(await effects(unpaid), {
    status: 'CANCELLED',
    payment: 'UNPAID',
    reservation: 'RELEASED',
    amount_vnd: null,
    refund: null,
    shipment: null,
  });
  const direct = await paidOrder(),
    path = `/orders/${direct.orderId}/cancel`,
    key = randomUUID(),
    body = { expectedVersion: '2' };
  assert.equal((await post(path, other, body)).status, 404);
  const [first, replay] = await Promise.all([
    post(path, owner, body, key),
    post(path, owner, body, key),
  ]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first, replay);
  assert.equal(first.body.paymentStatus, 'SETTLED');
  assert.deepEqual(await effects(direct), {
    status: 'CANCELLED',
    payment: 'SETTLED',
    reservation: 'RELEASED',
    amount_vnd: '100',
    refund: 'REQUIRED',
    shipment: null,
  });
  assert.equal(
    (await post(path, owner, { ...body, reason: 'changed' }, key)).body.code,
    'IDEMPOTENCY_CONFLICT',
  );
  const item = await paidOrder();
  await fulfillment.dispatch(operator, item.orderId, randomUUID(), 'confirm', {
    expectedVersion: '2',
    reason: null,
    trackingRef: null,
  });
  const requested = await post(
    `/orders/${item.orderId}/cancellation-requests`,
    owner,
    { expectedVersion: '3', reason: 'Changed plans' },
  );
  assert.equal(requested.status, 200, JSON.stringify(requested.body));
  const queue = await fetch(
    `${base}/admin/orders/cancellation-requests/pending`,
    { headers: { authorization: `Bearer ${administrator.token}` } },
  );
  assert.equal(queue.status, 200);
  assert.equal(
    (await queue.json()).some((row) => row.id === requested.body.id),
    true,
  );
  await fulfillment.dispatch(operator, item.orderId, randomUUID(), 'prepare', {
    expectedVersion: requested.body.orderVersion,
    reason: null,
    trackingRef: null,
  });
  const packed = await fulfillment.dispatch(
    operator,
    item.orderId,
    randomUUID(),
    'pack',
    { expectedVersion: '5', reason: null, trackingRef: null },
  );
  await assert.rejects(
    fulfillment.dispatch(operator, item.orderId, randomUUID(), 'handover', {
      expectedVersion: packed.version,
      reason: null,
      trackingRef: null,
    }),
    (e) => e.getResponse().code === 'INVALID_TRANSITION',
  );
  assert.equal(
    (
      await post(
        `/admin/orders/${item.orderId}/cancellation-requests/${requested.body.id}/approve`,
        operator,
        { expectedVersion: packed.version, reason: 'Approved' },
      )
    ).status,
    403,
  );
  const rejected = await post(
    `/admin/orders/${item.orderId}/cancellation-requests/${requested.body.id}/reject`,
    administrator,
    { expectedVersion: packed.version, reason: 'Not eligible' },
  );
  assert.equal((await effects(item)).reservation, 'ACTIVE');
  assert.equal((await effects(item)).refund, null);
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  const again = await post(
    `/orders/${item.orderId}/cancellation-requests`,
    owner,
    { expectedVersion: rejected.body.orderVersion, reason: 'Changed plans' },
  );
  assert.equal(again.status, 200, JSON.stringify(again.body));
  const approveKey = randomUUID(),
    approvePath = `/admin/orders/${item.orderId}/cancellation-requests/${again.body.id}/approve`,
    approveBody = {
      expectedVersion: again.body.orderVersion,
      reason: 'Approved',
    };
  const approved = await post(
    approvePath,
    administrator,
    approveBody,
    approveKey,
  );
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.deepEqual(
    await post(approvePath, administrator, approveBody, approveKey),
    approved,
  );
  assert.deepEqual(await effects(item), {
    status: 'CANCELLED',
    payment: 'SETTLED',
    reservation: 'RELEASED',
    amount_vnd: '100',
    refund: 'REQUIRED',
    shipment: 'PACKED',
  });
  const counts = await admin.query(
    `SELECT (SELECT count(*)::int FROM merchant.refund_obligations WHERE receipt_id=$1) AS refunds,
      (SELECT count(*)::int FROM merchant.stock_movements WHERE effect_type='RELEASE' AND effect_ref=$2) AS releases,
      (SELECT count(*)::int FROM merchant.stock_movements WHERE effect_type='CONSUME' AND effect_ref=$2) AS consumes`,
    [item.receiptId, item.reservation],
  );
  assert.deepEqual(counts.rows[0], { refunds: 1, releases: 1, consumes: 0 });
  const race = await paidOrder();
  await fulfillment.dispatch(operator, race.orderId, randomUUID(), 'confirm', {
    expectedVersion: '2',
    reason: null,
    trackingRef: null,
  });
  await fulfillment.dispatch(operator, race.orderId, randomUUID(), 'prepare', {
    expectedVersion: '3',
    reason: null,
    trackingRef: null,
  });
  const racePacked = await fulfillment.dispatch(
    operator,
    race.orderId,
    randomUUID(),
    'pack',
    { expectedVersion: '4', reason: null, trackingRef: null },
  );
  const [requestRace, handoverRace] = await Promise.all([
    post(`/orders/${race.orderId}/cancellation-requests`, owner, {
      expectedVersion: racePacked.version,
      reason: 'Changed plans',
    }),
    fulfillment
      .dispatch(operator, race.orderId, randomUUID(), 'handover', {
        expectedVersion: racePacked.version,
        reason: null,
        trackingRef: null,
      })
      .then(
        () => ({ success: true }),
        (error) => ({ success: false, code: error.getResponse().code }),
      ),
  ]);
  assert.notEqual(requestRace.status === 200, handoverRace.success);
  const raceEffects = await effects(race);
  if (requestRace.status === 200) {
    assert.ok(['CONFLICT', 'INVALID_TRANSITION'].includes(handoverRace.code));
    assert.equal(raceEffects.status, 'PROCESSING');
    assert.equal(raceEffects.reservation, 'ACTIVE');
  } else {
    assert.equal(requestRace.status, 409);
    assert.equal(raceEffects.status, 'IN_FULFILLMENT');
    assert.equal(raceEffects.reservation, 'CONSUMED');
  }
  console.log('M4 paid cancellation PostgreSQL acceptance passed');
} finally {
  if (app) await app.close();
  if (pool) await pool.end();
  if (admin) await admin.end();
  if (started) docker('rm', '-f', '-v', container);
  if (nativeStarted)
    spawnSync('pg_ctl', ['-D', nativeDir, '-m', 'fast', '-w', 'stop'], {
      encoding: 'utf8',
    });
  if (nativeDir) rmSync(nativeDir, { recursive: true, force: true });
}
