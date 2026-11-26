import { createRequire } from 'node:module';
import { setTimeout } from 'node:timers/promises';

const loadDependency = createRequire(
  new URL('../../packages/merchant-db/package.json', import.meta.url),
);
const { Client } = loadDependency('pg');
const connectionString = process.env.BOOTSTRAP_ADMIN_DATABASE_URL;
if (!connectionString)
  throw new Error('BOOTSTRAP_ADMIN_DATABASE_URL is required.');

for (let attempt = 0; ; attempt++) {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 1000,
  });
  try {
    await client.connect();
    await client.end();
    break;
  } catch (error) {
    await client.end().catch(() => {});
    if (attempt === 29)
      throw new Error(
        `PostgreSQL startup timed out (${error.code ?? 'connect'}).`,
      );
    await setTimeout(500);
  }
}

await import('../postgres/oltp/bootstrap.mjs');
