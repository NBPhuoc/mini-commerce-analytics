import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import pg from '../../../../packages/merchant-db/node_modules/pg/lib/index.js';
import pins from '../../../../infra/versions.lock.json' with { type: 'json' };

const suffix = randomBytes(8).toString('hex');
const password = randomBytes(24).toString('hex');
const container = `merchant-access-${suffix}`;
const image = `${pins.images.postgres.repository}@${pins.images.postgres.digest}`;
const pool = new pg.Pool({ max: 4 });
const server = createServer(
  (request, response) => void handle(request, response),
);
let containerCreated = false;
let serverListening = false;

const ids = {
  merchant: 'merchant-a',
  otherMerchant: 'merchant-b',
  session: 'session-a',
  operatorSession: 'operator-session',
  publication: 'pub-a-v1',
  otherPublication: 'pub-b-v1',
};

function docker(args) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]}: ${result.stderr || result.error}`);
  return result.stdout.trim();
}

async function connect() {
  const mapped = docker(['port', container, '5432/tcp']).split(':').at(-1);
  pool.options.host = '127.0.0.1';
  pool.options.port = Number(mapped);
  pool.options.user = 'postgres';
  pool.options.password = password;
  pool.options.database = 'postgres';
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error('fixture PostgreSQL did not become ready');
}
async function handle(request, response) {
  const url = new URL(request.url, 'http://127.0.0.1');
  const session = request.headers.cookie?.match(/(?:^|;\s*)sid=([^;]+)/)?.[1];
  const send = (status, body, type = 'application/json; charset=utf-8') => {
    response.writeHead(status, {
      'content-type': type,
      'cache-control': 'no-store',
    });
    response.end(body);
  };
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    if (url.pathname === '/operator/aggregate') {
      const operator = await client.query(
        `SELECT 1 FROM operator_sessions s JOIN operator_permissions p USING (session_id)
         WHERE s.session_id = $1 AND s.active AND p.capability = 'analytics:read'`,
        [session],
      );
      if (!operator.rowCount) {
        await client.query('COMMIT');
        return send(403, '{"error":"forbidden"}');
      }
      const result = await client.query(
        'SELECT publication_id, merchant_id, day, orders, gross_cents FROM published_aggregate WHERE merchant_id = $1 ORDER BY publication_id LIMIT 1',
        [ids.merchant],
      );
      await client.query('COMMIT');
      return send(200, JSON.stringify(result.rows));
    }

    const match = url.pathname.match(
      /^\/merchants\/([^/]+)\/(aggregate|publications\/([^/]+)\.csv)$/,
    );
    if (!match) {
      await client.query('COMMIT');
      return send(404, '{"error":"not_found"}');
    }
    const merchantId = decodeURIComponent(match[1]);
    const permission =
      match[2] === 'aggregate' ? 'aggregate:read' : 'export:csv';
    const authorized = await client.query(
      `SELECT 1 FROM merchant_sessions s JOIN merchant_permissions p USING (session_id, merchant_id)
       WHERE s.session_id = $1 AND s.active AND s.merchant_id = $2
         AND p.permission = $3 AND p.revoked_at IS NULL`,
      [session, merchantId, permission],
    );
    if (!authorized.rowCount) {
      await client.query('COMMIT');
      return send(403, '{"error":"forbidden"}');
    }

    const publicationId = match[3];
    const publication = publicationId
      ? await client.query(
          'SELECT publication_id FROM publications WHERE publication_id = $1 AND merchant_id = $2',
          [publicationId, merchantId],
        )
      : await client.query(
          'SELECT publication_id FROM publications WHERE merchant_id = $1 ORDER BY published_at DESC LIMIT 1',
          [merchantId],
        );
    if (!publication.rowCount) {
      await client.query('COMMIT');
      return send(404, '{"error":"publication_not_found"}');
    }
    const rows = await client.query(
      `SELECT day::text AS day, orders, gross_cents FROM published_aggregate
       WHERE merchant_id = $1 AND publication_id = $2 ORDER BY day`,
      [merchantId, publication.rows[0].publication_id],
    );
    await client.query('COMMIT');
    if (permission === 'export:csv') {
      const csv = [
        'day,orders,gross_cents',
        ...rows.rows.map(
          (row) => `${row.day},${row.orders},${row.gross_cents}`,
        ),
      ].join('\r\n');
      return send(200, `${csv}\r\n`, 'text/csv; charset=utf-8');
    }
    return send(
      200,
      JSON.stringify({
        publicationId: publication.rows[0].publication_id,
        rows: rows.rows,
      }),
    );
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    send(500, '{"error":"fixture_error"}');
    console.error(error.message);
  } finally {
    client.release();
  }
}

async function request(path, session) {
  return fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    headers: { cookie: `sid=${session}` },
  });
}

try {
  docker([
    'run',
    '--detach',
    '--name',
    container,
    '--publish',
    '127.0.0.1::5432',
    '--tmpfs',
    '/var/lib/postgresql/data:rw,size=512m',
    '--env',
    `POSTGRES_PASSWORD=${password}`,
    image,
  ]);
  containerCreated = true;
  await connect();
  await pool.query(`
    CREATE TABLE merchant_sessions(session_id text PRIMARY KEY, merchant_id text NOT NULL, active boolean NOT NULL);
    CREATE TABLE merchant_permissions(session_id text NOT NULL, merchant_id text NOT NULL, permission text NOT NULL, revoked_at timestamptz, PRIMARY KEY(session_id, merchant_id, permission));
    CREATE TABLE operator_sessions(session_id text PRIMARY KEY, active boolean NOT NULL);
    CREATE TABLE operator_permissions(session_id text NOT NULL, capability text NOT NULL, PRIMARY KEY(session_id, capability));
    CREATE TABLE publications(publication_id text PRIMARY KEY, merchant_id text NOT NULL, published_at timestamptz NOT NULL);
    CREATE TABLE published_aggregate(publication_id text NOT NULL, merchant_id text NOT NULL, day date NOT NULL, orders integer NOT NULL, gross_cents bigint NOT NULL, PRIMARY KEY(publication_id, day));
    INSERT INTO merchant_sessions VALUES ('${ids.session}', '${ids.merchant}', true);
    INSERT INTO merchant_permissions VALUES
      ('${ids.session}', '${ids.merchant}', 'aggregate:read', NULL),
      ('${ids.session}', '${ids.merchant}', 'export:csv', NULL);
    INSERT INTO operator_sessions VALUES ('${ids.operatorSession}', true);
    INSERT INTO operator_permissions VALUES ('${ids.operatorSession}', 'analytics:read');
    INSERT INTO publications VALUES
      ('${ids.publication}', '${ids.merchant}', '2026-11-01T00:00:00Z'),
      ('${ids.otherPublication}', '${ids.otherMerchant}', '2026-11-01T00:00:00Z');
    INSERT INTO published_aggregate VALUES
      ('${ids.publication}', '${ids.merchant}', '2026-11-01', 3, 12500),
      ('${ids.otherPublication}', '${ids.otherMerchant}', '2026-11-01', 99, 999999);
  `);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  serverListening = true;

  let response = await request(
    `/merchants/${ids.merchant}/aggregate`,
    ids.session,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    publicationId: ids.publication,
    rows: [{ day: '2026-11-01', orders: 3, gross_cents: '12500' }],
  });
  response = await request(
    `/merchants/${ids.merchant}/publications/${ids.publication}.csv`,
    ids.session,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/csv; charset=utf-8');
  const csv = await response.text();
  assert.equal(csv, 'day,orders,gross_cents\r\n2026-11-01,3,12500\r\n');
  assert.doesNotMatch(csv, /email|address|token|password/i);
  assert.equal(
    (
      await request(
        `/merchants/${ids.merchant}/publications/${ids.otherPublication}.csv`,
        ids.session,
      )
    ).status,
    404,
  );
  assert.equal(
    (await request(`/merchants/${ids.otherMerchant}/aggregate`, ids.session))
      .status,
    403,
  );

  response = await request('/operator/aggregate', ids.operatorSession);
  assert.equal(response.status, 200);
  assert.equal(
    (await request(`/merchants/${ids.merchant}/aggregate`, ids.operatorSession))
      .status,
    403,
  );

  await pool.query(
    `UPDATE merchant_permissions SET revoked_at = now() WHERE session_id = $1 AND merchant_id = $2`,
    [ids.session, ids.merchant],
  );
  assert.equal(
    (await request(`/merchants/${ids.merchant}/aggregate`, ids.session)).status,
    403,
  );
  assert.equal(
    (
      await request(
        `/merchants/${ids.merchant}/publications/${ids.publication}.csv`,
        ids.session,
      )
    ).status,
    403,
  );
  assert.equal(
    (await request('/operator/aggregate', ids.operatorSession)).status,
    200,
  );
  console.log(
    'PASS merchant aggregate/export, same-session revoke, merchant/publication isolation, separate operator baseline',
  );
} finally {
  if (serverListening) await new Promise((resolve) => server.close(resolve));
  await pool.end();
  if (containerCreated) docker(['rm', '--force', '--volumes', container]);
}
