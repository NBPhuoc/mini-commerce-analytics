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
const container = `mec-m2-inventory-${randomBytes(8).toString('hex')}`;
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
    } catch (e) {
      await admin.end().catch(() => {});
      admin = undefined;
      if (attempt === 59) throw e;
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
  process.env.JWT_ISSUER = 'm2-inventory-fixture';
  process.env.JWT_AUDIENCE = 'm2-inventory-fixture';
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { InventoryModule } =
    await import('../../../apps/merchant-api/dist/modules/inventory/inventory.module.js');
  const { signAccessToken } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-token.js');
  const makeActor = async (role) => {
    const id = randomUUID();
    await admin.query(
      "INSERT INTO merchant.accounts (id,email_normalized,password_hash,display_name) VALUES ($1,$2,'synthetic','Synthetic')",
      [id, `${id}@example.invalid`],
    );
    await admin.query(
      'INSERT INTO merchant.account_roles (account_id,role_code) VALUES ($1,$2)',
      [id, role],
    );
    const session = await admin.query(
      "INSERT INTO merchant.sessions (account_id,expires_at) VALUES ($1,clock_timestamp()+interval '1 day') RETURNING id",
      [id],
    );
    return { id, sessionId: session.rows[0].id };
  };
  const operator = await makeActor('OPERATOR');
  const otherOperator = await makeActor('OPERATOR');
  const customer = await makeActor('CUSTOMER');
  const analyst = await makeActor('ANALYST');
  const administrator = await makeActor('ADMIN');
  const category = randomUUID(),
    product = randomUUID(),
    sku = randomUUID();
  await admin.query(
    "INSERT INTO merchant.categories (id,name) VALUES ($1,'Synthetic category')",
    [category],
  );
  await admin.query(
    "INSERT INTO merchant.products (id,category_id,name,description) VALUES ($1,$2,'Synthetic product','')",
    [product, category],
  );
  await admin.query(
    "INSERT INTO merchant.skus (id,product_id,code,attributes,price_vnd) VALUES ($1,$2,'SYNTHETIC-1','{}',100)",
    [sku, product],
  );
  await admin.query(
    'INSERT INTO merchant.inventory_balances (sku_id,physical,reserved) VALUES ($1,10,4)',
    [sku],
  );
  app = await NestFactory.create(InventoryModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1/admin/inventory`;
  const request = async (actor, path = '', body, key, correlationId) => {
    const response = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${signAccessToken(actor.id, actor.sessionId)}`,
        ...(correlationId ? { 'x-correlation-id': correlationId } : {}),
        ...(body
          ? { 'content-type': 'application/json', 'idempotency-key': key }
          : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  const command = (
    actor,
    delta,
    version,
    key = randomUUID(),
    reason = 'Synthetic stock count',
  ) =>
    request(
      actor,
      `/${sku}/adjustments`,
      {
        deltaPhysical: delta,
        expectedVersion: version,
        reason,
      },
      key,
    );
  const unsafeReasons = [
    'operator@example.invalid',
    'call 0912345678',
    'call 2025550123',
    'call 12025550123',
    'call (202)555-0123',
    'Bearer abc.def',
    'ghp_1234567890abcdef',
    'secret hunter2',
    'postgresql://merchant:SuperSecretPass123@db.example.invalid/app',
  ];
  const unsafeKeys = unsafeReasons.map(() => randomUUID());
  for (const [index, reason] of unsafeReasons.entries()) {
    const rejected = await command(operator, 1, '1', unsafeKeys[index], reason);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.code, 'INVALID_INPUT');
    assert.equal(JSON.stringify(rejected.body).includes(reason), false);
  }
  const rejectedReasonEffects = await admin.query(
    `SELECT jsonb_build_object(
    'balance',(SELECT jsonb_build_object('physical',physical,'reserved',reserved,'version',version::text) FROM merchant.inventory_balances WHERE sku_id=$1),
    'movements',(SELECT count(*)::int FROM merchant.stock_movements WHERE sku_id=$1),
    'operations',(SELECT count(*)::int FROM merchant.operation_keys WHERE actor_id=$2 AND action='inventory.adjust' AND key::text=ANY($3::text[])),
    'audits',(SELECT count(*)::int FROM merchant.audit_events WHERE actor_id=$2 AND action='inventory.adjust'),
    'journal',(SELECT count(*)::int FROM merchant.change_journal WHERE entity IN ('inventory_balance','stock_movement'))
  ) AS value`,
    [sku, operator.id, unsafeKeys],
  );
  assert.deepEqual(rejectedReasonEffects.rows[0].value, {
    balance: { physical: 10, reserved: 4, version: '1' },
    movements: 0,
    operations: 0,
    audits: 0,
    journal: 0,
  });
  assert.equal((await request(customer)).status, 403);
  assert.equal((await request(analyst)).status, 403);
  assert.equal((await command(customer, 1, '1')).status, 403);
  const list = await request(operator, '?lowStock=false');
  assert.equal(list.status, 200);
  assert.deepEqual(
    [
      list.body.items[0].physical,
      list.body.items[0].reserved,
      list.body.items[0].available,
      list.body.items[0].lowStockThreshold,
    ],
    [10, 4, 6, 5],
  );
  const rejectedKey = randomUUID();
  const rejected = await command(operator, -7, '1', rejectedKey);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.code, 'INSUFFICIENT_AVAILABLE');
  assert.deepEqual(await command(operator, -7, '1', rejectedKey), rejected);
  const key = randomUUID();
  const first = await command(operator, -2, '1', key);
  assert.equal(first.status, 200);
  assert.deepEqual(
    [
      first.body.balance.physical,
      first.body.balance.reserved,
      first.body.balance.available,
      first.body.balance.version,
    ],
    [8, 4, 4, '2'],
  );
  assert.equal(first.body.movement.effectType, 'ADJUSTMENT');
  const race = await Promise.all([
    command(operator, 1, '2'),
    command(otherOperator, 1, '2'),
  ]);
  assert.deepEqual(race.map((x) => x.status).sort(), [200, 409]);
  assert.deepEqual(await command(operator, -2, '1', key), first);
  assert.equal(
    (await command(operator, -1, '1', key)).body.code,
    'IDEMPOTENCY_CONFLICT',
  );
  assert.equal((await request(operator, `/${sku}/movements`)).body.total, 2);
  const ledger = await admin.query(
    'SELECT physical,reserved,version::text FROM merchant.inventory_balances WHERE sku_id=$1',
    [sku],
  );
  assert.deepEqual(ledger.rows[0], { physical: 9, reserved: 4, version: '3' });
  const journal = await admin.query(
    "SELECT revision,count(*)::int AS n FROM merchant.change_journal WHERE entity IN ('inventory_balance','stock_movement') GROUP BY revision ORDER BY revision",
  );
  assert.deepEqual(
    journal.rows.map((x) => x.n),
    [2, 2],
  );
  const audits = await admin.query(
    "SELECT actor_id,outcome,before_state,after_state,reason FROM merchant.audit_events WHERE action='inventory.adjust'",
  );
  assert(audits.rows.some((x) => x.outcome === 'INSUFFICIENT_AVAILABLE'));
  const successAudit = audits.rows.find(
    (x) => x.outcome === 'SUCCESS' && JSON.parse(x.after_state).version === '2',
  );
  assert(successAudit);
  assert.deepEqual(JSON.parse(successAudit.before_state), {
    physical: 10,
    reserved: 4,
    version: '1',
  });
  assert.deepEqual(JSON.parse(successAudit.after_state), {
    physical: 8,
    reserved: 4,
    version: '2',
  });
  assert.equal(successAudit.reason, 'Synthetic stock count');
  assert.equal(successAudit.actor_id, operator.id);
  await admin.query(
    'REVOKE INSERT ON merchant.audit_events FROM merchant_runtime',
  );
  const failed = await command(operator, 1, '3');
  assert.equal(failed.status, 500);
  await admin.query(
    'GRANT INSERT ON merchant.audit_events TO merchant_runtime',
  );
  assert.equal(
    (
      await admin.query(
        'SELECT version::text FROM merchant.inventory_balances WHERE sku_id=$1',
        [sku],
      )
    ).rows[0].version,
    '3',
  );
  await admin.query(
    "DELETE FROM merchant.account_roles WHERE account_id=$1 AND role_code='OPERATOR'",
    [operator.id],
  );
  assert.equal((await command(operator, 1, '3')).status, 403);
  const simultaneousKey = randomUUID();
  const duplicates = await Promise.all([
    command(administrator, 1, '3', simultaneousKey),
    command(administrator, 1, '3', simultaneousKey),
  ]);
  assert.equal(duplicates[0].status, 200);
  assert.deepEqual(duplicates[1], duplicates[0]);
  assert.equal(
    (await request(administrator, `/${sku}/movements`)).body.total,
    3,
  );
  const safeCorrelation = randomUUID();
  const anomalyKey = randomUUID();
  const balanceBeforeAnomaly = duplicates[0].body.balance;
  // Only the disposable PostgreSQL fixture can contain this legacy corruption.
  await admin.query(
    'ALTER TABLE merchant.inventory_balances DROP CONSTRAINT inventory_balances_quantities_check',
  );
  await admin.query(
    'UPDATE merchant.inventory_balances SET physical=0 WHERE sku_id=$1',
    [sku],
  );
  const anomalyState = async () =>
    (
      await admin.query(
        `SELECT jsonb_build_object(
    'balance',(SELECT to_jsonb(b) FROM merchant.inventory_balances b WHERE b.sku_id=$1),
    'movement',(SELECT count(*) FROM merchant.stock_movements WHERE sku_id=$1),
    'key',(SELECT count(*) FROM merchant.operation_keys WHERE key=$2),
    'audit',(SELECT count(*) FROM merchant.audit_events WHERE entity_id=$1),
    'journal',(SELECT count(*) FROM merchant.change_journal)
  ) AS value`,
        [sku, anomalyKey],
      )
    ).rows[0].value;
  const corrupted = await anomalyState();
  const logs = [];
  const errorLog = console.error;
  let rejectedAnomaly;
  try {
    console.error = (value) => logs.push(value);
    rejectedAnomaly = await request(
      administrator,
      `/${sku}/adjustments`,
      {
        deltaPhysical: 1,
        expectedVersion: balanceBeforeAnomaly.version,
        reason: 'fixture-reason-do-not-log',
      },
      anomalyKey,
      safeCorrelation,
    );
  } finally {
    console.error = errorLog;
  }
  assert.equal(rejectedAnomaly.status, 500);
  assert.deepEqual(await anomalyState(), corrupted);
  assert.deepEqual(
    logs.map((log) => JSON.parse(log)),
    [
      {
        severity: 'ERROR',
        event: 'inventory.invariant_violation',
        sku_id: sku,
        correlation_id: safeCorrelation,
      },
    ],
  );
  await admin.query(
    'UPDATE merchant.inventory_balances SET physical=$2 WHERE sku_id=$1',
    [sku, balanceBeforeAnomaly.physical],
  );
  await admin.query(
    'ALTER TABLE merchant.inventory_balances ADD CONSTRAINT inventory_balances_quantities_check CHECK (physical >= 0 AND reserved >= 0 AND reserved <= physical)',
  );
  console.log(
    'PASS redacted inventory invariant signal; balance, idempotency, audit and journal rolled back',
  );
  console.log('M2 inventory isolated PostgreSQL integration passed');
} finally {
  if (app) await app.close();
  if (admin) await admin.end();
  if (started) docker('rm', '-f', '-v', container);
}
