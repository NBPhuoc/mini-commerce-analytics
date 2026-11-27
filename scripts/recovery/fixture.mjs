// The only entry point creates its own synthetic resources; it accepts no endpoints or names.
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { request, expect } from '../../infra/object-storage/s3.mjs';
import pins from '../../infra/versions.lock.json' with { type: 'json' };
import { classifyFailure, recoveryStage } from './diagnostic.mjs';

const env = {
  ...process.env,
  POSTGRES_PASSWORD: randomBytes(24).toString('hex'),
  RUSTFS_ACCESS_KEY: randomBytes(16).toString('hex'),
  RUSTFS_SECRET_KEY: randomBytes(24).toString('hex'),
  RUSTFS_CONSOLE_ENABLE: 'false',
};
const runId = randomBytes(16).toString('hex');
const testOwner = process.env.MEC_G3_RECOVERY_TEST_OWNER;
if (testOwner) assert.match(testOwner, /^[a-f0-9]{32}$/u);
const names = new Set();
const sha = (value) => createHash('sha256').update(value).digest('hex');
const image = (name) =>
  `${pins.images[name].repository}@${pins.images[name].digest}`;
function docker(args, input, stage) {
  const label = recoveryStage(stage ?? `docker ${args[0]}`);
  const r = spawnSync('docker', args, {
    env,
    input,
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error || r.status !== 0)
    throw new Error(`${label} failed: ${classifyFailure(r)}`);
  return r.stdout;
}
function start(kind, stage) {
  const name = `mec-g3-recovery-${runId}-${names.size + 1}`;
  names.add(name);
  const args = ['run', '-d', '--platform', pins.images[kind].platform];
  args.push('--name', name, '--label', 'mec.g3.recovery=' + runId);
  if (testOwner) args.push('--label', 'mec.g3.recovery-test=' + testOwner);
  if (kind === 'postgres')
    args.push(
      '--network',
      'none',
      '--tmpfs',
      '/var/lib/postgresql/data:rw,noexec,nosuid,size=256m',
      '-e',
      'POSTGRES_PASSWORD',
    );
  else
    args.push(
      '-p',
      '127.0.0.1::9000',
      '-e',
      'RUSTFS_ACCESS_KEY',
      '-e',
      'RUSTFS_SECRET_KEY',
      '-e',
      'RUSTFS_CONSOLE_ENABLE',
    );
  const id = docker([...args, image(kind)], undefined, stage)
    .toString()
    .trim();
  assert.match(id, /^[a-f0-9]{64}$/);
  return id;
}
function remove(name) {
  assert(names.has(name), 'refusing to remove unowned container');
  const result = spawnSync(
    'docker',
    [
      'container',
      'inspect',
      '--format',
      '{{.Id}} {{index .Config.Labels "mec.g3.recovery"}}',
      name,
    ],
    { encoding: 'utf8', timeout: 15000, windowsHide: true },
  );
  if (result.status === 0) {
    const [id, owner] = result.stdout.trim().split(' ');
    assert.match(id, /^[0-9a-f]{64}$/u);
    assert.equal(owner, runId, 'fixture container owner mismatch');
    docker(['rm', '-f', '-v', id]);
  } else if (
    result.error ||
    !/no such (container|object)/i.test(result.stderr ?? '')
  ) {
    throw new Error('unable to verify fixture container ownership');
  }
  names.delete(name);
}
function sql(id, db, statement, stage) {
  return docker(
    [
      'exec',
      '-i',
      id,
      'psql',
      '-X',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'postgres',
      '-d',
      db,
      '-At',
      '-c',
      statement,
    ],
    undefined,
    stage,
  )
    .toString()
    .trim();
}
function createDb(id, db, stage) {
  docker(['exec', id, 'createdb', '-U', 'postgres', db], undefined, stage);
}
async function postgresReady(id) {
  let lastResult;
  for (let n = 0; n < 80; n++) {
    lastResult = spawnSync(
      'docker',
      [
        'exec',
        '-e',
        'PGPASSWORD',
        id,
        'psql',
        '-X',
        '-w',
        '-h',
        '127.0.0.1',
        '-U',
        'postgres',
        '-d',
        'postgres',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        'SELECT 1',
      ],
      { env: { ...env, PGPASSWORD: env.POSTGRES_PASSWORD }, timeout: 5000 },
    );
    if (!lastResult.error && lastResult.status === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `PostgreSQL startup timeout: readiness check failed: ${classifyFailure(lastResult)}`,
  );
}
async function storageReady(id) {
  const port = docker(['port', id, '9000/tcp'])
    .toString()
    .match(/127\.0\.0\.1:(\d+)/)?.[1];
  assert(port, 'missing loopback port');
  const c = {
    endpoint: new URL(`http://127.0.0.1:${port}`),
    access: env.RUSTFS_ACCESS_KEY,
    secret: env.RUSTFS_SECRET_KEY,
  };
  for (let n = 0; n < 80; n++) {
    try {
      if (
        (
          await fetch(new URL('/health/ready', c.endpoint), {
            signal: AbortSignal.timeout(2000),
          })
        ).ok
      )
        return c;
    } catch {
      /* starting */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('RustFS startup timeout');
}
async function s3(c, method, path, body) {
  return expect(
    await request(c, method, path, body === undefined ? {} : { body }),
    [200],
    `${method} ${path}`,
  );
}

const objectPath = '/mec-media/synthetic.bin';
const databases = {
  oltp: 'fixture_oltp',
  warehouse: 'fixture_analytics',
  dagster: 'fixture_dagster',
  metabase: 'fixture_metabase',
};
const keys = [...Object.keys(databases), 'roles', 'object'];
const role =
  'CREATE ROLE fixture_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;\n';
const images = {
  postgres: pins.images.postgres.digest,
  rustfs: pins.images.rustfs.digest,
};
const hashManifest = (manifest) => sha(JSON.stringify(manifest));
const databaseOwner = (environment, stream) =>
  stream === 'oltp' ? environment.oltp : environment.warehouse;

async function fresh() {
  const oltp = start('postgres');
  const warehouse = start('postgres');
  const object = start('rustfs');
  await Promise.all([postgresReady(oltp), postgresReady(warehouse)]);
  return { oltp, warehouse, storage: await storageReady(object) };
}

export async function createArchive() {
  const source = await fresh();
  for (const [stream, db] of Object.entries(databases))
    createDb(databaseOwner(source, stream), db);
  sql(source.oltp, 'postgres', role);
  sql(
    source.oltp,
    databases.oltp,
    [
      'CREATE SCHEMA merchant; CREATE SCHEMA mock_payment;',
      'CREATE TABLE merchant.orders (id int, ref text);',
      'CREATE TABLE mock_payment.receipts (id int, ref text);',
      "INSERT INTO merchant.orders VALUES (1, 'shared-ref');",
      "INSERT INTO mock_payment.receipts VALUES (1, 'shared-ref');",
      'GRANT USAGE ON SCHEMA merchant TO fixture_reader;',
      'GRANT SELECT ON merchant.orders TO fixture_reader;',
    ].join(' '),
  );
  sql(
    source.warehouse,
    databases.warehouse,
    'CREATE TABLE source_cutoff (revision bigint); INSERT INTO source_cutoff VALUES (7)',
  );
  sql(
    source.warehouse,
    databases.dagster,
    "CREATE TABLE runs (value text); INSERT INTO runs VALUES ('run')",
  );
  sql(
    source.warehouse,
    databases.metabase,
    "CREATE TABLE metadata (value text); INSERT INTO metadata VALUES ('dashboard')",
  );
  await s3(source.storage, 'PUT', '/mec-media');
  await s3(source.storage, 'PUT', objectPath, randomBytes(37));
  const payloads = Object.fromEntries(
    Object.entries(databases).map(([stream, db]) =>
      // A single custom-format dump captures both OLTP schemas.
      [
        stream,
        docker([
          'exec',
          databaseOwner(source, stream),
          'pg_dump',
          '-U',
          'postgres',
          '-Fc',
          '-d',
          db,
        ]),
      ],
    ),
  );
  payloads.roles = Buffer.from(
    sql(
      source.oltp,
      'postgres',
      [
        "SELECT format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;', rolname)",
        "FROM pg_roles WHERE rolname = 'fixture_reader' AND NOT rolcanlogin AND NOT rolsuper",
        'AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls',
      ].join(' '),
    ) + '\n',
  );
  payloads.object = Buffer.from(
    await (await s3(source.storage, 'GET', objectPath)).arrayBuffer(),
  );
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  assert.equal(git.status, 0, 'source commit required');
  const manifest = {
    schema: 'g3-recovery-fixture-v1',
    time: new Date().toISOString(),
    sourceCommit: git.stdout.trim(),
    images,
    cutoff: sql(
      source.warehouse,
      databases.warehouse,
      'SELECT revision FROM source_cutoff',
    ),
    objectPath,
    digests: Object.fromEntries(keys.map((key) => [key, sha(payloads[key])])),
  };
  const archive =
    JSON.stringify({
      manifest,
      checksum: hashManifest(manifest),
      payloads: Object.fromEntries(
        keys.map((key) => [key, payloads[key].toString('base64')]),
      ),
    }) + '\n';
  decode(archive);
  return archive;
}

function decode(archive) {
  const { manifest, checksum, payloads } = JSON.parse(archive);
  assert.equal(
    manifest.schema,
    'g3-recovery-fixture-v1',
    'unknown backup format',
  );
  assert.equal(checksum, hashManifest(manifest), 'manifest checksum mismatch');
  assert.match(manifest.sourceCommit, /^[0-9a-f]{40}$/u);
  assert(!Number.isNaN(Date.parse(manifest.time)), 'invalid backup time');
  assert.deepEqual(manifest.images, images, 'image pins differ');
  assert.equal(manifest.objectPath, objectPath);
  assert.match(manifest.cutoff, /^[0-9]+$/u);
  const bytes = Object.fromEntries(
    keys.map((key) => {
      assert.equal(typeof payloads[key], 'string', 'missing backup entry');
      const data = Buffer.from(payloads[key], 'base64');
      assert.equal(
        data.toString('base64'),
        payloads[key],
        'invalid backup encoding',
      );
      assert.equal(
        sha(data),
        manifest.digests[key],
        key + ' checksum mismatch',
      );
      return [key, data];
    }),
  );
  assert.equal(bytes.roles.toString(), role, 'unexpected fixture role');
  return { manifest, bytes };
}

export async function restoreArchive(archive) {
  const { manifest, bytes } = decode(archive);
  const target = await fresh();
  sql(target.oltp, 'postgres', role);
  for (const [stream, db] of Object.entries(databases)) {
    const container = databaseOwner(target, stream);
    createDb(container, db);
    docker(
      [
        'exec',
        '-i',
        container,
        'pg_restore',
        '--exit-on-error',
        '--no-owner',
        '-U',
        'postgres',
        '-d',
        db,
      ],
      bytes[stream],
    );
  }
  await s3(target.storage, 'PUT', '/mec-media');
  await s3(target.storage, 'PUT', objectPath, bytes.object);
  assert.equal(
    sql(
      target.oltp,
      databases.oltp,
      'SELECT o.ref = r.ref FROM merchant.orders o JOIN mock_payment.receipts r ON o.id = r.id',
    ),
    't',
  );
  assert.equal(
    sql(
      target.oltp,
      databases.oltp,
      'SET ROLE fixture_reader; SELECT ref FROM merchant.orders',
    ),
    'SET\nshared-ref',
  );
  assert.equal(
    sql(
      target.oltp,
      databases.oltp,
      "SELECT has_table_privilege('fixture_reader','merchant.orders','INSERT')",
    ),
    'f',
  );
  const denial = spawnSync(
    'docker',
    [
      'exec',
      target.oltp,
      'psql',
      '-X',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'postgres',
      '-d',
      databases.oltp,
      '-c',
      'SET ROLE fixture_reader; SELECT * FROM mock_payment.receipts',
    ],
    { encoding: 'utf8', timeout: 10000 },
  );
  assert.notEqual(denial.status, 0);
  assert.match(denial.stderr, /permission denied/);
  assert.equal(
    sql(
      target.warehouse,
      databases.warehouse,
      'SELECT revision FROM source_cutoff',
    ),
    manifest.cutoff,
  );
  assert.equal(
    sql(target.warehouse, databases.dagster, 'SELECT value FROM runs'),
    'run',
  );
  assert.equal(
    sql(target.warehouse, databases.metabase, 'SELECT value FROM metadata'),
    'dashboard',
  );
  assert.deepEqual(
    Buffer.from(
      await (await s3(target.storage, 'GET', objectPath)).arrayBuffer(),
    ),
    bytes.object,
  );
}

export async function resetFixture({ env, target, confirm }) {
  if (
    env !== 'test' ||
    target !== 'synthetic-recovery-target' ||
    confirm !== target
  ) {
    throw new Error(
      'refusing reset: explicit test synthetic target and matching confirmation required',
    );
  }
  const id = start('postgres', 'reset start postgres');
  await postgresReady(id);
  createDb(id, databases.oltp, 'reset create database');
  sql(
    id,
    databases.oltp,
    'CREATE TABLE fixture_before_reset (id int)',
    'reset create table',
  );
  docker(
    ['exec', id, 'dropdb', '-U', 'postgres', databases.oltp],
    undefined,
    'reset drop database',
  );
  assert.equal(
    sql(
      id,
      'postgres',
      "SELECT count(*) FROM pg_database WHERE datname = 'fixture_oltp'",
      'reset verify database removal',
    ),
    '0',
  );
}

export function cleanup() {
  for (const name of [...names].reverse()) {
    try {
      remove(name);
    } catch (error) {
      console.error('fixture cleanup failed: ' + error.message);
      process.exitCode = 1;
    }
  }
  if (names.size === 0)
    console.log('CLEANUP PASS: removed only containers created by this run');
}
