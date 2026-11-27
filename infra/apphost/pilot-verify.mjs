import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { config, request } from '../object-storage/s3.mjs';

const require = createRequire(
  new URL('../../packages/merchant-db/package.json', import.meta.url),
);

export function assertMarkerRows(rows, owner) {
  assert.equal(rows.length, 1, 'invalid pilot database marker');
  assert.equal(rows[0].marker, owner, 'foreign pilot database marker');
}

export function assertStorageMarker(bytes, owner) {
  const expected = Buffer.concat([
    Buffer.from('mec-aspire-recovery\0', 'ascii'),
    Buffer.from(owner, 'hex'),
    Buffer.from([0, 255, 17, 128, 65, 0, 254]),
  ]);
  assert(bytes.equals(expected), 'foreign pilot storage marker');
}

async function connect(url) {
  assert(url, 'missing pilot database URL');
  const { Client } = require('pg');
  for (let attempt = 0; ; attempt++) {
    const client = new Client({
      connectionString: url,
      connectionTimeoutMillis: 1000,
    });
    try {
      await client.connect();
      return client;
    } catch (error) {
      await client.end();
      if (attempt === 29) throw error;
      await delay(500);
    }
  }
}

async function database(url, schemas, owner) {
  const client = await connect(url);
  try {
    await client.query('BEGIN READ ONLY');
    for (const schema of schemas) {
      const result = await client.query(
        `SELECT marker FROM ${schema}.recovery_${owner}`,
      );
      assertMarkerRows(result.rows, owner);
    }
    await client.query('COMMIT');
  } finally {
    await client.end();
  }
}

async function storage(owner, env) {
  const response = await request(
    config(env),
    'GET',
    `/mec-media/aspire-recovery/${owner}.bin`,
  );
  assert.equal(response.status, 200, 'missing pilot storage marker');
  assertStorageMarker(Buffer.from(await response.arrayBuffer()), owner);
}

async function admin(env) {
  const client = await connect(env.MERCHANT_DATABASE_URL);
  try {
    await client.query('BEGIN READ ONLY');
    const result = await client.query(
      `SELECT 1 FROM merchant.accounts AS a JOIN merchant.account_roles AS r ON r.account_id = a.id
       WHERE a.email_normalized = $1 AND r.role_code = 'ADMIN'`,
      [env.MEC_DEMO_ADMIN_EMAIL],
    );
    assert.equal(result.rowCount, 1, 'pilot admin is missing');
    await client.query('COMMIT');
  } finally {
    await client.end();
  }
}

export async function verifyPilot(
  mode,
  env = process.env,
  checks = { database, storage, admin },
) {
  const owner = env.MEC_PILOT_OWNER;
  assert(/^[0-9a-f]{32}$/u.test(owner ?? ''), 'invalid pilot owner');
  switch (mode) {
    case 'oltp':
      await checks.database(
        env.BOOTSTRAP_ADMIN_DATABASE_URL,
        ['merchant', 'mock_payment'],
        owner,
      );
      break;
    case 'storage':
      await checks.storage(owner, env);
      break;
    case 'admin':
      await checks.admin(env);
      break;
    case 'barrier': {
      await checks.database(
        env.BOOTSTRAP_ADMIN_DATABASE_URL,
        ['merchant', 'mock_payment'],
        owner,
      );
      await checks.database(
        env.ANALYTICS_ADMIN_DATABASE_URL,
        ['published'],
        owner,
      );
      for (const name of ['dagster', 'metabase']) {
        const url = new URL(env.ANALYTICS_ADMIN_DATABASE_URL);
        url.pathname = '/' + name;
        await checks.database(url.toString(), ['public'], owner);
      }
      await checks.storage(owner, env);
      break;
    }
    default:
      throw new Error('invalid pilot verification mode');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await verifyPilot(process.argv[2]);
