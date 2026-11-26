import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { localDatabaseUrl } from './local-database-url.mjs';

const loadDependency = createRequire(
  new URL('../packages/merchant-db/package.json', import.meta.url),
);
const { Client } = loadDependency('pg');
const { readMigrationFiles } = loadDependency('drizzle-orm/migrator');

const merchantUrl = localDatabaseUrl('MERCHANT_MIGRATOR_DATABASE_URL');
const mockUrl = localDatabaseUrl('MOCK_MIGRATOR_DATABASE_URL');
const merchant = new Client({
  connectionString: merchantUrl,
  connectionTimeoutMillis: 5000,
  options: '-c lock_timeout=15s',
});
const mock = new Client({
  connectionString: mockUrl,
  connectionTimeoutMillis: 5000,
  options: '-c lock_timeout=15s',
});
let locked = false;
try {
  await merchant.connect();
  await mock.connect();
  const identity =
    'SELECT current_user AS role, current_database() AS db, inet_server_addr()::text AS host, inet_server_port() AS port';
  const a = (await merchant.query(identity)).rows[0];
  const b = (await mock.query(identity)).rows[0];
  if (
    a.role !== 'merchant_migrator' ||
    b.role !== 'mock_migrator' ||
    a.db !== b.db ||
    a.host !== b.host ||
    a.port !== b.port
  ) {
    throw new Error(
      'Migrators must use their distinct roles on the same database',
    );
  }
  const nonce = randomBytes(8);
  const pair = [nonce.readInt32BE(0), nonce.readInt32BE(4)];
  await merchant.query('SELECT pg_advisory_lock($1, $2)', pair);
  try {
    const probe = await mock.query(
      'SELECT pg_try_advisory_lock($1, $2) AS acquired',
      pair,
    );
    if (probe.rows[0].acquired)
      throw new Error('Migrator endpoints do not share a PostgreSQL database');
  } finally {
    await merchant.query('SELECT pg_advisory_unlock($1, $2)', pair);
  }
  await merchant.query('SELECT pg_advisory_lock($1, $2)', [3304, 4]);
  locked = true;
  for (const [client, schema, directory] of [
    [merchant, 'merchant', '../packages/merchant-db/migrations/merchant'],
    [
      mock,
      'mock_payment',
      '../apps/merchant-api/src/modules/mock-payment-gateway/infrastructure/migrations',
    ],
  ]) {
    const migrations = readMigrationFiles({
      migrationsFolder: fileURLToPath(new URL(directory, import.meta.url)),
    });
    // Drizzle's stock PG migrator issues CREATE SCHEMA even for an existing schema,
    // which requires database-wide CREATE. The scoped owner must not have that grant.
    await client.query('BEGIN');
    try {
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${schema}.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`,
      );
      const applied = await client.query(
        `SELECT hash, created_at FROM ${schema}.__drizzle_migrations ORDER BY created_at, id`,
      );
      if (applied.rows.length > migrations.length)
        throw new Error(`Unknown ${schema} migration`);
      for (let i = 0; i < applied.rows.length; i++) {
        if (
          applied.rows[i].hash !== migrations[i].hash ||
          Number(applied.rows[i].created_at) !== migrations[i].folderMillis
        ) {
          throw new Error(`Modified or reordered ${schema} migration`);
        }
      }
      for (const migration of migrations.slice(applied.rows.length)) {
        for (const statement of migration.sql) await client.query(statement);
        await client.query(
          `INSERT INTO ${schema}.__drizzle_migrations (hash, created_at) VALUES ($1, $2)`,
          [migration.hash, migration.folderMillis],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }
  console.log('Merchant and mock migrations applied');
} catch (error) {
  console.error(
    `Migration failed: ${error.code ?? error.cause?.code ?? error.message}`,
  );
  process.exitCode = 1;
} finally {
  if (locked)
    await merchant
      .query('SELECT pg_advisory_unlock($1, $2)', [3304, 4])
      .catch(() => {});
  await Promise.all([merchant.end(), mock.end()]);
}
