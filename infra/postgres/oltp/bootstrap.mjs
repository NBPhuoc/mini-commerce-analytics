import { readFile } from 'node:fs/promises';
import pg from '../../../packages/merchant-db/node_modules/pg/lib/index.js';

const roles = {
  merchant_migrator: 'MERCHANT_MIGRATOR_PASSWORD',
  merchant_runtime: 'MERCHANT_RUNTIME_PASSWORD',
  merchant_extractor: 'MERCHANT_EXTRACTOR_PASSWORD',
  mock_migrator: 'MOCK_MIGRATOR_PASSWORD',
  mock_runtime: 'MOCK_RUNTIME_PASSWORD',
};
const adminUrl = process.env.BOOTSTRAP_ADMIN_DATABASE_URL;
if (!adminUrl || Object.values(roles).some((key) => !process.env[key])) {
  throw new Error('Bootstrap requires the admin URL and all five role passwords');
}
const client = new pg.Client({ connectionString: adminUrl });
try {
  await client.connect();
  await client.query('BEGIN');
  for (const [role, env] of Object.entries(roles)) {
    const existing = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
    if (existing.rowCount) throw new Error(`Role ${role} already exists; bootstrap requires a fresh database cluster`);
    const command = await client.query("SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', $1::text, $2::text) AS sql", [role, process.env[env]]);
    await client.query(command.rows[0].sql);
  }
  await client.query(await readFile(new URL('./bootstrap-schemas.sql', import.meta.url), 'utf8'));
  await client.query('COMMIT');
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  throw new Error(`Bootstrap failed: ${error.code ?? error.message}`);
} finally {
  await client.end();
}
