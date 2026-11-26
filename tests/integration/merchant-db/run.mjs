import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };
import { startMerchantApi } from './health.mjs';
import { verifyHealth } from '../../contracts/health-runtime.mjs';
import pg from '../../../packages/merchant-db/node_modules/pg/lib/index.js';
import merchantJournal from '../../../packages/merchant-db/migrations/merchant/meta/_journal.json' with { type: 'json' };
import mockJournal from '../../../apps/merchant-api/src/modules/mock-payment-gateway/infrastructure/migrations/meta/_journal.json' with { type: 'json' };

const secret = () => randomBytes(24).toString('hex');
const suffix = randomBytes(8).toString('hex');
const container = `mec-g3-postgres-${suffix}`;
const redisContainer = `mec-g3-redis-${suffix}`;
const passwords = {
  admin: secret(),
  merchant_migrator: secret(),
  merchant_runtime: secret(),
  merchant_extractor: secret(),
  mock_migrator: secret(),
  mock_runtime: secret(),
};
const docker = (...args) => {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: passwords.admin },
  });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
};
const dockerBinary = (args, input) => {
  const result = spawnSync('docker', args, {
    input,
    env: { ...process.env, POSTGRES_PASSWORD: passwords.admin },
  });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]} failed: ${result.stderr?.toString()}`);
  return result.stdout;
};
const run = (file, env, expected = 0) => {
  const result = spawnSync(process.execPath, [file], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.equal(result.status, expected, `${file}: ${result.stderr}`);
  return result;
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let started = false;
let redisStarted = false;
let admin;
let api;
try {
  docker(
    'run',
    '-d',
    '--name',
    container,
    '-e',
    'POSTGRES_PASSWORD',
    '--tmpfs',
    '/var/lib/postgresql/data',
    '-p',
    '127.0.0.1::5432',
    `${pins.images.postgres.repository}:${pins.images.postgres.tag}@${pins.images.postgres.digest}`,
  );
  started = true;
  const port = docker('port', container, '5432/tcp').split(':').at(-1);
  const url = (role, database = 'postgres') =>
    `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/${database}`;
  for (let attempt = 0; attempt < 60; attempt++) {
    admin = new pg.Client({
      connectionString: url('admin').replace('admin:', 'postgres:'),
    });
    try {
      await admin.connect();
      break;
    } catch (error) {
      await admin.end().catch(() => {});
      admin = undefined;
      if (attempt === 59) throw error;
      await wait(500);
    }
  }
  const env = {
    APP_ENV: 'test',
    BOOTSTRAP_ADMIN_DATABASE_URL: url('admin').replace('admin:', 'postgres:'),
    MERCHANT_MIGRATOR_PASSWORD: passwords.merchant_migrator,
    MERCHANT_RUNTIME_PASSWORD: passwords.merchant_runtime,
    MERCHANT_EXTRACTOR_PASSWORD: passwords.merchant_extractor,
    MOCK_MIGRATOR_PASSWORD: passwords.mock_migrator,
    MOCK_RUNTIME_PASSWORD: passwords.mock_runtime,
    MERCHANT_MIGRATOR_DATABASE_URL: url('merchant_migrator'),
    MOCK_MIGRATOR_DATABASE_URL: url('mock_migrator'),
    MERCHANT_DATABASE_URL: url('merchant_runtime'),
  };
  assert.match(
    run('scripts/migrate.mjs', { ...env, APP_ENV: 'production' }, 1).stderr,
    /APP_ENV/,
  );
  run('infra/postgres/oltp/bootstrap.mjs', env);
  api = await startMerchantApi(env.MERCHANT_DATABASE_URL);
  const CONTRACT_BASE_URL = await api.getUrl();
  await verifyHealth(CONTRACT_BASE_URL, 503);
  run('scripts/migrate.mjs', env);
  run('scripts/migrate.mjs', env);
  run('scripts/seed.mjs', env);
  run('scripts/seed.mjs', env);
  const adminSeed = {
    ...env,
    MEC_DEMO_ADMIN_EMAIL: 'admin@example.test',
    MEC_DEMO_ADMIN_PASSWORD: randomBytes(32).toString('hex'),
  };
  run('scripts/seed-admin.mjs', adminSeed);
  run('scripts/seed-admin.mjs', adminSeed);
  run('scripts/seed-admin.mjs', { ...adminSeed, APP_ENV: 'production' }, 1);
  await verifyHealth(CONTRACT_BASE_URL);
  console.log(
    'PASS: live OpenAPI health assertions before and after Drizzle migrations',
  );
  const clientFor = async (role, db = 'postgres') => {
    const client = new pg.Client({ connectionString: url(role, db) });
    await client.connect();
    return client;
  };
  const merchant = await clientFor('merchant_runtime');
  const mock = await clientFor('mock_runtime');
  const extractor = await clientFor('merchant_extractor');
  const mm = await clientFor('merchant_migrator');
  const gm = await clientFor('mock_migrator');
  try {
    assert.equal(
      (
        await merchant.query(
          "SELECT count(*) FROM merchant.account_roles WHERE role_code = 'ADMIN'",
        )
      ).rows[0].count,
      '1',
    );
    assert.equal(
      (
        await merchant.query(
          "SELECT count(*) FROM merchant.audit_events WHERE action = 'AdminBootstrapped'",
        )
      ).rows[0].count,
      '1',
    );
    // Another migrator cannot pass the shared session lock until it is released.
    await mm.query('SELECT pg_advisory_lock($1, $2)', [3304, 4]);
    const contender = spawn(process.execPath, ['scripts/migrate.mjs'], {
      env: { ...process.env, ...env },
      stdio: 'ignore',
    });
    const exited = new Promise((resolve, reject) => {
      contender.once('error', reject);
      contender.once('exit', resolve);
    });
    try {
      let waiting = false;
      for (let attempt = 0; attempt < 50 && !waiting; attempt++) {
        waiting =
          Number(
            (
              await admin.query(
                "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'",
              )
            ).rows[0].count,
          ) > 0;
        if (!waiting) await wait(100);
      }
      assert.equal(
        waiting,
        true,
        'migration must wait for the shared advisory lock',
      );
      await mm.query('SELECT pg_advisory_unlock($1, $2)', [3304, 4]);
      assert.equal(await exited, 0);
    } finally {
      await mm.query('SELECT pg_advisory_unlock($1, $2)', [3304, 4]);
      contender.kill();
    }
    assert.deepEqual(
      (await merchant.query('SELECT id, label FROM merchant.scaffold_items'))
        .rows,
      [{ id: 'g3-04b-synthetic', label: 'Synthetic scaffold' }],
    );
    assert.equal(
      (await mock.query('SELECT version FROM mock_payment.schema_marker'))
        .rows[0].version,
      'g3-04b',
    );
    for (const [client, sql] of [
      [merchant, 'CREATE TABLE merchant.denied (id int)'],
      [merchant, 'SELECT * FROM mock_payment.schema_marker'],
      [mock, 'SELECT * FROM merchant.scaffold_items'],
      [mock, "INSERT INTO merchant.scaffold_items VALUES ('x', 'x')"],
      [extractor, 'SELECT * FROM merchant.scaffold_items'],
      [extractor, 'SELECT * FROM mock_payment.schema_marker'],
      [mm, 'CREATE TABLE mock_payment.denied (id int)'],
      [gm, 'CREATE TABLE merchant.denied (id int)'],
    ])
      await assert.rejects(
        client.query(sql),
        (error) => error.code === '42501',
      );
    assert.equal(
      Number(
        (
          await admin.query(
            'SELECT count(*) FROM merchant.__drizzle_migrations',
          )
        ).rows[0].count,
      ),
      merchantJournal.entries.length,
    );
    assert.equal(
      Number(
        (
          await admin.query(
            'SELECT count(*) FROM mock_payment.__drizzle_migrations',
          )
        ).rows[0].count,
      ),
      mockJournal.entries.length,
    );
  } finally {
    await Promise.all([
      merchant.end(),
      mock.end(),
      extractor.end(),
      mm.end(),
      gm.end(),
    ]);
  }
  run(
    'scripts/migrate.mjs',
    { ...env, MOCK_MIGRATOR_DATABASE_URL: url('merchant_runtime') },
    1,
  );

  // Both schemas start at their checked 0000 journals with retained business rows.
  await admin.query('CREATE DATABASE upgrade_fixture');
  const upgradeAdmin = new pg.Client({
    connectionString: url('admin', 'upgrade_fixture').replace(
      'admin:',
      'postgres:',
    ),
  });
  await upgradeAdmin.connect();
  try {
    await upgradeAdmin.query(
      await readFile('infra/postgres/oltp/bootstrap-schemas.sql', 'utf8'),
    );
    const previous = await clientFor('merchant_migrator', 'upgrade_fixture');
    const mockPrevious = await clientFor('mock_migrator', 'upgrade_fixture');
    try {
      const merchantSql = await readFile(
        'packages/merchant-db/migrations/merchant/0000_g3_04b_scaffold.sql',
        'utf8',
      );
      const mockSql = await readFile(
        'apps/merchant-api/src/modules/mock-payment-gateway/infrastructure/migrations/0000_g3_04b_marker.sql',
        'utf8',
      );
      await previous.query(merchantSql);
      await mockPrevious.query(mockSql);
      for (const [client, sql, when, schema] of [
        [previous, merchantSql, merchantJournal.entries[0].when, 'merchant'],
        [mockPrevious, mockSql, mockJournal.entries[0].when, 'mock_payment'],
      ]) {
        await client.query(
          `CREATE TABLE ${schema}.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`,
        );
        await client.query(
          `INSERT INTO ${schema}.__drizzle_migrations (hash, created_at) VALUES ($1, $2)`,
          [createHash('sha256').update(sql).digest('hex'), when],
        );
      }
      await previous.query(
        "INSERT INTO merchant.scaffold_items VALUES ('preserved', 'before upgrade')",
      );
    } finally {
      await Promise.all([previous.end(), mockPrevious.end()]);
    }
    const rollbackArchive = dockerBinary([
      'exec',
      container,
      'pg_dump',
      '-U',
      'postgres',
      '-Fc',
      'upgrade_fixture',
    ]);
    assert.ok(rollbackArchive.length > 0, 'pre-upgrade pg_dump archive exists');
    const upgradeEnv = {
      ...env,
      MERCHANT_MIGRATOR_DATABASE_URL: url(
        'merchant_migrator',
        'upgrade_fixture',
      ),
      MOCK_MIGRATOR_DATABASE_URL: url('mock_migrator', 'upgrade_fixture'),
    };
    await upgradeAdmin.query('ALTER SCHEMA mock_payment OWNER TO postgres');
    run('scripts/migrate.mjs', upgradeEnv, 1);
    await upgradeAdmin.query(
      'ALTER SCHEMA mock_payment OWNER TO mock_migrator',
    );
    run('scripts/migrate.mjs', upgradeEnv);
    assert.deepEqual(
      (
        await upgradeAdmin.query(
          "SELECT id, label FROM merchant.scaffold_items WHERE id = 'preserved'",
        )
      ).rows,
      [{ id: 'preserved', label: 'before upgrade' }],
    );
    assert.equal(
      (
        await upgradeAdmin.query(
          "SELECT version FROM mock_payment.schema_marker WHERE version = 'g3-04b'",
        )
      ).rows.length,
      1,
    );
    for (const [schema, journal, dir] of [
      ['merchant', merchantJournal, 'packages/merchant-db/migrations/merchant'],
      [
        'mock_payment',
        mockJournal,
        'apps/merchant-api/src/modules/mock-payment-gateway/infrastructure/migrations',
      ],
    ]) {
      const actual = (
        await upgradeAdmin.query(
          `SELECT hash, created_at FROM ${schema}.__drizzle_migrations ORDER BY created_at, id`,
        )
      ).rows;
      const expected = await Promise.all(
        journal.entries.map(async (entry) => ({
          hash: createHash('sha256')
            .update(await readFile(`${dir}/${entry.tag}.sql`))
            .digest('hex'),
          created_at: String(entry.when),
        })),
      );
      assert.deepEqual(actual, expected, `${schema} upgraded checked history`);
    }
    assert.equal(
      (
        await upgradeAdmin.query(
          "SELECT to_regclass('merchant.scaffold_items_label_idx') AS name",
        )
      ).rows[0].name,
      'merchant.scaffold_items_label_idx',
    );
    const verifyRoleBoundaries = async (database) => {
      const runtime = await clientFor('merchant_runtime', database);
      const gatewayRuntime = await clientFor('mock_runtime', database);
      const extractor = await clientFor('merchant_extractor', database);
      try {
        const owners = await runtime.query(`
          SELECT nspname AS schema, nspowner::regrole::text AS owner
          FROM pg_namespace WHERE nspname IN ('merchant', 'mock_payment')
          ORDER BY nspname`);
        assert.deepEqual(owners.rows, [
          { schema: 'merchant', owner: 'merchant_migrator' },
          { schema: 'mock_payment', owner: 'mock_migrator' },
        ]);
        assert.equal(
          (
            await runtime.query(
              "SELECT label FROM merchant.scaffold_items WHERE id = 'preserved'",
            )
          ).rows[0].label,
          'before upgrade',
        );
        assert.equal(
          (
            await gatewayRuntime.query(
              "SELECT version FROM mock_payment.schema_marker WHERE version = 'g3-04b'",
            )
          ).rows.length,
          1,
        );
        for (const [client, sql] of [
          [runtime, 'SELECT * FROM mock_payment.schema_marker'],
          [gatewayRuntime, 'SELECT * FROM merchant.scaffold_items'],
          [extractor, 'SELECT * FROM merchant.scaffold_items'],
          [extractor, 'SELECT * FROM mock_payment.schema_marker'],
        ]) {
          await assert.rejects(
            client.query(sql),
            (error) => error.code === '42501',
          );
        }
      } finally {
        await Promise.all([
          runtime.end(),
          gatewayRuntime.end(),
          extractor.end(),
        ]);
      }
    };
    await verifyRoleBoundaries('upgrade_fixture');

    // Roll back by restoring the real pre-upgrade archive into a separate empty database.
    await admin.query('CREATE DATABASE rollback_fixture');
    dockerBinary(
      [
        'exec',
        '-i',
        container,
        'pg_restore',
        '-U',
        'postgres',
        '--exit-on-error',
        '-d',
        'rollback_fixture',
      ],
      rollbackArchive,
    );
    const rollbackAdmin = new pg.Client({
      connectionString: url('admin', 'rollback_fixture').replace(
        'admin:',
        'postgres:',
      ),
    });
    await rollbackAdmin.connect();
    try {
      const removedObjects = await rollbackAdmin.query(`
        SELECT to_regclass('merchant.skus') AS sku,
               to_regclass('mock_payment.transactions') AS provider_transaction`);
      assert.deepEqual(removedObjects.rows, [
        { sku: null, provider_transaction: null },
      ]);
      assert.deepEqual(
        (
          await rollbackAdmin.query(
            "SELECT id, label FROM merchant.scaffold_items WHERE id = 'preserved'",
          )
        ).rows,
        [{ id: 'preserved', label: 'before upgrade' }],
      );
      assert.equal(
        (
          await rollbackAdmin.query(
            "SELECT version FROM mock_payment.schema_marker WHERE version = 'g3-04b'",
          )
        ).rows.length,
        1,
      );
      for (const [schema, journal, dir] of [
        [
          'merchant',
          merchantJournal,
          'packages/merchant-db/migrations/merchant',
        ],
        [
          'mock_payment',
          mockJournal,
          'apps/merchant-api/src/modules/mock-payment-gateway/infrastructure/migrations',
        ],
      ]) {
        assert.deepEqual(
          (
            await rollbackAdmin.query(
              `SELECT hash, created_at FROM ${schema}.__drizzle_migrations ORDER BY created_at, id`,
            )
          ).rows,
          [
            {
              hash: createHash('sha256')
                .update(await readFile(`${dir}/${journal.entries[0].tag}.sql`))
                .digest('hex'),
              created_at: String(journal.entries[0].when),
            },
          ],
          `${schema} restored pre-upgrade checked history`,
        );
      }
    } finally {
      await rollbackAdmin.end();
    }
    await verifyRoleBoundaries('rollback_fixture');
  } finally {
    await upgradeAdmin.end();
  }
  await admin.query('CREATE DATABASE probe_fixture');
  const redis = pins.images.redis;
  docker(
    'run',
    '-d',
    '--name',
    redisContainer,
    '-p',
    '127.0.0.1::6379',
    `${redis.repository}:${redis.tag}@${redis.digest}`,
  );
  redisStarted = true;
  const redisPort = docker('port', redisContainer, '6379/tcp')
    .split(':')
    .at(-1);
  const probeEnv = {
    ...process.env,
    TEST_MERCHANT_DATABASE_URL: url('admin', 'probe_fixture').replace(
      'admin:',
      'postgres:',
    ),
    TEST_REDIS_URL: `redis://127.0.0.1:${redisPort}`,
  };
  for (const app of ['merchant-api', 'merchant-worker']) {
    const args = ['--filter', `@mec/${app}`, 'test'];
    const result =
      process.platform === 'win32'
        ? spawnSync('cmd.exe', ['/d', '/s', '/c', `pnpm ${args.join(' ')}`], {
            env: probeEnv,
            stdio: 'inherit',
            timeout: 120_000,
          })
        : spawnSync('pnpm', args, {
            env: probeEnv,
            stdio: 'inherit',
            timeout: 120_000,
          });
    assert.equal(result.status, 0, `${app} real PostgreSQL/Redis suite`);
  }
  console.log(
    'PASS: PostgreSQL 17 fresh, repeat, seed twice, role denials, missing grant recovery, incremental 0000 -> 0001 with retained row',
  );
} finally {
  if (api) await api.close();
  if (admin) await admin.end().catch(() => {});
  if (redisStarted) docker('rm', '-f', '-v', redisContainer);
  if (started) docker('rm', '-f', '-v', container);
}
