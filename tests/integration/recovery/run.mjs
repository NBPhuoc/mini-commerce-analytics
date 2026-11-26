// The only entry point creates its own synthetic resources; it accepts no endpoints or names.
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { request, expect } from '../../../infra/object-storage/s3.mjs';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };

const nonce = randomBytes(12).toString('hex');
const env = { ...process.env, POSTGRES_PASSWORD: randomBytes(24).toString('hex'), RUSTFS_ACCESS_KEY: randomBytes(16).toString('hex'), RUSTFS_SECRET_KEY: randomBytes(24).toString('hex'), RUSTFS_CONSOLE_ENABLE: 'false' };
const ids = new Set();
const sha = (value) => createHash('sha256').update(value).digest('hex');
const image = (name) => `${pins.images[name].repository}@${pins.images[name].digest}`;
function docker(args, input) {
  const r = spawnSync('docker', args, { env, input, timeout: 120000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  if (r.error || r.status !== 0) throw new Error(`docker ${args[0]} failed: ${r.error?.message || r.stderr?.toString()}`);
  return r.stdout;
}
function start(kind) {
  const args = ['run', '-d', '--pull=never', '--platform', pins.images[kind].platform];
  if (kind === 'postgres') args.push('--tmpfs', '/var/lib/postgresql/data:rw,noexec,nosuid,size=256m', '-e', 'POSTGRES_PASSWORD');
  else args.push('-p', '127.0.0.1::9000', '-e', 'RUSTFS_ACCESS_KEY', '-e', 'RUSTFS_SECRET_KEY', '-e', 'RUSTFS_CONSOLE_ENABLE');
  const id = docker([...args, image(kind)]).toString().trim();
  assert.match(id, /^[a-f0-9]{64}$/);
  ids.add(id);
  return id;
}
function remove(id) {
  assert(ids.has(id), 'refusing to remove unowned container');
  docker(['rm', '-f', '-v', id]);
  ids.delete(id);
}
function sql(id, db, statement) {
  return docker(['exec', '-i', id, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db, '-At', '-c', statement]).toString().trim();
}
function createDb(id, db) { docker(['exec', id, 'createdb', '-U', 'postgres', db]); }
async function postgresReady(id) {
  for (let n = 0; n < 80; n++) {
    const r = spawnSync('docker', ['exec', id, 'pg_isready', '-U', 'postgres'], { timeout: 5000 });
    if (r.status === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('PostgreSQL startup timeout');
}
async function storageReady(id) {
  const port = docker(['port', id, '9000/tcp']).toString().match(/127\.0\.0\.1:(\d+)/)?.[1];
  assert(port, 'missing loopback port');
  const c = { endpoint: new URL(`http://127.0.0.1:${port}`), access: env.RUSTFS_ACCESS_KEY, secret: env.RUSTFS_SECRET_KEY };
  for (let n = 0; n < 80; n++) {
    try { if ((await fetch(new URL('/health/ready', c.endpoint), { signal: AbortSignal.timeout(2000) })).ok) return c; } catch { /* starting */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('RustFS startup timeout');
}
async function s3(c, method, path, body) {
  return expect(await request(c, method, path, body === undefined ? {} : { body }), method === 'PUT' ? [200] : [200], `${method} ${path}`);
}
const objectPath = '/mec-media/synthetic.bin';
function dump(id, db) { return docker(['exec', id, 'pg_dump', '-U', 'postgres', '-Fc', '-d', db]); }
function digestManifest(manifest) { return sha(JSON.stringify(manifest)); }
function verify(bundle) {
  assert.equal(bundle.manifest.schema, 'g3-recovery-fixture-v1');
  assert.equal(bundle.checksum, digestManifest(bundle.manifest), 'manifest checksum mismatch');
  assert.match(bundle.manifest.sourceCommit, /^[a-f0-9]{40}$/);
  assert(!Number.isNaN(Date.parse(bundle.manifest.time)));
  for (const name of ['oltp', 'analytics', 'roles', 'object']) assert.equal(sha(bundle[name]), bundle.manifest.digests[name], `${name} checksum mismatch`);
}
function reset({ environment, confirmation, target }, ownedTarget, destroy) {
  if (environment !== 'test' || confirmation !== 'synthetic-recovery-target' || target !== 'synthetic-recovery-target' || target !== ownedTarget) throw new Error('refusing reset: explicit test synthetic target and matching confirmation required');
  destroy();
}
async function backup(pg, storage) {
  // A single dump captures both OLTP schemas in one PostgreSQL snapshot.
  const oltp = dump(pg, 'fixture_oltp');
  const analytics = dump(pg, 'fixture_analytics');
  // Definitions are selected from the server; passwords and unrelated roles are never exported.
  const roles = Buffer.from(sql(pg, 'postgres', "SELECT format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;', rolname) FROM pg_roles WHERE rolname = 'fixture_reader' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls") + '\n');
  assert.match(roles.toString(), /^CREATE ROLE fixture_reader /);
  const object = Buffer.from(await (await s3(storage, 'GET', objectPath)).arrayBuffer());
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  assert.equal(git.status, 0);
  const manifest = { schema: 'g3-recovery-fixture-v1', time: new Date().toISOString(), sourceCommit: git.stdout.trim(), images: { postgres: pins.images.postgres.digest, rustfs: pins.images.rustfs.digest }, digests: { oltp: sha(oltp), analytics: sha(analytics), roles: sha(roles), object: sha(object) }, objectPath };
  return { oltp, analytics, roles, object, manifest, checksum: digestManifest(manifest) };
}
async function restore(bundle, pg, storage) {
  verify(bundle); // No target mutation before all bytes and manifest have been checked.
  docker(['exec', '-i', pg, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'], bundle.roles);
  for (const [db, archive] of [['fixture_oltp', bundle.oltp], ['fixture_analytics', bundle.analytics]]) {
    createDb(pg, db);
    docker(['exec', '-i', pg, 'pg_restore', '--exit-on-error', '--no-owner', '-U', 'postgres', '-d', db], archive);
  }
  await s3(storage, 'PUT', '/mec-media');
  await s3(storage, 'PUT', objectPath, bundle.object);
}

try {
  const sourcePg = start('postgres');
  const targetPg = start('postgres');
  const sourceS3 = start('rustfs');
  const targetS3 = start('rustfs');
  await Promise.all([postgresReady(sourcePg), postgresReady(targetPg)]);
  const sourceStorage = await storageReady(sourceS3);
  const targetStorage = await storageReady(targetS3);
  createDb(sourcePg, 'fixture_oltp');
  createDb(sourcePg, 'fixture_analytics');
  sql(sourcePg, 'postgres', 'CREATE ROLE fixture_reader NOLOGIN');
  sql(sourcePg, 'fixture_oltp', `CREATE SCHEMA merchant; CREATE SCHEMA mock_payment; CREATE TABLE merchant.orders (id int, ref text); CREATE TABLE mock_payment.receipts (id int, ref text); INSERT INTO merchant.orders VALUES (1, 'shared-ref'); INSERT INTO mock_payment.receipts VALUES (1, 'shared-ref'); GRANT USAGE ON SCHEMA merchant TO fixture_reader; GRANT SELECT ON merchant.orders TO fixture_reader;`);
  sql(sourcePg, 'fixture_analytics', `CREATE SCHEMA analytics; CREATE SCHEMA dagster; CREATE SCHEMA metabase; CREATE TABLE analytics.mart (value text); CREATE TABLE dagster.runs (value text); CREATE TABLE metabase.metadata (value text); INSERT INTO analytics.mart VALUES ('mart'); INSERT INTO dagster.runs VALUES ('run'); INSERT INTO metabase.metadata VALUES ('dashboard');`);
  await s3(sourceStorage, 'PUT', '/mec-media');
  const original = Buffer.from(`synthetic-object-${nonce}\0bytes`);
  await s3(sourceStorage, 'PUT', objectPath, original);
  const bundle = await backup(sourcePg, sourceStorage);
  verify(bundle);
  let called = false;
  for (const args of [{}, { environment: 'dev', confirmation: 'synthetic-recovery-target', target: 'synthetic-recovery-target' }, { environment: 'test', confirmation: 'wrong', target: 'synthetic-recovery-target' }, { environment: 'test', confirmation: 'synthetic-recovery-target', target: 'postgres' }]) assert.throws(() => reset(args, 'synthetic-recovery-target', () => { called = true; }), /refusing reset/);
  assert.equal(called, false);
  const corrupt = { ...bundle, object: Buffer.from('corrupt') };
  await assert.rejects(restore(corrupt, targetPg, targetStorage), /checksum mismatch/);
  assert.equal(sql(targetPg, 'postgres', "SELECT count(*) FROM pg_database WHERE datname LIKE 'fixture_%'"), '0');
  // Destroy the sources before restore to prove the archive contains the bytes needed.
  remove(sourcePg); remove(sourceS3);
  await restore(bundle, targetPg, targetStorage);
  assert.equal(sql(targetPg, 'fixture_oltp', 'SELECT o.ref = r.ref FROM merchant.orders o JOIN mock_payment.receipts r ON o.id=r.id'), 't');
  assert.equal(sql(targetPg, 'fixture_analytics', "SELECT (SELECT value FROM analytics.mart) || '|' || (SELECT value FROM dagster.runs) || '|' || (SELECT value FROM metabase.metadata)"), 'mart|run|dashboard');
  assert.equal(sql(targetPg, 'fixture_oltp', "SET ROLE fixture_reader; SELECT ref FROM merchant.orders"), 'SET\nshared-ref');
  assert.equal(sql(targetPg, 'fixture_oltp', "SELECT has_schema_privilege('fixture_reader','mock_payment','USAGE')"), 'f');
  assert.equal(sql(targetPg, 'fixture_oltp', "SELECT has_table_privilege('fixture_reader','merchant.orders','INSERT')"), 'f');
  const denial = spawnSync('docker', ['exec', targetPg, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'fixture_oltp', '-c', 'SET ROLE fixture_reader; SELECT * FROM mock_payment.receipts'], { encoding: 'utf8', timeout: 10000 });
  assert.notEqual(denial.status, 0);
  assert.match(denial.stderr, /permission denied/);
  assert.deepEqual(Buffer.from(await (await s3(targetStorage, 'GET', objectPath)).arrayBuffer()), original);
  reset({ environment: 'test', confirmation: 'synthetic-recovery-target', target: 'synthetic-recovery-target' }, 'synthetic-recovery-target', () => { docker(['exec', targetPg, 'dropdb', '-U', 'postgres', 'fixture_oltp']); });
  console.log('PASS SC-T07: pinned PostgreSQL and RustFS; both OLTP schemas, analytics and metadata, roles/grants and object bytes; corrupt archive refused; sources removed before restore; unsafe resets refused; synthetic target reset');
} finally {
  for (const id of [...ids].reverse()) {
    try { remove(id); } catch (error) { console.error(`fixture cleanup failed: ${error.message}`); process.exitCode = 1; }
  }
  if (ids.size === 0) console.log('CLEANUP PASS: removed only containers created by this run');
}
