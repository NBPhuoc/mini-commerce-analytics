import pg from '../packages/merchant-db/node_modules/pg/lib/index.js';
import { readMigrationFiles } from '../packages/merchant-db/node_modules/drizzle-orm/migrator.js';
import { fileURLToPath } from 'node:url';

const merchantUrl = process.env.MERCHANT_MIGRATOR_DATABASE_URL;
const mockUrl = process.env.MOCK_MIGRATOR_DATABASE_URL;
if (!merchantUrl || !mockUrl) throw new Error('Both migrator URLs are required');
const merchant = new pg.Client({ connectionString: merchantUrl });
const mock = new pg.Client({ connectionString: mockUrl });
let locked = false;
try {
  await merchant.connect();
  await mock.connect();
  const identity = 'SELECT current_user AS role, current_database() AS db, inet_server_addr()::text AS host, inet_server_port() AS port';
  const a = (await merchant.query(identity)).rows[0];
  const b = (await mock.query(identity)).rows[0];
  if (a.role !== 'merchant_migrator' || b.role !== 'mock_migrator' || a.db !== b.db || a.host !== b.host || a.port !== b.port) {
    throw new Error('Migrators must use their distinct roles on the same database');
  }
  await merchant.query('SELECT pg_advisory_lock($1, $2)', [3304, 4]);
  locked = true;
  for (const [client, schema, directory] of [[merchant, 'merchant', 'merchant'], [mock, 'mock_payment', 'mock']]) {
    const migrations = readMigrationFiles({
      migrationsFolder: fileURLToPath(new URL(`../packages/merchant-db/migrations/${directory}`, import.meta.url)),
    });
    // Drizzle's stock PG migrator issues CREATE SCHEMA even for an existing schema,
    // which requires database-wide CREATE. The scoped owner must not have that grant.
    await client.query('BEGIN');
    try {
      await client.query(`CREATE TABLE IF NOT EXISTS ${schema}.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`);
      const applied = await client.query(`SELECT hash, created_at FROM ${schema}.__drizzle_migrations ORDER BY created_at, id`);
      if (applied.rows.length > migrations.length) throw new Error(`Unknown ${schema} migration`);
      for (let i = 0; i < applied.rows.length; i++) {
        if (applied.rows[i].hash !== migrations[i].hash || Number(applied.rows[i].created_at) !== migrations[i].folderMillis) {
          throw new Error(`Modified or reordered ${schema} migration`);
        }
      }
      for (const migration of migrations.slice(applied.rows.length)) {
        for (const statement of migration.sql) await client.query(statement);
        await client.query(`INSERT INTO ${schema}.__drizzle_migrations (hash, created_at) VALUES ($1, $2)`, [migration.hash, migration.folderMillis]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }
  console.log('Merchant and mock migrations applied');
} catch (error) {
  console.error(`Migration failed: ${error.code ?? error.cause?.code ?? error.message}`);
  process.exitCode = 1;
} finally {
  if (locked) await merchant.query('SELECT pg_advisory_unlock($1, $2)', [3304, 4]).catch(() => {});
  await Promise.all([merchant.end(), mock.end()]);
}
