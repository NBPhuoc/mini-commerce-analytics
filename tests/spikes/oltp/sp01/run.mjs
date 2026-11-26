import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import pg from '../../../../packages/merchant-db/node_modules/pg/lib/index.js';
import pins from '../../../../infra/versions.lock.json' with { type: 'json' };

const { Client } = pg;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const connect = async () => {
  const connectionString = process.env.SP01_DATABASE_URL;
  assert(
    URL.canParse(connectionString),
    'Isolated SP-01 database URL required',
  );
  const url = new URL(connectionString);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/sp01_[0-9a-f]{16}$/u);
  assert.equal(url.search, '');
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 2000,
    statement_timeout: 10000,
  });
  await client.connect();
  return client;
};

// A process can die immediately after COMMIT, before materializing the timestamp.
async function intake(client, order, receipt) {
  await client.query('BEGIN');
  await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [order]);
  await client.query(
    `INSERT INTO inbox (receipt, order_id, acceptance_xid)
    VALUES ($1, $2, pg_current_xact_id()::text)`,
    [receipt, order],
  );
  await client.query('COMMIT');
}

// Caller holds the order lock, including while deciding whether expiry may release.
async function classify(client, order) {
  const rows = await client.query(
    'SELECT receipt FROM inbox WHERE order_id = $1 ORDER BY receipt FOR UPDATE',
    [order],
  );
  for (const row of rows.rows) {
    // Compare and materialize in PostgreSQL; JS Date truncates microseconds.
    await client.query(
      `UPDATE inbox SET committed_at = coalesce(committed_at, pg_xact_commit_timestamp(acceptance_xid::xid)),
      disposition = CASE WHEN coalesce(committed_at, pg_xact_commit_timestamp(acceptance_xid::xid)) IS NULL THEN 'MANUAL'
        WHEN coalesce(committed_at, pg_xact_commit_timestamp(acceptance_xid::xid)) < (SELECT deadline FROM orders WHERE id = $2)
          AND (SELECT state FROM orders WHERE id = $2) = 'AWAITING'
          THEN 'SETTLED' ELSE 'REFUND' END
      WHERE receipt = $1 AND disposition IS NULL`,
      [row.receipt, order],
    );
    const current = await client.query(
      'SELECT disposition FROM inbox WHERE receipt = $1',
      [row.receipt],
    );
    const disposition = current.rows[0].disposition;
    if (disposition === 'SETTLED') {
      await client.query(
        "UPDATE orders SET state = 'PAID' WHERE id = $1 AND state = 'AWAITING'",
        [order],
      );
      await client.query(
        "INSERT INTO effects VALUES ($1, 'settle', $2) ON CONFLICT DO NOTHING",
        [row.receipt, order],
      );
    } else if (disposition === 'REFUND') {
      await client.query(
        "INSERT INTO effects VALUES ($1, 'refund', $2) ON CONFLICT DO NOTHING",
        [row.receipt, order],
      );
    }
  }
}

async function processOrder(client, order, expire = false) {
  await client.query('BEGIN');
  await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [order]);
  await classify(client, order);
  if (expire) {
    // Unknown timestamp cannot settle; the original deadline still releases stock.
    const result = await client.query(
      `UPDATE orders SET state = 'EXPIRED'
      WHERE id = $1 AND state = 'AWAITING' AND deadline <= clock_timestamp()
      RETURNING id`,
      [order],
    );
    if (result.rowCount)
      await client.query("INSERT INTO effects VALUES ($1, 'release', $1)", [
        order,
      ]);
  }
  await client.query('COMMIT');
}

if (process.argv[2] === 'crash-after-commit') {
  const client = await connect();
  await intake(client, 'restart', 'restart-receipt');
  // Simulate abrupt process loss, with no classification/materialization.
  process.exit(0);
}

const suffix = randomBytes(8).toString('hex');
const container = `sp01-${suffix}`;
const database = `sp01_${suffix}`;
const password = randomBytes(24).toString('hex');
const image = `${pins.images.postgres.repository}:${pins.images.postgres.tag}@${pins.images.postgres.digest}`;
function docker(...args) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, POSTGRES_PASSWORD: password, POSTGRES_DB: database },
  });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}
let started = false;
const clients = [];
try {
  docker(
    'run',
    '-d',
    '--name',
    container,
    '--platform',
    pins.images.postgres.platform,
    '-e',
    'POSTGRES_PASSWORD',
    '-e',
    'POSTGRES_DB',
    '-p',
    '127.0.0.1::5432',
    image,
  );
  started = true;
  const endpoint = docker('port', container, '5432/tcp').split('\n')[0];
  const port = endpoint.slice(endpoint.lastIndexOf(':') + 1);
  process.env.SP01_DATABASE_URL = `postgresql://postgres:${password}@127.0.0.1:${port}/${database}`;
  let db;
  for (let i = 0; i < 100; i++) {
    try {
      db = await connect();
      break;
    } catch {
      await sleep(200);
    }
  }
  assert.ok(db, 'PostgreSQL did not become ready');
  clients.push(db);
  const restart = async (tracking) => {
    await db.query(`ALTER SYSTEM SET track_commit_timestamp = '${tracking}'`);
    for (const client of clients.splice(0)) await client.end();
    docker('restart', container);
    const endpoint = docker('port', container, '5432/tcp').split('\n')[0];
    const port = endpoint.slice(endpoint.lastIndexOf(':') + 1);
    process.env.SP01_DATABASE_URL = `postgresql://postgres:${password}@127.0.0.1:${port}/${database}`;
    db = undefined;
    for (let i = 0; i < 100; i++) {
      try {
        db = await connect();
        break;
      } catch {
        await sleep(200);
      }
    }
    assert.ok(db, 'PostgreSQL did not become ready after restart');
    clients.push(db);
    assert.equal(
      (
        await db.query(
          "SELECT current_setting('track_commit_timestamp') AS tracking",
        )
      ).rows[0].tracking,
      tracking,
    );
  };
  await restart('on');
  const settings = await db.query(
    "SELECT version(), current_setting('track_commit_timestamp') AS tracking, current_setting('synchronous_commit') AS synchronous_commit",
  );
  assert.equal(settings.rows[0].tracking, 'on');
  assert.equal(settings.rows[0].synchronous_commit, 'on');
  console.log('PostgreSQL settings:', JSON.stringify(settings.rows[0]));
  await db.query(`CREATE TABLE orders (id text PRIMARY KEY, deadline timestamptz NOT NULL, state text NOT NULL DEFAULT 'AWAITING');
    CREATE TABLE inbox (receipt text PRIMARY KEY, order_id text NOT NULL REFERENCES orders,
      acceptance_xid text NOT NULL, committed_at timestamptz, disposition text);
    CREATE TABLE effects (receipt text NOT NULL, kind text NOT NULL, order_id text NOT NULL,
      PRIMARY KEY(receipt, kind));
    CREATE UNIQUE INDEX single_order_effect ON effects(order_id, kind) WHERE kind IN ('settle', 'release');`);
  const create = async (id, interval) =>
    db.query(
      `INSERT INTO orders(id, deadline) VALUES ($1, clock_timestamp() + $2::interval)`,
      [id, interval],
    );
  const check = async (id, state, disposition, kinds) => {
    const order = await db.query('SELECT state FROM orders WHERE id=$1', [id]);
    const inbox = await db.query(
      'SELECT disposition FROM inbox WHERE order_id=$1 ORDER BY receipt',
      [id],
    );
    const effects = await db.query(
      'SELECT kind FROM effects WHERE order_id=$1 ORDER BY kind',
      [id],
    );
    assert.equal(order.rows[0].state, state, id);
    assert.deepEqual(
      inbox.rows.map((r) => r.disposition),
      disposition,
      id,
    );
    assert.deepEqual(
      effects.rows.map((r) => r.kind),
      kinds,
      id,
    );
    console.log(
      `PASS ${id}: state=${state} dispositions=${disposition.join(',')} effects=${kinds.join(',')}`,
    );
  };

  await create('before', '1 minute');
  await intake(db, 'before', 'before-receipt');
  await processOrder(db, 'before');
  await processOrder(db, 'before', true);
  const duplicate =
    await db.query(`INSERT INTO inbox(receipt, order_id, acceptance_xid)
    VALUES ('before-receipt', 'before', pg_current_xact_id()::text) ON CONFLICT DO NOTHING`);
  assert.equal(
    duplicate.rowCount,
    0,
    'duplicate receipt must not create another inbox entry',
  );
  await check('before', 'PAID', ['SETTLED'], ['settle']);
  const beforeEvidence =
    await db.query(`SELECT committed_at = pg_xact_commit_timestamp(acceptance_xid::xid) AS matches,
    committed_at < (SELECT deadline FROM orders WHERE id='before') AS before FROM inbox WHERE receipt='before-receipt'`);
  assert.deepEqual(beforeEvidence.rows[0], { matches: true, before: true });

  await create('expiry-waits', '1 second');
  await intake(db, 'expiry-waits', 'expiry-waits-receipt');
  await db.query('SELECT pg_sleep(1.2)');
  await processOrder(db, 'expiry-waits', true);
  await processOrder(db, 'expiry-waits', true);
  await check('expiry-waits', 'PAID', ['SETTLED'], ['settle']);
  await create('cross', '1 second');
  const writer = await connect();
  clients.push(writer);
  const expirer = await connect();
  clients.push(expirer);
  await writer.query('BEGIN');
  await writer.query("SELECT id FROM orders WHERE id='cross' FOR UPDATE");
  const startedBefore = await writer.query(
    "SELECT clock_timestamp() < deadline AS before FROM orders WHERE id='cross'",
  );
  assert.equal(startedBefore.rows[0].before, true);
  await writer.query(
    "INSERT INTO inbox(receipt,order_id,acceptance_xid) VALUES ('cross-receipt','cross',pg_current_xact_id()::text)",
  );
  const expiry = processOrder(expirer, 'cross', true);
  let blocked = false;
  for (let i = 0; i < 50 && !blocked; i++) {
    const locks = await db.query(
      'SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked',
      [expirer.processID],
    );
    blocked = locks.rows[0].blocked;
    if (!blocked) await sleep(10);
  }
  assert.equal(blocked, true, 'expiry must wait for the intake order lock');
  await writer.query('SELECT pg_sleep(1.2)');
  await writer.query('COMMIT');
  await expiry;
  await processOrder(db, 'cross', true);
  await check('cross', 'EXPIRED', ['REFUND'], ['refund', 'release']);
  assert.equal(
    (
      await db.query(
        "SELECT committed_at >= (SELECT deadline FROM orders WHERE id='cross') AS late FROM inbox WHERE receipt='cross-receipt'",
      )
    ).rows[0].late,
    true,
  );

  await create('equal', '1 minute');
  await intake(db, 'equal', 'equal-receipt');
  await db.query(
    "UPDATE orders SET deadline = pg_xact_commit_timestamp((SELECT acceptance_xid::xid FROM inbox WHERE receipt='equal-receipt')) WHERE id='equal'",
  );
  await processOrder(db, 'equal', true);
  await check('equal', 'EXPIRED', ['REFUND'], ['refund', 'release']);
  assert.equal(
    (
      await db.query(
        "SELECT committed_at = deadline AS equal FROM inbox JOIN orders ON order_id=id WHERE id='equal'",
      )
    ).rows[0].equal,
    true,
  );

  await create('restart', '1 minute');
  const child = spawnSync(
    process.execPath,
    [import.meta.filename, 'crash-after-commit'],
    { env: process.env, encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(child.status, 0, `intake child failed: ${child.stderr}`);
  assert.equal(
    (
      await db.query(
        "SELECT committed_at IS NULL AND disposition IS NULL AS pending FROM inbox WHERE receipt='restart-receipt'",
      )
    ).rows[0].pending,
    true,
  );
  await processOrder(db, 'restart', true);
  await processOrder(db, 'restart', true);
  await check('restart', 'PAID', ['SETTLED'], ['settle']);
  assert.equal(
    (
      await db.query(
        "SELECT committed_at = pg_xact_commit_timestamp(acceptance_xid::xid) AS recovered FROM inbox WHERE receipt='restart-receipt'",
      )
    ).rows[0].recovered,
    true,
  );
  // Both XIDs are real committed intake transactions with initially visible metadata.
  for (const id of ['retained', 'lost']) {
    await create(id, '1 minute');
    await intake(db, id, `${id}-receipt`);
    const observed = await db.query(
      `SELECT pg_xact_commit_timestamp(acceptance_xid::xid) IS NOT NULL AS observable
       FROM inbox WHERE receipt=$1`,
      [`${id}-receipt`],
    );
    assert.equal(observed.rows[0].observable, true, id);
    // A real timestamp plus one microsecond gives a strict-before deadline.
    await db.query(
      `UPDATE orders SET deadline = pg_xact_commit_timestamp(
        (SELECT acceptance_xid::xid FROM inbox WHERE receipt=$1)) + interval '1 microsecond'
       WHERE id=$2`,
      [`${id}-receipt`, id],
    );
  }
  await db.query(
    `UPDATE inbox SET committed_at = pg_xact_commit_timestamp(acceptance_xid::xid)
     WHERE receipt='retained-receipt'`,
  );
  assert.deepEqual(
    (
      await db.query(`SELECT committed_at = pg_xact_commit_timestamp(acceptance_xid::xid) AS matches,
      committed_at < deadline AS before, disposition IS NULL AS pending
      FROM inbox JOIN orders ON order_id=id WHERE id='retained'`)
    ).rows[0],
    { matches: true, before: true, pending: true },
  );
  await restart('off');
  await restart('on');
  const history = await db.query(
    `SELECT receipt, pg_xact_commit_timestamp(acceptance_xid::xid) IS NULL AS missing,
      committed_at IS NOT NULL AS materialized, disposition IS NULL AS pending
     FROM inbox WHERE receipt IN ('retained-receipt', 'lost-receipt') ORDER BY receipt`,
  );
  assert.deepEqual(history.rows, [
    {
      receipt: 'lost-receipt',
      missing: true,
      materialized: false,
      pending: true,
    },
    {
      receipt: 'retained-receipt',
      missing: true,
      materialized: true,
      pending: true,
    },
  ]);
  for (let i = 0; i < 2; i++) {
    await processOrder(db, 'retained', true);
    await processOrder(db, 'lost', true);
  }
  await check('retained', 'PAID', ['SETTLED'], ['settle']);
  await check('lost', 'EXPIRED', ['MANUAL'], ['release']);
  assert.equal(
    (
      await db.query(`SELECT committed_at < deadline AS before FROM inbox
      JOIN orders ON order_id=id WHERE id='retained'`)
    ).rows[0].before,
    true,
  );
  console.log(
    'PASS administrative history loss across tracking disable/re-enable and PostgreSQL restarts',
  );
} finally {
  for (const client of clients) await client.end().catch(() => {});
  if (started) {
    docker('rm', '-f', '-v', container);
    console.log('Removed dedicated PostgreSQL container and anonymous volumes');
  }
}
