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
const container = `mec-m4-capture-${randomBytes(8).toString('hex')}`;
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
const url = (role, port) =>
  `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/postgres`;
let started = false,
  admin,
  pool;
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
  pool = new pg.Pool({ connectionString: url('merchant_runtime', port) });
  const { CaptureService } =
    await import('../../../apps/merchant-api/dist/modules/settlement/capture.service.js');
  const service = new CaptureService(pool, 'merchant-test');
  const owner = randomUUID(),
    address = randomUUID(),
    cart = randomUUID();
  await admin.query(
    "INSERT INTO merchant.accounts(id,email_normalized,password_hash,display_name) VALUES ($1,'capture@example.invalid','synthetic','Synthetic')",
    [owner],
  );
  await admin.query(
    "INSERT INTO merchant.addresses(id,account_id,recipient,phone,locality,detail) VALUES ($1,$2,'Synthetic','12345678','Local','Synthetic')",
    [address, owner],
  );
  await admin.query(
    'INSERT INTO merchant.carts(id,account_id) VALUES ($1,$2)',
    [cart, owner],
  );
  async function fixture(late = false) {
    const quote = randomUUID(),
      order = randomUUID(),
      attempt = randomUUID(),
      tx = randomUUID();
    await admin.query(
      `INSERT INTO merchant.checkout_quotes(id,account_id,cart_id,cart_version,address_id,address_version,settings_version,recipient,phone,locality,address_detail,lines,subtotal_vnd,shipping_fee_vnd,total_vnd,fingerprint,issued_at,expires_at) SELECT $1,$2,$3,1,$4,1,1,'Synthetic','12345678','Local','Synthetic','[{}]',100,0,100,$5,t,t+interval '10 minutes' FROM (SELECT clock_timestamp() t) c`,
      [quote, owner, cart, address, 'a'.repeat(64)],
    );
    await admin.query(
      `INSERT INTO merchant.orders(id,code,account_id,quote_id,recipient,phone,locality,address_detail,subtotal_vnd,shipping_fee_vnd,total_vnd,created_at,updated_at,payment_deadline) SELECT $1,$2,$3,$4,'Synthetic','12345678','Local','Synthetic',100,0,100,t,t,t+interval '15 minutes' FROM (SELECT clock_timestamp()-($5::int * interval '20 minutes') t) c`,
      [order, randomUUID(), owner, quote, late ? 1 : 0],
    );
    const obligation = (
      await admin.query(
        'INSERT INTO merchant.payment_obligations(order_id,amount_vnd) VALUES ($1,100) RETURNING id',
        [order],
      )
    ).rows[0].id;
    await admin.query(
      'INSERT INTO merchant.payment_attempts(obligation_id,attempt_ref,idempotency_key,provider_transaction_ref) VALUES ($1,$2,$3,$4)',
      [obligation, attempt, randomUUID(), tx],
    );
    return {
      merchantId: 'merchant-test',
      orderRef: order,
      attemptRef: attempt,
      transactionId: tx,
      receiptId: randomUUID(),
      amount: '100',
      currency: 'VND',
      providerEventAt: new Date().toISOString(),
    };
  }
  const first = await fixture(),
    source = { kind: 'WEBHOOK', eventId: randomUUID() };
  const [a, b] = await Promise.all([
    service.accept(first, source),
    service.accept(first, source),
  ]);
  assert.equal(a.disposition, 'SETTLEMENT');
  assert.deepEqual(a, b);
  assert.deepEqual(await service.reconcile(a.ingressId), a);
  const state = await admin.query(
    'SELECT o.status,p.status AS payment FROM merchant.orders o JOIN merchant.payment_obligations p ON p.order_id=o.id WHERE o.id=$1',
    [first.orderRef],
  );
  assert.deepEqual(state.rows[0], {
    status: 'AWAITING_CONFIRMATION',
    payment: 'SETTLED',
  });
  assert.equal(
    (await service.accept({ ...first, amount: '99' }, source)).reason,
    'EVENT_CONFLICT',
  );
  assert.equal(
    (
      await service.accept(
        { ...first, receiptId: randomUUID() },
        { kind: 'QUERY' },
      )
    ).disposition,
    'EXCESS',
  );
  const duplicate = await service.accept(first, { kind: 'QUERY' });
  assert.equal(duplicate.receiptId, a.receiptId);
  assert.equal(
    (await service.accept({ ...first, amount: '99' }, { kind: 'QUERY' }))
      .reason,
    'RECEIPT_CONFLICT',
  );
  const boundary = await fixture();
  const ingress = randomUUID();
  await admin.query(
    `INSERT INTO merchant.payment_ingress(id,obligation_id,attempt_id,source,provider_receipt_ref,amount_vnd,currency,provider_effective_at,fingerprint)
    SELECT $1,p.id,a.id,'QUERY',$2,100,'VND',$3,$4 FROM merchant.payment_obligations p JOIN merchant.payment_attempts a ON a.obligation_id=p.id WHERE p.order_id=$5`,
    [
      ingress,
      boundary.receiptId,
      boundary.providerEventAt,
      'b'.repeat(64),
      boundary.orderRef,
    ],
  );
  await admin.query('SELECT merchant.materialize_payment_ingress($1)', [
    ingress,
  ]);
  await admin.query(
    `UPDATE merchant.orders SET payment_deadline=c.committed_at,created_at=c.committed_at-interval '15 minutes' FROM merchant.payment_ingress_commits c WHERE orders.id=$1 AND c.ingress_id=$2`,
    [boundary.orderRef, ingress],
  );
  assert.equal((await service.reconcile(ingress)).disposition, 'LATE');
  const lost = await fixture(),
    lostIngress = randomUUID();
  await admin.query(
    `INSERT INTO merchant.payment_ingress(id,obligation_id,attempt_id,source,provider_receipt_ref,amount_vnd,currency,provider_effective_at,fingerprint,acceptance_xid)
    SELECT $1,p.id,a.id,'QUERY',$2,100,'VND',$3,$4,'4294967296' FROM merchant.payment_obligations p JOIN merchant.payment_attempts a ON a.obligation_id=p.id WHERE p.order_id=$5`,
    [
      lostIngress,
      lost.receiptId,
      lost.providerEventAt,
      'c'.repeat(64),
      lost.orderRef,
    ],
  );
  assert.equal(
    (await service.reconcile(lostIngress)).reason,
    'COMMIT_TIMESTAMP_UNAVAILABLE',
  );
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(message);
  const late = await fixture(true);
  const lateResult = await service.accept(late, { kind: 'QUERY' });
  assert.equal(lateResult.disposition, 'LATE');
  assert.deepEqual(await service.reconcile(lateResult.ingressId), lateResult);
  console.warn = originalWarn;
  const attemptId = (
    await admin.query(
      `SELECT a.id FROM merchant.payment_attempts a
     JOIN merchant.payment_obligations p ON p.id=a.obligation_id WHERE p.order_id=$1`,
      [late.orderRef],
    )
  ).rows[0].id;
  assert.deepEqual(
    warnings.map((message) => JSON.parse(message)),
    [
      {
        event: 'payment.capture_late',
        orderId: late.orderRef,
        attemptId,
      },
    ],
  );
  const mismatch = await fixture();
  assert.equal(
    (await service.accept({ ...mismatch, amount: '99' }, { kind: 'QUERY' }))
      .disposition,
    'MISMATCH',
  );
  assert.equal(
    (await service.accept({ ...mismatch, currency: 'USD' }, { kind: 'QUERY' }))
      .reason,
    'INVALID_CURRENCY',
  );
  assert.equal(
    (
      await service.accept(
        { ...mismatch, transactionId: randomUUID() },
        { kind: 'QUERY' },
      )
    ).reason,
    'INVALID_IDENTITY',
  );
  const counts = await admin.query(
    `SELECT (SELECT count(*)::int FROM merchant.receipts) receipts,(SELECT count(*)::int FROM merchant.refund_obligations) refunds,(SELECT count(*)::int FROM merchant.business_event_deliveries) deliveries`,
  );
  assert.deepEqual(counts.rows[0], { receipts: 5, refunds: 4, deliveries: 14 });
  console.log('M4 capture PostgreSQL integration passed');
} finally {
  if (pool) await pool.end();
  if (admin) await admin.end();
  if (started) docker('rm', '-f', '-v', container);
}
