import { createRequire } from 'node:module';
import { setTimeout } from 'node:timers/promises';
import { localDatabaseUrl } from '../../scripts/local-database-url.mjs';

const require = createRequire(
  new URL('../../packages/merchant-db/package.json', import.meta.url),
);
const { Client } = require('pg');
const connectionString = localDatabaseUrl('ANALYTICS_ADMIN_DATABASE_URL');
const roles = {
  analytics_loader: 'ANALYTICS_LOADER_PASSWORD',
  analytics_dbt: 'ANALYTICS_DBT_PASSWORD',
  analytics_publisher: 'ANALYTICS_PUBLISHER_PASSWORD',
  analytics_bi: 'ANALYTICS_BI_PASSWORD',
  dagster_storage: 'DAGSTER_STORAGE_PASSWORD',
  metabase_metadata: 'METABASE_METADATA_PASSWORD',
};
const database = new URL(connectionString).pathname.slice(1);
if (
  !/^analytics_[0-9a-f]{24}$/.test(database) ||
  Object.values(roles).some((key) => !process.env[key])
) {
  throw new Error(
    'A fresh analytics cluster and all role passwords are required.',
  );
}
let client;
for (let attempt = 0; ; attempt++) {
  client = new Client({ connectionString, connectionTimeoutMillis: 1000 });
  try {
    await client.connect();
    break;
  } catch (error) {
    await client.end().catch(() => {});
    if (attempt === 29)
      throw new Error(
        `Analytics PostgreSQL startup timed out (${error.code ?? 'connect'}).`,
      );
    await setTimeout(500);
  }
}
try {
  // Refuse all existing objects: never take over an existing cluster or rotate credentials.
  const existing = await client.query(
    "SELECT 1 FROM pg_roles WHERE rolname = ANY($1::text[]) UNION ALL SELECT 1 FROM pg_database WHERE datname NOT IN ('postgres', 'template0', 'template1', current_database()) UNION ALL SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('public', 'information_schema') AND nspname NOT LIKE 'pg_%'",
    [Object.keys(roles)],
  );
  if (existing.rowCount)
    throw new Error('Analytics bootstrap requires a fresh cluster.');
  await client.query('BEGIN');
  for (const [role, env] of Object.entries(roles)) {
    const command = await client.query(
      "SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', $1::text, $2::text) AS sql",
      [role, process.env[env]],
    );
    await client.query(command.rows[0].sql);
  }
  await client.query(`
    REVOKE ALL ON DATABASE ${database} FROM PUBLIC;
    GRANT CONNECT ON DATABASE ${database} TO analytics_loader, analytics_dbt, analytics_publisher, analytics_bi;
    GRANT CREATE ON DATABASE ${database} TO analytics_dbt;
    REVOKE ALL ON SCHEMA public FROM PUBLIC;
    CREATE SCHEMA raw AUTHORIZATION analytics_loader;
    CREATE SCHEMA stg AUTHORIZATION analytics_dbt;
    CREATE SCHEMA core AUTHORIZATION analytics_dbt;
    CREATE SCHEMA mart AUTHORIZATION analytics_dbt;
    CREATE SCHEMA ops AUTHORIZATION analytics_publisher;
    CREATE SCHEMA published AUTHORIZATION analytics_publisher;
    GRANT USAGE ON SCHEMA raw TO analytics_dbt;
    ALTER DEFAULT PRIVILEGES FOR ROLE analytics_loader IN SCHEMA raw GRANT SELECT ON TABLES TO analytics_dbt;
    GRANT USAGE ON SCHEMA published TO analytics_bi;
    ALTER DEFAULT PRIVILEGES FOR ROLE analytics_publisher IN SCHEMA published GRANT SELECT ON TABLES TO analytics_bi;
  `);
  await client.query('COMMIT');
  // CREATE DATABASE cannot run in a transaction. Any partial failure is fatal;
  // rerunning refuses the cluster rather than altering pre-existing data.
  await client.query('CREATE DATABASE dagster OWNER dagster_storage');
  await client.query('CREATE DATABASE metabase OWNER metabase_metadata');
  await client.query('REVOKE ALL ON DATABASE dagster FROM PUBLIC');
  await client.query('REVOKE ALL ON DATABASE metabase FROM PUBLIC');
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  throw new Error(`Analytics bootstrap failed: ${error.code ?? error.message}`);
} finally {
  await client.end();
}
