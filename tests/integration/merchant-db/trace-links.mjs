import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from '../../../packages/merchant-db/node_modules/pg/lib/index.js';
import { readMigrationFiles } from '../../../packages/merchant-db/node_modules/drizzle-orm/migrator.js';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };

const secret = () => randomBytes(24).toString('hex');
const passwords = Object.fromEntries(
  [
    'postgres',
    'merchant_migrator',
    'merchant_runtime',
    'merchant_extractor',
    'merchant_tracing',
    'mock_migrator',
    'mock_runtime',
  ].map((role) => [role, secret()]),
);
const container = `mec-trace-proof-${secret().slice(0, 12)}`;
const docker = (...args) => {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: passwords.postgres },
  });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
};
const migrations = readMigrationFiles({
  migrationsFolder: fileURLToPath(
    new URL(
      '../../../packages/merchant-db/migrations/merchant',
      import.meta.url,
    ),
  ),
});
const clients = [];
let started = false;
try {
  const image = pins.images.postgres;
  docker(
    'run',
    '--pull=never',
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
  const url = (role) =>
    `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/postgres`;
  let admin;
  for (let i = 0; i < 60; i++) {
    admin = new pg.Client({ connectionString: url('postgres') });
    try {
      await admin.connect();
      break;
    } catch (error) {
      await admin.end().catch(() => {});
      if (i === 59) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  clients.push(admin);
  const env = {
    ...process.env,
    APP_ENV: 'test',
    BOOTSTRAP_ADMIN_DATABASE_URL: url('postgres'),
    MERCHANT_MIGRATOR_PASSWORD: passwords.merchant_migrator,
    MERCHANT_RUNTIME_PASSWORD: passwords.merchant_runtime,
    MERCHANT_EXTRACTOR_PASSWORD: passwords.merchant_extractor,
    MERCHANT_TRACING_PASSWORD: passwords.merchant_tracing,
    MOCK_MIGRATOR_PASSWORD: passwords.mock_migrator,
    MOCK_RUNTIME_PASSWORD: passwords.mock_runtime,
  };
  const bootstrap = spawnSync(
    process.execPath,
    ['infra/postgres/oltp/bootstrap.mjs'],
    { env, encoding: 'utf8' },
  );
  assert.equal(bootstrap.status, 0, bootstrap.stderr);
  const connect = async (role) => {
    const client = new pg.Client({ connectionString: url(role) });
    await client.connect();
    clients.push(client);
    return client;
  };
  const migrator = await connect('merchant_migrator');
  const extractor = await connect('merchant_extractor');
  const tracer = await connect('merchant_tracing');
  for (const migration of migrations.slice(0, 15))
    for (const sql of migration.sql) await migrator.query(sql);
  const ids = Array.from({ length: 3 }, randomUUID);
  const trace = '00-11111111111111111111111111111111-2222222222222222-01';
  await admin.query('SET session_replication_role = replica');
  for (let i = 0; i < ids.length; i++) {
    await admin.query(
      "INSERT INTO merchant.change_journal (revision,entity,entity_key,version,op) VALUES ($1,'order',$2,1,'upsert')",
      [i + 1, ids[i]],
    );
    await admin.query(
      "INSERT INTO merchant.business_events (event_type,event_version,order_id,aggregate_version,service_id,occurred_at,correlation_id,traceparent) VALUES ('OrderPlaced',1,$1,1,'fixture',now(),$2,$3)",
      [ids[i], randomUUID(), i === 1 ? null : trace],
    );
  }
  await admin.query(
    "INSERT INTO merchant.change_journal (revision,entity,entity_key,version,op) VALUES (4,'order',$1,2,'upsert')",
    [ids[0]],
  );
  await admin.query('SET session_replication_role = origin');
  const before = (
    await extractor.query(
      'SELECT * FROM merchant.change_journal_projection ORDER BY revision',
    )
  ).rows;
  for (const sql of migrations[15].sql) await migrator.query(sql);
  const after = (
    await extractor.query(
      'SELECT * FROM merchant.change_journal_projection ORDER BY revision',
    )
  ).rows;
  assert.deepEqual(after, before);
  const links = async (a, b, limit) =>
    (
      await tracer.query(
        'SELECT * FROM merchant.elt_order_trace_links($1,$2,$3)',
        [a, b, limit],
      )
    ).rows;
  assert.deepEqual(await links(1, 3, 100), [
    { revision: '3', traceparent: trace },
  ]);
  assert.deepEqual(await links(0, 4, 1), [
    { revision: '1', traceparent: trace },
  ]);
  assert.deepEqual(await links(1, 3, 1), [
    { revision: '3', traceparent: trace },
  ]);
  assert.equal(
    (
      await admin.query(
        'SELECT traceparent FROM merchant.business_events WHERE order_id = $1',
        [ids[1]],
      )
    ).rows[0].traceparent,
    null,
  );
  assert.deepEqual(await links(3, 4, 100), []);
  for (const args of [
    [-1, 3, 1],
    [3, 2, 1],
    [0, 3, 0],
    [0, 3, 101],
    [null, 3, 1],
  ])
    await assert.rejects(links(...args), (error) => error.code === '22023');
  for (const sql of [
    'SELECT * FROM merchant.business_events',
    'SELECT * FROM merchant.change_journal',
    'SELECT * FROM merchant.order_projection',
    'SELECT * FROM merchant.audit_events',
  ])
    await assert.rejects(tracer.query(sql), (error) => error.code === '42501');
  await assert.rejects(
    extractor.query('SELECT * FROM merchant.elt_order_trace_links(0, 4, 10)'),
    (error) => error.code === '42501',
  );
  await assert.rejects(
    extractor.query('SELECT traceparent FROM merchant.order_projection'),
    (error) => error.code === '42703',
  );
  console.log(
    'Pinned PostgreSQL telemetry projection: bounds, mapping, isolation and grants passed',
  );
} finally {
  for (const client of clients.reverse()) await client.end().catch(() => {});
  if (started) docker('rm', '-f', container);
}
