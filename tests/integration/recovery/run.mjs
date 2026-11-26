// SC-T07 feasibility fixture; never targets an application or developer database.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };

const suffix = randomBytes(8).toString('hex');
const prefix = `sc-t07-${suffix}`;
const source = `${prefix}-source`;
const target = `${prefix}-target`;
const sourceDb = `${prefix.replaceAll('-', '_')}_source`;
const restoreA = `${prefix.replaceAll('-', '_')}_restore_a`;
const restoreB = `${prefix.replaceAll('-', '_')}_restore_b`;
const password = randomBytes(24).toString('hex');
const image = `${pins.images.postgres.repository}@${pins.images.postgres.digest}`;
const children = [source, target];
const started = new Set();

function docker(...args) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    input: args.includes('pg_restore') ? archive : undefined,
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, POSTGRES_PASSWORD: password },
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout;
}

let archive;
function resetFixtureTarget(database, fixtureDatabase, destroy) {
  if (
    database !== fixtureDatabase ||
    !database.startsWith(`${prefix.replaceAll('-', '_')}_restore_`) ||
    ['postgres', 'template0', 'template1'].includes(database)
  ) {
    throw new Error(`refusing reset outside this fixture: ${database}`);
  }
  return destroy(database);
}

function psql(container, database, sql) {
  return docker(
    'exec',
    '-i',
    container,
    'psql',
    '-X',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    'postgres',
    '-d',
    database,
    '-At',
    '-c',
    sql,
  ).trim();
}

function createDatabase(container, database) {
  docker('exec', container, 'createdb', '-U', 'postgres', database);
}

function start(name) {
  docker(
    'run',
    '-d',
    '--name',
    name,
    '--platform',
    pins.images.postgres.platform,
    '--tmpfs',
    '/var/lib/postgresql/data:rw,noexec,nosuid,size=512m',
    '-e',
    'POSTGRES_PASSWORD',
    image,
  );
  started.add(name);
}

function ready(name) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const result = spawnSync(
      'docker',
      ['exec', name, 'pg_isready', '-U', 'postgres'],
      {
        encoding: 'utf8',
        timeout: 5_000,
        maxBuffer: 1024 * 1024,
      },
    );
    if (result.status === 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
  throw new Error(`PostgreSQL did not become ready: ${name}`);
}

try {
  start(source);
  start(target);
  ready(source);
  ready(target);
  createDatabase(source, sourceDb);
  psql(
    source,
    sourceDb,
    `CREATE TABLE recovery_sample (id integer PRIMARY KEY, payload text NOT NULL); INSERT INTO recovery_sample VALUES (1, 'synthetic-sample-${suffix}');`,
  );

  archive = spawnSync(
    'docker',
    ['exec', source, 'pg_dump', '-U', 'postgres', '-Fc', '-d', sourceDb],
    {
      encoding: null,
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (archive.error) throw archive.error;
  assert.equal(
    archive.status,
    0,
    `pg_dump failed: ${archive.stderr?.toString()}`,
  );
  archive = archive.stdout;
  assert.ok(archive.length > 0, 'pg_dump emitted an empty archive');

  for (const database of [restoreA, restoreB]) {
    createDatabase(target, database);
    docker(
      'exec',
      '-i',
      target,
      'pg_restore',
      '-U',
      'postgres',
      '-d',
      database,
      '--no-owner',
      '--no-privileges',
    );
  }
  const expected = `1|synthetic-sample-${suffix}`;
  assert.equal(
    psql(target, restoreA, "SELECT id || '|' || payload FROM recovery_sample"),
    expected,
  );
  assert.equal(
    psql(target, restoreB, "SELECT id || '|' || payload FROM recovery_sample"),
    expected,
  );
  assert.equal(
    psql(source, sourceDb, "SELECT id || '|' || payload FROM recovery_sample"),
    expected,
  );

  psql(
    target,
    restoreA,
    "UPDATE recovery_sample SET payload = 'target-only-change' WHERE id = 1",
  );
  assert.equal(
    psql(target, restoreB, 'SELECT payload FROM recovery_sample'),
    `synthetic-sample-${suffix}`,
  );
  assert.equal(
    psql(source, sourceDb, 'SELECT payload FROM recovery_sample'),
    `synthetic-sample-${suffix}`,
  );

  let destructiveCalls = 0;
  assert.throws(
    () =>
      resetFixtureTarget('postgres', restoreA, () => {
        destructiveCalls += 1;
      }),
    /refusing reset outside this fixture/,
  );
  assert.equal(
    destructiveCalls,
    0,
    'unsafe reset invoked a destructive action',
  );
  assert.equal(
    psql(target, 'postgres', 'SELECT 1'),
    '1',
    'unsafe reset altered the protected postgres database',
  );
  assert.equal(
    psql(source, sourceDb, 'SELECT payload FROM recovery_sample'),
    `synthetic-sample-${suffix}`,
  );
  console.log(
    `PASS SC-T07: pinned ${pins.images.postgres.tag} PostgreSQL source + target; two isolated restores; unsafe reset refused before action; ${archive.length} archive bytes`,
  );
} finally {
  for (const name of [...started].reverse()) {
    assert.ok(
      children.includes(name) && name.startsWith(prefix),
      `refusing cleanup outside fixture: ${name}`,
    );
    const result = spawnSync('docker', ['rm', '-f', '-v', name], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    if (result.status !== 0)
      throw new Error(
        `cleanup of fixture container ${name} failed: ${result.stderr}`,
      );
  }
  for (const name of children) {
    const inspect = spawnSync('docker', ['inspect', name], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.notEqual(
      inspect.status,
      0,
      `fixture container remains after cleanup: ${name}`,
    );
  }
  console.log(
    `CLEANUP PASS: removed only fixture-owned containers ${[...started].join(', ')}; no pre-existing container or volume was targeted; PostgreSQL data used tmpfs`,
  );
}
