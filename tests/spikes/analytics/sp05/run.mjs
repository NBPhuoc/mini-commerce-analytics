import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import pg from '../../../../packages/merchant-db/node_modules/pg/lib/index.js';
import pins from '../../../../infra/versions.lock.json' with { type: 'json' };

const suffix = randomBytes(8).toString('hex');
const password = () => randomBytes(24).toString('hex');
const adminPassword = password();
const oltpPassword = password();
const biPassword = password();
const warehouse = `sp05-warehouse-${suffix}`;
const oltp = `sp05-oltp-${suffix}`;
const containers = [];
const clients = [];
const image = `${pins.images.postgres.repository}@${pins.images.postgres.digest}`;
const v1 = '11111111-1111-4111-8111-111111111111';
const bad = '22222222-2222-4222-8222-222222222222';
const v2 = '33333333-3333-4333-8333-333333333333';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function docker(args, env = {}) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, ...env },
  });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

async function start(name, secret) {
  docker(
    [
      'run',
      '-d',
      '--name',
      name,
      '--platform',
      pins.images.postgres.platform,
      '-e',
      'POSTGRES_PASSWORD',
      '-p',
      '127.0.0.1::5432',
      image,
    ],
    { POSTGRES_PASSWORD: secret },
  );
  containers.push(name);
  const port = Number(docker(['port', name, '5432/tcp']).split(':').at(-1));
  for (let i = 0; i < 60; i++) {
    try {
      const client = new pg.Client({
        host: '127.0.0.1',
        port,
        user: 'postgres',
        password: secret,
        database: 'postgres',
        connectionTimeoutMillis: 2000,
        statement_timeout: 15000,
      });
      await client.connect();
      clients.push(client);
      return { port, client };
    } catch (error) {
      if (i === 59) throw error;
      await delay(500);
    }
  }
}

async function connect(port, user, secret, application_name) {
  const client = new pg.Client({
    host: '127.0.0.1',
    port,
    user,
    password: secret,
    database: 'postgres',
    connectionTimeoutMillis: 2000,
    statement_timeout: 15000,
    application_name,
  });
  await client.connect();
  clients.push(client);
  return client;
}

const sql = `
CREATE ROLE bi LOGIN PASSWORD '${biPassword}';
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA raw;
CREATE TABLE raw.private_customer (email text);
INSERT INTO raw.private_customer VALUES ('synthetic@example.invalid');
CREATE SCHEMA ops;
CREATE SCHEMA published;
CREATE TABLE ops.versions (
  version uuid PRIMARY KEY, cutoff bigint NOT NULL, expected_count integer NOT NULL,
  expected_total integer NOT NULL, state text NOT NULL CHECK (state IN ('candidate', 'published'))
);
CREATE TABLE ops.rows (version uuid NOT NULL REFERENCES ops.versions, item text NOT NULL,
  amount integer NOT NULL, PRIMARY KEY (version, item));
CREATE TABLE ops.pointer (singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), version uuid REFERENCES ops.versions, cutoff bigint);
CREATE FUNCTION ops.guard_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'published' THEN RAISE EXCEPTION 'published version immutable'; END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER immutable_version BEFORE UPDATE OR DELETE ON ops.versions FOR EACH ROW EXECUTE FUNCTION ops.guard_version();
INSERT INTO ops.pointer (version, cutoff) VALUES (NULL, NULL);
CREATE FUNCTION ops.guard_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM ops.versions WHERE version IN (OLD.version, NEW.version) AND state = 'published') THEN
    RAISE EXCEPTION 'published rows immutable';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER immutable_rows BEFORE INSERT OR UPDATE OR DELETE ON ops.rows FOR EACH ROW EXECUTE FUNCTION ops.guard_immutable();
CREATE VIEW published.versioned_items AS
  SELECT r.version, v.cutoff, r.item, r.amount FROM ops.rows r JOIN ops.versions v USING (version) WHERE v.state = 'published';
CREATE VIEW published.versioned_totals AS
  SELECT version, cutoff, sum(amount)::integer AS total FROM published.versioned_items GROUP BY version, cutoff;
CREATE VIEW published.items AS SELECT * FROM published.versioned_items WHERE false;
CREATE VIEW published.totals AS SELECT * FROM published.versioned_totals WHERE false;
CREATE VIEW published.current_version AS SELECT version, cutoff FROM ops.pointer;
GRANT USAGE ON SCHEMA published TO bi;
GRANT SELECT ON ALL TABLES IN SCHEMA published TO bi;
CREATE FUNCTION ops.publish(candidate uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE c ops.versions%ROWTYPE; actual_count bigint; actual_total bigint; current_cutoff bigint;
BEGIN
  SELECT cutoff INTO current_cutoff FROM ops.pointer WHERE singleton FOR UPDATE;
  SELECT * INTO STRICT c FROM ops.versions WHERE version = candidate AND state = 'candidate' FOR UPDATE;
  IF c.cutoff <= current_cutoff THEN RAISE EXCEPTION 'stale publication cutoff'; END IF;
  SELECT count(*), coalesce(sum(amount), 0) INTO actual_count, actual_total FROM ops.rows WHERE version = candidate;
  IF actual_count <> c.expected_count OR actual_total <> c.expected_total THEN
    RAISE EXCEPTION 'DQ mismatch';
  END IF;
  UPDATE ops.versions SET state = 'published' WHERE version = candidate;
  EXECUTE format('CREATE OR REPLACE VIEW published.items AS SELECT * FROM published.versioned_items WHERE version = %L::uuid', candidate);
  EXECUTE format('CREATE OR REPLACE VIEW published.totals AS SELECT * FROM published.versioned_totals WHERE version = %L::uuid', candidate);
  UPDATE ops.pointer SET version = candidate, cutoff = c.cutoff WHERE singleton;
END $$;
REVOKE ALL ON FUNCTION ops.publish(uuid) FROM PUBLIC;
INSERT INTO ops.versions VALUES
  ('${v1}', 100, 2, 30, 'candidate'), ('${bad}', 101, 2, 99, 'candidate'), ('${v2}', 102, 2, 70, 'candidate');
INSERT INTO ops.rows VALUES
  ('${v1}', 'alpha', 10), ('${v1}', 'beta', 20),
  ('${bad}', 'alpha', 40), ('${bad}', 'beta', 20),
  ('${v2}', 'alpha', 30), ('${v2}', 'beta', 40);
`;

async function expectDenied(promise) {
  await assert.rejects(promise, (error) => error.code === '42501');
}

function exportCsv(version) {
  return docker(
    [
      'exec',
      '-e',
      'PGPASSWORD',
      warehouse,
      'psql',
      '-h',
      '127.0.0.1',
      '-U',
      'bi',
      '-d',
      'postgres',
      '-X',
      '-q',
      '-c',
      `COPY (SELECT item, amount FROM published.versioned_items WHERE version = '${version}' ORDER BY item) TO STDOUT WITH (FORMAT csv, HEADER true)`,
    ],
    { PGPASSWORD: biPassword },
  );
}

try {
  const analytics = await start(warehouse, adminPassword);
  const merchant = await start(oltp, oltpPassword);
  const admin = analytics.client;
  await merchant.client.query(
    'CREATE SCHEMA merchant; CREATE TABLE merchant.orders (id integer); INSERT INTO merchant.orders VALUES (1)',
  );
  await admin.query(sql);
  const reader = await connect(analytics.port, 'bi', biPassword, 'sp05-reader');
  const other = await connect(analytics.port, 'bi', biPassword, 'sp05-other');
  await assert.rejects(
    connect(merchant.port, 'bi', biPassword, 'sp05-oltp-denied'),
    (e) => e.code === '28P01',
  );
  await expectDenied(reader.query('SELECT * FROM raw.private_customer'));
  await expectDenied(reader.query('SELECT * FROM ops.rows'));
  await assert.rejects(
    reader.query('SELECT email FROM published.items'),
    (e) => e.code === '42703',
  );
  console.log(
    'PASS BI role: raw and ops denied, PII absent, separate OLTP authentication denied',
  );

  await admin.query('SELECT ops.publish($1)', [v1]);
  const current = async (client) =>
    (
      await client.query(
        'SELECT p.version, p.cutoff::int, t.total, (SELECT sum(amount)::int FROM published.items) AS item_total FROM published.current_version p CROSS JOIN published.totals t',
      )
    ).rows;
  const oldState = [{ version: v1, cutoff: 100, total: 30, item_total: 30 }];
  const newState = [{ version: v2, cutoff: 102, total: 70, item_total: 70 }];
  assert.deepEqual(await current(reader), oldState);
  await assert.rejects(
    admin.query('SELECT ops.publish($1)', [bad]),
    /DQ mismatch/,
  );
  assert.deepEqual(await current(reader), oldState);
  assert.deepEqual(
    (
      await reader.query(
        'SELECT * FROM published.versioned_items WHERE version = $1',
        [bad],
      )
    ).rows,
    [],
  );
  await assert.rejects(
    admin.query('UPDATE ops.rows SET amount = 0 WHERE version = $1', [v1]),
    /published rows immutable/,
  );
  console.log(
    'PASS failed DQ preserves v1 and cutoff 100; published rows immutable',
  );

  await admin.query('BEGIN');
  await admin.query('SELECT ops.publish($1)', [v2]);
  assert.deepEqual(
    (
      await other.query(
        'SELECT version, cutoff::int FROM published.current_version',
      )
    ).rows,
    [{ version: v1, cutoff: 100 }],
  );
  const blocked = current(reader);
  let waiting = false;
  for (let i = 0; i < 50; i++) {
    const result = await admin.query(
      "SELECT cardinality(pg_blocking_pids(pid)) > 0 AS blocked FROM pg_stat_activity WHERE application_name = 'sp05-reader'",
    );
    if (result.rows[0]?.blocked) {
      waiting = true;
      break;
    }
    await delay(100);
  }
  assert.ok(waiting, 'current view reader waits for uncommitted view switch');
  assert.deepEqual(
    (
      await other.query(
        'SELECT item, amount FROM published.versioned_items WHERE version = $1 ORDER BY item',
        [v1],
      )
    ).rows,
    [
      { item: 'alpha', amount: 10 },
      { item: 'beta', amount: 20 },
    ],
  );
  assert.equal(exportCsv(v1), 'item,amount\nalpha,10\nbeta,20');
  await admin.query('COMMIT');
  assert.deepEqual(await blocked, newState);
  assert.deepEqual(await current(other), newState);
  const [pinnedOld, pinnedNew] = await Promise.all([
    reader.query(
      'SELECT item, amount FROM published.versioned_items WHERE version = $1 ORDER BY item',
      [v1],
    ),
    other.query(
      'SELECT item, amount FROM published.versioned_items WHERE version = $1 ORDER BY item',
      [v2],
    ),
  ]);
  assert.deepEqual(pinnedOld.rows, [
    { item: 'alpha', amount: 10 },
    { item: 'beta', amount: 20 },
  ]);
  assert.deepEqual(pinnedNew.rows, [
    { item: 'alpha', amount: 30 },
    { item: 'beta', amount: 40 },
  ]);
  assert.equal(exportCsv(v1), 'item,amount\nalpha,10\nbeta,20');
  assert.equal(exportCsv(v2), 'item,amount\nalpha,30\nbeta,40');
  await assert.rejects(
    admin.query('SELECT ops.publish($1)', [bad]),
    /stale publication cutoff/,
  );
  assert.deepEqual(await current(reader), newState);
  console.log(
    'PASS atomic view/pointer switch, blocked concurrent reader, independent pinned queries and CSV exports',
  );
  console.log(
    `PASS PostgreSQL ${pins.images.postgres.tag} ${pins.images.postgres.digest}; cutoffs 100 -> 102`,
  );
} finally {
  for (const client of clients.reverse()) await client.end().catch(() => {});
  for (const name of containers.reverse()) {
    docker(['rm', '-f', '-v', name]);
    console.log(`CLEANED ${name}`);
  }
}
