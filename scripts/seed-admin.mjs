import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { hashPassword } from '../apps/merchant-api/dist/modules/identity/identity-password.js';
import { localDatabaseUrl } from './local-database-url.mjs';

const loadDependency = createRequire(
  new URL('../packages/merchant-db/package.json', import.meta.url),
);
const { Client } = loadDependency('pg');
const client = new Client({
  connectionString: localDatabaseUrl('MERCHANT_DATABASE_URL'),
  connectionTimeoutMillis: 5000,
});

async function seed() {
  const email = process.env.MEC_DEMO_ADMIN_EMAIL;
  const password = process.env.MEC_DEMO_ADMIN_PASSWORD;
  if (!/^[a-z0-9][a-z0-9._-]{0,63}@example\.test$/u.test(email ?? ''))
    throw new Error('Provide a synthetic MEC_DEMO_ADMIN_EMAIL.');
  if (!/^[a-f0-9]{64}$/u.test(password ?? ''))
    throw new Error(
      'Provide a generated 256-bit MEC_DEMO_ADMIN_PASSWORD in hex.',
    );

  const encoded = await hashPassword(password);
  await client.connect();
  const role = await client.query('SELECT current_user AS role');
  if (role.rows[0].role !== 'merchant_runtime')
    throw new Error('Initial Admin seed requires merchant_runtime.');
  await client.query('BEGIN');
  await client.query("SET LOCAL lock_timeout = '10s'");
  const guard = await client.query(
    'SELECT id FROM merchant.admin_guard WHERE id = true FOR UPDATE',
  );
  if (guard.rowCount !== 1) throw new Error('Admin guard is unavailable.');
  await client.query(
    `INSERT INTO merchant.store_settings (id, locality, shipping_fee_vnd)
     VALUES (true, 'TP.HCM', 20000) ON CONFLICT (id) DO NOTHING`,
  );
  if (process.argv.includes('--order-jobs')) {
    await client.query(`
      INSERT INTO merchant.accounts (id,email_normalized,password_hash,display_name,status)
      VALUES ('00000000-0000-4000-8000-000000000002','order-expiry@example.test',
        'service-identity','Tác vụ hết hạn đơn','DISABLED') ON CONFLICT (id) DO NOTHING
    `);
  }
  const known = await client.query(
    `SELECT a.email_normalized AS email
       FROM merchant.accounts AS a
       JOIN merchant.account_roles AS r ON r.account_id = a.id
       WHERE r.role_code = 'ADMIN'`,
  );
  if (known.rows.some((row) => row.email === email)) return;
  if (known.rowCount > 0) throw new Error('An initial Admin already exists.');
  const account = await client.query(
    `INSERT INTO merchant.accounts (email_normalized, password_hash, display_name)
     VALUES ($1, $2, 'Quản trị demo')
     ON CONFLICT (email_normalized) DO NOTHING
     RETURNING id`,
    [email, encoded],
  );
  if (account.rowCount !== 1)
    throw new Error('Bootstrap email is already in use.');
  const accountId = account.rows[0].id;
  await client.query(
    "INSERT INTO merchant.account_roles (account_id, role_code) VALUES ($1, 'ADMIN')",
    [accountId],
  );
  await client.query(
    `INSERT INTO merchant.audit_events
       (service_id, action, entity_type, entity_id, outcome, correlation_id)
     VALUES ('demo-admin-bootstrap', 'AdminBootstrapped', 'account', $1, 'SUCCEEDED', $2)`,
    [accountId, randomUUID()],
  );
}

try {
  await seed();
  await client.query('COMMIT');
  console.log('Synthetic Admin bootstrap complete');
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error(
    'Synthetic Admin bootstrap failed: ' + (error.code ?? error.message),
  );
  process.exitCode = 1;
} finally {
  await client.end();
}
