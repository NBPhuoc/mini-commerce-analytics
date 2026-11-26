import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { verifyM3Order } from './m3-order-acceptance.mjs';
import pins from '../../infra/versions.lock.json' with { type: 'json' };

const root = fileURLToPath(new URL('../..', import.meta.url));
const migrationsDir = fileURLToPath(
  new URL('./migrations/merchant', import.meta.url),
);
const migrations = readMigrationFiles({ migrationsFolder: migrationsDir });
const password = () => randomBytes(24).toString('hex');
const passwords = Object.fromEntries(
  [
    'postgres',
    'merchant_migrator',
    'merchant_runtime',
    'merchant_extractor',
    'mock_migrator',
    'mock_runtime',
  ].map((role) => [role, password()]),
);
const container = `mec-m1-28-${randomBytes(8).toString('hex')}`;
const docker = (...args) => {
  const result = spawnSync('docker', args, {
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
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${file}: ${result.stderr}`);
};
const deny = async (client, sql, values = [], code = '42501') => {
  await assert.rejects(
    client.query(sql, values),
    (error) => error.code === code,
  );
};
let started = false;
let admin;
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
  const url = (role, db = 'postgres') =>
    `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/${db}`;
  for (let i = 0; i < 60; i++) {
    admin = new pg.Client({ connectionString: url('postgres') });
    try {
      await admin.connect();
      break;
    } catch (error) {
      await admin.end().catch(() => {});
      admin = undefined;
      if (i === 59) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  const env = (db = 'postgres') => ({
    APP_ENV: 'test',
    BOOTSTRAP_ADMIN_DATABASE_URL: url('postgres', db),
    MERCHANT_MIGRATOR_PASSWORD: passwords.merchant_migrator,
    MERCHANT_RUNTIME_PASSWORD: passwords.merchant_runtime,
    MERCHANT_EXTRACTOR_PASSWORD: passwords.merchant_extractor,
    MOCK_MIGRATOR_PASSWORD: passwords.mock_migrator,
    MOCK_RUNTIME_PASSWORD: passwords.mock_runtime,
    MERCHANT_MIGRATOR_DATABASE_URL: url('merchant_migrator', db),
    MOCK_MIGRATOR_DATABASE_URL: url('mock_migrator', db),
  });
  run('infra/postgres/oltp/bootstrap.mjs', env());
  await admin.query('CREATE DATABASE upgrade_fixture');
  const upgradeAdmin = new pg.Client({
    connectionString: url('postgres', 'upgrade_fixture'),
  });
  await upgradeAdmin.connect();
  await upgradeAdmin.query(
    await readFile(
      new URL(
        '../../infra/postgres/oltp/bootstrap-schemas.sql',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  await upgradeAdmin.end();
  const fixture = new pg.Client({
    connectionString: url('merchant_migrator', 'upgrade_fixture'),
  });
  await fixture.connect();
  await fixture.query(
    'CREATE TABLE merchant.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)',
  );
  for (const migration of migrations.slice(0, 3)) {
    for (const statement of migration.sql) await fixture.query(statement);
    await fixture.query(
      'INSERT INTO merchant.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
      [migration.hash, migration.folderMillis],
    );
  }
  await fixture.query(
    "INSERT INTO merchant.scaffold_items VALUES ('fixture', 'preserved')",
  );
  const existingCustomer = randomUUID();
  await fixture.query(
    "INSERT INTO merchant.accounts (id,email_normalized,password_hash,display_name) VALUES ($1,'existing@example.test','synthetic-hash','Existing')",
    [existingCustomer],
  );
  await fixture.query(
    "INSERT INTO merchant.account_roles (account_id,role_code) VALUES ($1,'CUSTOMER')",
    [existingCustomer],
  );
  for (const statement of migrations[3].sql) await fixture.query(statement);
  await fixture.query(
    'INSERT INTO merchant.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
    [migrations[3].hash, migrations[3].folderMillis],
  );
  for (const migration of migrations.slice(4, 9)) {
    for (const statement of migration.sql) await fixture.query(statement);
    await fixture.query(
      'INSERT INTO merchant.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
      [migration.hash, migration.folderMillis],
    );
  }
  await fixture.end();
  for (const db of ['postgres', 'upgrade_fixture']) {
    run('scripts/migrate.mjs', env(db));
    run('scripts/migrate.mjs', env(db));
    const runtime = new pg.Client({
      connectionString: url('merchant_runtime', db),
    });
    const extractor = new pg.Client({
      connectionString: url('merchant_extractor', db),
    });
    const mock = new pg.Client({ connectionString: url('mock_runtime', db) });
    const other = new pg.Client({
      connectionString: url('merchant_runtime', db),
    });
    await Promise.all([
      runtime.connect(),
      extractor.connect(),
      mock.connect(),
      other.connect(),
    ]);
    try {
      if (db === 'upgrade_fixture')
        assert.equal(
          (
            await runtime.query(
              "SELECT label FROM merchant.scaffold_items WHERE id = 'fixture'",
            )
          ).rows[0].label,
          'preserved',
        );
      const id = randomUUID();
      await runtime.query(
        "INSERT INTO merchant.accounts (id,email_normalized,password_hash,display_name) VALUES ($1,'person@example.test','synthetic-hash','Person')",
        [id],
      );
      await deny(
        runtime,
        "INSERT INTO merchant.accounts (email_normalized,password_hash,display_name) VALUES ('Person@example.test','x','x')",
        [],
        '23514',
      );
      await deny(
        runtime,
        "INSERT INTO merchant.accounts (email_normalized,password_hash,display_name) VALUES ('person@example.test','x','x')",
        [],
        '23505',
      );
      await runtime.query(
        "INSERT INTO merchant.account_roles (account_id,role_code) VALUES ($1,'CUSTOMER'),($1,'ADMIN')",
        [id],
      );
      await deny(
        runtime,
        "INSERT INTO merchant.account_roles (account_id,role_code) VALUES ($1,'ADMIN')",
        [id],
        '23505',
      );
      await deny(
        runtime,
        "INSERT INTO merchant.account_roles (account_id,role_code) VALUES ($1,'INVALID')",
        [id],
        '23503',
      );
      const address =
        "INSERT INTO merchant.addresses (account_id,recipient,phone,locality,detail,is_default,active) VALUES ($1,'A','12345678','HCM','Synthetic',true,$2)";
      await runtime.query(address, [id, true]);
      await deny(runtime, address, [id, true], '23505');
      await runtime.query(address, [id, false]);
      const session = randomUUID();
      await runtime.query(
        "INSERT INTO merchant.sessions (id,account_id,expires_at) VALUES ($1,$2,now()+interval '7 days')",
        [session, id],
      );
      const digest = 'a'.repeat(64);
      await runtime.query(
        'INSERT INTO merchant.refresh_tokens (digest,session_id) VALUES ($1,$2)',
        [digest, session],
      );
      await deny(
        runtime,
        'INSERT INTO merchant.refresh_tokens (digest,session_id) VALUES ($1,$2)',
        ['b'.repeat(64), session],
        '23505',
      );
      await runtime.query(
        'UPDATE merchant.refresh_tokens SET consumed_at=now() WHERE digest=$1',
        [digest],
      );
      await runtime.query(
        'INSERT INTO merchant.refresh_tokens (digest,session_id) VALUES ($1,$2)',
        ['b'.repeat(64), session],
      );
      await deny(
        runtime,
        'INSERT INTO merchant.refresh_tokens (digest,session_id) VALUES ($1,$2)',
        [digest, session],
        '23505',
      );
      await runtime.query(
        "INSERT INTO merchant.reset_tokens (digest,account_id,expires_at) VALUES ($1,$2,now()+interval '30 minutes')",
        ['c'.repeat(64), id],
      );
      await deny(
        runtime,
        "INSERT INTO merchant.reset_tokens (digest,account_id,expires_at) VALUES ($1,$2,now()+interval '31 minutes')",
        ['d'.repeat(64), id],
        '23514',
      );
      await runtime.query(
        "INSERT INTO merchant.audit_events (actor_id,action,entity_type,entity_id,outcome,correlation_id) VALUES ($1,'test','account',$1,'ok',$2)",
        [id, randomUUID()],
      );
      await deny(runtime, "UPDATE merchant.audit_events SET outcome='bad'");
      await deny(runtime, 'DELETE FROM merchant.audit_events');
      await deny(runtime, 'SELECT * FROM mock_payment.__drizzle_migrations');
      await deny(mock, 'SELECT * FROM merchant.accounts');
      await deny(extractor, 'SELECT * FROM merchant.accounts');
      await deny(runtime, "INSERT INTO merchant.roles VALUES ('ADMIN')");
      await deny(runtime, 'DELETE FROM merchant.admin_guard');
      await runtime.query('BEGIN');
      await runtime.query(
        'SELECT id FROM merchant.admin_guard WHERE id = true FOR UPDATE',
      );
      await other.query('BEGIN');
      await other.query("SET LOCAL lock_timeout = '100ms'");
      await deny(
        other,
        'SELECT id FROM merchant.admin_guard WHERE id = true FOR UPDATE',
        [],
        '55P03',
      );
      await other.query('ROLLBACK');
      await runtime.query('ROLLBACK');
      const key = randomUUID();
      const operation = [id, key, 'a'.repeat(64), randomUUID()];
      await runtime.query(
        "INSERT INTO merchant.operation_keys (actor_id,action,key,fingerprint,outcome,result_ref) VALUES ($1,'test',$2,$3,'SUCCESS',$4)",
        operation,
      );
      await deny(
        runtime,
        "INSERT INTO merchant.operation_keys (actor_id,action,key,fingerprint,outcome,result_ref) VALUES ($1,'test',$2,$3,'SUCCESS',$4)",
        operation,
        '23505',
      );
      await deny(
        runtime,
        "INSERT INTO merchant.operation_keys (actor_id,action,key,fingerprint,outcome,result_ref) VALUES ($1,'test',$2,$3,'SUCCESS',$4)",
        [id, randomUUID(), 'not-a-sha256', randomUUID()],
        '23514',
      );
      const saved = await runtime.query(
        "SELECT fingerprint, outcome, result_ref FROM merchant.operation_keys WHERE actor_id=$1 AND action='test' AND key=$2",
        [id, key],
      );
      assert.deepEqual(saved.rows[0], {
        fingerprint: operation[2],
        outcome: 'SUCCESS',
        result_ref: operation[3],
      });
      await deny(
        runtime,
        "UPDATE merchant.operation_keys SET outcome='changed'",
      );
      await deny(runtime, 'DELETE FROM merchant.operation_keys');
      await deny(runtime, 'SELECT * FROM merchant.change_revision');
      await deny(
        runtime,
        'INSERT INTO merchant.change_journal VALUES (1,$1,$2,1,$3)',
        ['customer', id, 'upsert'],
      );
      await deny(extractor, 'SELECT * FROM merchant.change_journal');
      await deny(extractor, 'SELECT * FROM merchant.operation_keys');
      await deny(extractor, 'SELECT * FROM merchant.account_roles');
      await deny(
        mock,
        "SELECT merchant.record_change('customer',$1,1,'upsert')",
        [id],
      );
      await deny(
        runtime,
        "SELECT merchant.record_change('customer',$1,1,'delete')",
        [id],
        'P0001',
      );
      const projected = await extractor.query(
        'SELECT * FROM merchant.customer_projection WHERE id=$1',
        [id],
      );
      assert.deepEqual(Object.keys(projected.rows[0]), [
        'id',
        'registered_at',
        'status',
        'version',
      ]);
      if (db === 'upgrade_fixture') {
        const backfill = await extractor.query(
          'SELECT * FROM merchant.change_journal_projection WHERE entity_key=$1',
          [existingCustomer],
        );
        assert.equal(backfill.rows.length, 1);
      }
      await runtime.query('BEGIN');
      const first = await runtime.query(
        "SELECT merchant.record_change('customer',$1,1,'upsert') AS revision",
        [id],
      );
      await other.query('BEGIN');
      await other.query("SET LOCAL lock_timeout = '100ms'");
      await deny(
        other,
        "SELECT merchant.record_change('customer',$1,1,'upsert')",
        [id],
        '55P03',
      );
      await other.query('ROLLBACK');
      const invisible = await extractor.query(
        'SELECT * FROM merchant.change_journal_projection WHERE revision=$1',
        [first.rows[0].revision],
      );
      assert.equal(invisible.rows.length, 0);
      await runtime.query('COMMIT');
      const second = await other.query(
        "SELECT merchant.record_change('customer',$1,2,'upsert') AS revision",
        [id],
      );
      assert.equal(
        BigInt(second.rows[0].revision),
        BigInt(first.rows[0].revision) + 1n,
      );
      await runtime.query('BEGIN');
      await runtime.query(
        "SELECT merchant.record_change('customer',$1,3,'upsert')",
        [id],
      );
      await runtime.query('ROLLBACK');
      const journal = await extractor.query(
        'SELECT * FROM merchant.change_journal_projection WHERE entity_key=$1 ORDER BY revision',
        [id],
      );
      assert.deepEqual(
        journal.rows.map((row) => row.version),
        ['1', '2'],
      );
      await deny(extractor, 'SELECT merchant.record_change($1,$2,1,$3)', [
        'customer',
        id,
        'upsert',
      ]);
      const category = randomUUID();
      const product = randomUUID();
      const sku = randomUUID();
      await runtime.query(
        "INSERT INTO merchant.categories(id,name) VALUES ($1,'Synthetic')",
        [category],
      );
      await runtime.query(
        "INSERT INTO merchant.products(id,category_id,name) VALUES ($1,$2,'Synthetic')",
        [product, category],
      );
      await runtime.query(
        'INSERT INTO merchant.skus(id,product_id,code,attributes,price_vnd) VALUES ($1,$2,\'SKU_1\',\'{"size":"m"}\',1000000000)',
        [sku, product],
      );
      await deny(
        runtime,
        'INSERT INTO merchant.skus(product_id,code,attributes,price_vnd) VALUES ($1,\'SKU_2\',\'{"size":"m"}\',0)',
        [product],
        '23505',
      );
      await deny(
        runtime,
        'INSERT INTO merchant.skus(product_id,code,attributes,price_vnd) VALUES ($1,\'SKU_3\',\'{"Size":"m"}\',0)',
        [product],
        '23514',
      );
      await deny(
        runtime,
        "INSERT INTO merchant.skus(product_id,code,attributes,price_vnd) VALUES ($1,'SKU_4','{}',1000000001)",
        [product],
        '23514',
      );
      await runtime.query(
        'INSERT INTO merchant.inventory_balances(sku_id,physical,reserved) VALUES ($1,10,2)',
        [sku],
      );
      await deny(
        runtime,
        'UPDATE merchant.inventory_balances SET physical=1 WHERE sku_id=$1',
        [sku],
        '23514',
      );
      const movement = randomUUID();
      const effect = randomUUID();
      const insertMovement =
        "INSERT INTO merchant.stock_movements(id,sku_id,effect_type,effect_ref,delta_physical,delta_reserved,physical_after,reserved_after,balance_version,actor_id,reason,correlation_id) VALUES ($1,$2,'ADJUST',$3,10,2,10,2,1,$4,'synthetic',$5)";
      await runtime.query(insertMovement, [
        movement,
        sku,
        effect,
        id,
        randomUUID(),
      ]);
      await deny(
        runtime,
        insertMovement,
        [randomUUID(), sku, effect, id, randomUUID()],
        '23505',
      );
      await deny(
        runtime,
        'UPDATE merchant.stock_movements SET physical_after=11',
      );
      await deny(runtime, 'DELETE FROM merchant.stock_movements');
      await deny(extractor, 'SELECT * FROM merchant.skus');
      await deny(extractor, 'SELECT * FROM merchant.product_images');
      assert.deepEqual(
        (
          await extractor.query(
            'SELECT physical,reserved,available FROM merchant.inventory_balance_projection WHERE sku_id=$1',
            [sku],
          )
        ).rows[0],
        { physical: 10, reserved: 2, available: 8 },
      );
      await runtime.query('BEGIN');
      await runtime.query(
        'UPDATE merchant.inventory_balances SET physical=3 WHERE sku_id=$1',
        [sku],
      );
      await other.query('BEGIN');
      await other.query("SET LOCAL lock_timeout = '100ms'");
      await deny(
        other,
        'SELECT sku_id FROM merchant.inventory_balances WHERE sku_id=$1 FOR UPDATE',
        [sku],
        '55P03',
      );
      await other.query('ROLLBACK');
      await runtime.query('COMMIT');
      const loser = await other.query(
        'UPDATE merchant.inventory_balances SET physical=physical-2 WHERE sku_id=$1 AND physical-reserved>=2',
        [sku],
      );
      assert.equal(loser.rowCount, 0);
      const changes = [
        { entity: 'sku', entity_key: sku, version: 1, op: 'upsert' },
        {
          entity: 'inventory_balance',
          entity_key: sku,
          version: 1,
          op: 'upsert',
        },
      ];
      await runtime.query('BEGIN');
      const batch = await runtime.query(
        'SELECT merchant.record_changes($1::jsonb) AS revision',
        [JSON.stringify(changes)],
      );
      await deny(
        runtime,
        "SELECT merchant.record_change('customer',$1,1,'upsert')",
        [id],
        'P0001',
      );
      await runtime.query('ROLLBACK');
      assert.equal(
        (
          await extractor.query(
            'SELECT * FROM merchant.change_journal_projection WHERE revision=$1',
            [batch.rows[0].revision],
          )
        ).rowCount,
        0,
      );
      const committed = await runtime.query(
        'SELECT merchant.record_changes($1::jsonb) AS revision',
        [JSON.stringify(changes)],
      );
      assert.equal(
        (
          await extractor.query(
            'SELECT * FROM merchant.change_journal_projection WHERE revision=$1',
            [committed.rows[0].revision],
          )
        ).rowCount,
        2,
      );
      await deny(
        runtime,
        'SELECT merchant.record_changes($1::jsonb)',
        [JSON.stringify([{ ...changes[0], entity_key: sku.toUpperCase() }])],
        'P0001',
      );
      await deny(
        runtime,
        'SELECT merchant.record_changes($1::jsonb)',
        [JSON.stringify([{ ...changes[0], extra: 'bad' }])],
        'P0001',
      );
      await verifyM3Order(runtime, extractor, {
        accountId: id,
        skuId: sku,
        productId: product,
        categoryId: category,
        mock,
      });
      console.log(
        `PASS ${db}: migrations, constraints, role boundaries, admin guard contention`,
      );
    } finally {
      await Promise.all([
        runtime.end(),
        extractor.end(),
        mock.end(),
        other.end(),
      ]);
    }
  }
} finally {
  if (admin) await admin.end().catch(() => {});
  if (started) docker('rm', '-f', '-v', container);
}
