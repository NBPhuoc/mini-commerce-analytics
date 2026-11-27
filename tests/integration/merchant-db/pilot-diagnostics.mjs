import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { fork, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from '../../../packages/merchant-db/node_modules/pg/lib/index.js';
import { readMigrationFiles } from '../../../packages/merchant-db/node_modules/drizzle-orm/migrator.js';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };
import { backupPostgres } from '../aspire-recovery/postgres.mjs';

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
const container = `mec-diagnostics-proof-${secret().slice(0, 12)}`;
const clients = [];
const docker = (...args) => {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: passwords.postgres },
  });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
};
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
  const bootstrap = spawnSync(
    process.execPath,
    ['infra/postgres/oltp/bootstrap.mjs'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        APP_ENV: 'test',
        BOOTSTRAP_ADMIN_DATABASE_URL: url('postgres'),
        MERCHANT_MIGRATOR_PASSWORD: passwords.merchant_migrator,
        MERCHANT_RUNTIME_PASSWORD: passwords.merchant_runtime,
        MERCHANT_EXTRACTOR_PASSWORD: passwords.merchant_extractor,
        MERCHANT_TRACING_PASSWORD: passwords.merchant_tracing,
        MOCK_MIGRATOR_PASSWORD: passwords.mock_migrator,
        MOCK_RUNTIME_PASSWORD: passwords.mock_runtime,
      },
    },
  );
  assert.equal(bootstrap.status, 0, bootstrap.stderr);
  const connect = async (role) => {
    const client = new pg.Client({ connectionString: url(role) });
    await client.connect();
    clients.push(client);
    return client;
  };
  const migrator = await connect('merchant_migrator');
  const migrations = readMigrationFiles({
    migrationsFolder: fileURLToPath(
      new URL(
        '../../../packages/merchant-db/migrations/merchant',
        import.meta.url,
      ),
    ),
  });
  for (const migration of migrations.slice(0, -2))
    for (const sql of migration.sql) await migrator.query(sql);
  const upgradeEventId = randomUUID();
  await assert.rejects(
    migrator.query(
      "INSERT INTO merchant.pilot_diagnostics (source,event,fields) VALUES ('worker','worker.job.started',$1)",
      [{ eventId: upgradeEventId }],
    ),
    (error) => error.code === '23514',
  );
  for (const migration of migrations.slice(-2))
    for (const sql of migration.sql) await migrator.query(sql);
  let runtime = await connect('merchant_runtime');
  const other = await connect('merchant_runtime');
  const extractor = await connect('merchant_extractor');
  const insert = (client, fields = {}) =>
    client.query(
      "INSERT INTO merchant.pilot_diagnostics (source,event,fields) VALUES ('worker','worker.job.started',$1)",
      [fields],
    );
  await insert(runtime, { job: 'expiry', attempt: 1 });
  await runtime.end();
  clients.splice(clients.indexOf(runtime), 1);
  runtime = await connect('merchant_runtime');
  assert.equal(
    (
      await admin.query(
        'SELECT count(*)::int AS n FROM merchant.pilot_diagnostics',
      )
    ).rows[0].n,
    1,
  );
  const childPath = fileURLToPath(
    new URL('./pilot-diagnostics-child.mjs', import.meta.url),
  );
  for (const expected of [1, 2]) {
    const child = fork(childPath, [], {
      env: {
        ...process.env,
        MEC_PILOT_DIAGNOSTICS_ENABLED: '1',
        MERCHANT_DATABASE_URL: url('merchant_runtime'),
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    const exit = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) =>
        code === 0
          ? resolve()
          : reject(new Error(`diagnostics child exited ${code}`)),
      );
    });
    try {
      let rows = [];
      for (let attempt = 0; attempt < 100; attempt++) {
        rows = (
          await admin.query(
            "SELECT fields FROM merchant.pilot_diagnostics WHERE fields->>'attempt' = '2'",
          )
        ).rows;
        if (rows.length === expected) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(rows.length, expected, 'sink did not persist event');
      assert.deepEqual(rows[0].fields, { job: 'expiry', attempt: 2 });
      child.send('stop');
      await exit;
    } finally {
      if (child.exitCode === null) child.kill();
    }
  }
  assert.equal(
    (
      await admin.query(
        'SELECT count(*)::int AS n FROM merchant.pilot_diagnostics',
      )
    ).rows[0].n,
    3,
  );
  const eventIds = [randomUUID(), randomUUID()];
  const correlationChild = fork(childPath, [], {
    env: {
      ...process.env,
      MEC_PILOT_DIAGNOSTICS_ENABLED: '1',
      MERCHANT_DATABASE_URL: url('merchant_runtime'),
      DIAGNOSTIC_EVENT_IDS: JSON.stringify(eventIds),
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const correlationExit = new Promise((resolve, reject) => {
    correlationChild.once('error', reject);
    correlationChild.once('exit', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`diagnostics child exited ${code}`)),
    );
  });
  try {
    let rows = [];
    for (let attempt = 0; attempt < 100; attempt++) {
      rows = (
        await admin.query(
          "SELECT source, fields FROM merchant.pilot_diagnostics WHERE fields->>'attempt' = '3' ORDER BY id",
        )
      ).rows;
      if (rows.length === 10) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(rows.length, 10, 'correlation diagnostics were not persisted');
    for (const [index, row] of rows.entries()) {
      const expectedId = eventIds[Math.floor(index / 2)];
      assert.deepEqual(row.fields, {
        ...(row.source === 'worker' ? { job: 'notification' } : {}),
        ...(expectedId ? { eventId: expectedId } : {}),
        attempt: 3,
      });
      assert.equal(row.source, index % 2 === 0 ? 'worker' : 'provider');
    }
    correlationChild.send('stop');
    await correlationExit;
  } finally {
    if (correlationChild.exitCode === null) correlationChild.kill();
  }
  for (const source of ['worker', 'provider', 'application']) {
    const event =
      source === 'worker'
        ? 'worker.job.started'
        : source === 'provider'
          ? 'provider.webhook.delivery_failed'
          : 'payment.capture_late';
    for (const eventId of source === 'application'
      ? [eventIds[0]]
      : ['invalid', null, 42, {}, []]) {
      await assert.rejects(
        runtime.query(
          'INSERT INTO merchant.pilot_diagnostics (source,event,fields) VALUES ($1,$2,$3)',
          [source, event, { eventId }],
        ),
        (error) => error.code === '23514',
      );
    }
  }
  await admin.query(
    "INSERT INTO merchant.pilot_diagnostics (occurred_at,source,event,fields) SELECT now() - interval '31 days','worker','worker.job.started','{}' FROM generate_series(1, 1001)",
  );
  const previousEnv = { ...process.env };
  delete process.env.REDIS_URL;
  delete process.env.MERCHANT_API_INTERNAL_URL;
  process.env.MERCHANT_DATABASE_URL = url('merchant_runtime');
  process.env.MEC_PILOT_DIAGNOSTICS_PURGE = '1';
  const { JobsService } =
    await import('../../../apps/merchant-worker/dist/jobs.service.js');
  const worker = new JobsService();
  try {
    worker.onModuleInit();
    let remaining = 1;
    for (let attempt = 0; attempt < 100 && remaining; attempt++) {
      remaining = (
        await admin.query(
          "SELECT count(*)::int AS n FROM merchant.pilot_diagnostics WHERE occurred_at < now() - interval '30 days'",
        )
      ).rows[0].n;
      if (remaining) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(remaining, 0, 'worker did not purge at startup');
  } finally {
    await worker.onApplicationShutdown();
    process.env = previousEnv;
  }
  for (const statement of [
    'SELECT * FROM merchant.pilot_diagnostics',
    'DELETE FROM merchant.pilot_diagnostics',
    "UPDATE merchant.pilot_diagnostics SET fields = '{}'",
    "INSERT INTO merchant.pilot_diagnostics (source,event,fields,occurred_at) VALUES ('worker','worker.job.started','{}',now())",
  ])
    await assert.rejects(
      runtime.query(statement),
      (error) => error.code === '42501',
    );
  await assert.rejects(
    extractor.query('SELECT merchant.purge_pilot_diagnostics()'),
    (error) => error.code === '42501',
  );
  await assert.rejects(
    extractor.query('SELECT merchant.pilot_diagnostics_has_expired()'),
    (error) => error.code === '42501',
  );
  await assert.rejects(
    extractor.query('SELECT * FROM merchant.pilot_diagnostics'),
    (error) => error.code === '42501',
  );
  for (const fields of [
    { password: 'secret' },
    { attempt: -1 },
    { job: 'unknown' },
    { durationMs: '5' },
    { traceId: 'a'.repeat(32) },
  ]) {
    await assert.rejects(
      insert(runtime, fields),
      (error) => error.code === '23514',
    );
  }
  await assert.rejects(
    runtime.query(
      "INSERT INTO merchant.pilot_diagnostics (source,event,fields) VALUES ('worker','payment.capture_late','{}')",
    ),
    (error) => error.code === '23514',
  );

  const id = randomUUID();
  await admin.query('SET session_replication_role = replica');
  await admin.query(
    "INSERT INTO merchant.business_events (event_type,event_version,order_id,aggregate_version,service_id,occurred_at,correlation_id) VALUES ('OrderPlaced',1,$1,1,'fixture',now() - interval '31 days',$2)",
    [id, randomUUID()],
  );
  await admin.query(
    "INSERT INTO merchant.receipts (obligation_id,ingress_id,provider_receipt_ref,amount_vnd,currency,disposition,provider_effective_at,created_at) VALUES ($1,$2,$3,1,'VND','MANUAL',now() - interval '31 days',now() - interval '31 days')",
    [randomUUID(), randomUUID(), id],
  );
  await admin.query(
    "INSERT INTO merchant.audit_events (service_id,action,entity_type,entity_id,occurred_at,outcome,correlation_id) VALUES ('fixture','fixture','order',$1,now() - interval '31 days','SUCCESS',$2)",
    [id, randomUUID()],
  );
  await admin.query('SET session_replication_role = origin');
  const archives = await backupPostgres({
    containers: { oltp: container, analytics: 'unused' },
    docker: async (args) => {
      if (args.includes('printenv'))
        return 'analytics_0123456789abcdef01234567';
      if (args[1] !== container) return Buffer.from('unused');
      const dump = spawnSync(
        'docker',
        args.map((arg) => (arg === 'mec' ? 'postgres' : arg)),
        { encoding: null },
      );
      assert.equal(dump.status, 0, dump.stderr?.toString());
      return dump.stdout;
    },
  });
  const listing = spawnSync(
    'docker',
    ['exec', '-i', container, 'pg_restore', '-l'],
    {
      input: archives.oltp,
      encoding: 'utf8',
    },
  );
  assert.equal(listing.status, 0, listing.stderr);
  assert.match(listing.stdout, /TABLE DATA merchant business_events/u);
  assert.doesNotMatch(listing.stdout, /TABLE DATA merchant pilot_diagnostics/u);
  const protectedRows = async () => {
    const rows = [];
    for (const table of ['business_events', 'audit_events', 'receipts'])
      rows.push(
        (
          await admin.query(
            `SELECT row_to_json(t) AS row FROM merchant.${table} t`,
          )
        ).rows,
      );
    return rows;
  };
  const protectedBefore = await protectedRows();

  await admin.query('BEGIN');
  await admin.query(
    "INSERT INTO merchant.pilot_diagnostics (occurred_at,source,event,fields) SELECT now() - interval '30 days' + delta, 'worker','worker.job.started','{}'::jsonb FROM (VALUES (interval '-1 microsecond'), (interval '0'), (interval '1 microsecond')) AS x(delta)",
  );
  await admin.query('SET LOCAL ROLE merchant_runtime');
  assert.equal(
    (await admin.query('SELECT merchant.purge_pilot_diagnostics() AS n'))
      .rows[0].n,
    1,
  );
  await admin.query('RESET ROLE');
  assert.equal(
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM merchant.pilot_diagnostics WHERE occurred_at = now() - interval '30 days'",
      )
    ).rows[0].n,
    1,
  );
  assert.equal(
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM merchant.pilot_diagnostics WHERE occurred_at = now() - interval '30 days' + interval '1 microsecond'",
      )
    ).rows[0].n,
    1,
  );
  await admin.query('COMMIT');

  await admin.query('TRUNCATE merchant.pilot_diagnostics');
  await admin.query(
    "INSERT INTO merchant.pilot_diagnostics (occurred_at,source,event,fields) VALUES (now() - interval '31 days','worker','worker.job.started','{}')",
  );
  await admin.query('BEGIN');
  await admin.query('SELECT id FROM merchant.pilot_diagnostics FOR UPDATE');
  assert.equal(
    (await runtime.query('SELECT merchant.purge_pilot_diagnostics() AS n'))
      .rows[0].n,
    0,
  );
  assert.equal(
    (
      await runtime.query(
        'SELECT merchant.pilot_diagnostics_has_expired() AS remaining',
      )
    ).rows[0].remaining,
    true,
  );
  await admin.query('COMMIT');
  assert.equal(
    (await runtime.query('SELECT merchant.purge_pilot_diagnostics() AS n'))
      .rows[0].n,
    1,
  );
  assert.equal(
    (
      await runtime.query(
        'SELECT merchant.pilot_diagnostics_has_expired() AS remaining',
      )
    ).rows[0].remaining,
    false,
  );

  await admin.query('TRUNCATE merchant.pilot_diagnostics');
  await admin.query(
    "INSERT INTO merchant.pilot_diagnostics (occurred_at,source,event,fields) SELECT now() - interval '31 days','worker','worker.job.started','{}'::jsonb FROM generate_series(1, 2001)",
  );
  await runtime.query('BEGIN');
  const first = (
    await runtime.query('SELECT merchant.purge_pilot_diagnostics() AS n')
  ).rows[0].n;
  const [second, inserted] = await Promise.all([
    other.query('SELECT merchant.purge_pilot_diagnostics() AS n'),
    insert(await connect('merchant_runtime'), { job: 'notification' }),
  ]);
  assert.equal(first, 1000);
  assert.equal(second.rows[0].n, 1000);
  assert.equal(inserted.rowCount, 1);
  await runtime.query('COMMIT');
  assert.equal(
    (await runtime.query('SELECT merchant.purge_pilot_diagnostics() AS n'))
      .rows[0].n,
    1,
  );
  assert.equal(
    (
      await admin.query(
        'SELECT count(*)::int AS n FROM merchant.pilot_diagnostics',
      )
    ).rows[0].n,
    1,
  );
  const protectedAfter = await protectedRows();
  assert.deepEqual(protectedAfter, protectedBefore);
  console.log(
    'PostgreSQL diagnostics persistence, retention, concurrency and grants passed',
  );
} finally {
  for (const client of clients.reverse()) await client.end().catch(() => {});
  if (started) docker('rm', '-f', '-v', container);
}
