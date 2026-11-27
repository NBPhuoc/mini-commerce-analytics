import assert from 'node:assert/strict';
import { link, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setPrivateFixtureAcl } from '../../tests/integration/retention/windows-private-fixture.mjs';
import { openOperationalStore } from './operational-store.mjs';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'mec-diagnostics-'));
  if (process.platform === 'win32') setPrivateFixtureAcl(directory);
  return directory;
}

test('stores only classified metadata, never messages, PII, tokens or webhook bodies', async (t) => {
  const directory = await fixture();
  const store = await openOperationalStore({ directory, create: true, clock: () => 1000 });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  store.record({ source: 'provider', level: 'error', statusCode: 503, durationMs: 40,
    message: 'person@example.test bearer secret-token', body: { phone: '0901234567' },
    headers: { authorization: 'secret-token' }, note: 'private address' });
  assert.deepEqual(store.read(), [{ recorded_at: 1000, source: 'provider', level: 'error', status_code: 503, duration_ms: 40 }]);
  assert.throws(() => store.record({ source: 'person@example.test', level: 'error' }), /classification/);
  assert.throws(() => store.record({ source: 'provider', level: 'secret-token' }), /classification/);
  let reads = 0;
  store.record({ get source() { return ++reads === 1 ? 'provider' : 'secret-token'; }, level: 'info' });
  assert.equal(store.read()[1].source, 'provider');
});

test('restart catch-up honors the exact 30-day boundary and drains backlog in bounded batches', async (t) => {
  const directory = await fixture();
  const day = 86400000;
  let now = 100 * day;
  let store = await openOperationalStore({ directory, create: true, clock: () => now });
  store.record({ source: 'worker', level: 'info' });
  store.close();
  const db = new DatabaseSync(join(directory, 'operational-diagnostics.sqlite'));
  db.exec('BEGIN');
  const insert = db.prepare("INSERT INTO diagnostics(recorded_at, source, level) VALUES (?, 'worker', 'info')");
  for (let i = 0; i < 1000; i++) insert.run(now);
  db.exec('COMMIT');
  db.close();
  now += 30 * day;
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  store = await openOperationalStore({ directory, clock: () => now });
  assert.deepEqual(store.purge(), { deleted: 0, remaining: false });
  now++;
  assert.deepEqual(store.purge(), { deleted: 1000, remaining: true });
  assert.deepEqual(store.purge(), { deleted: 1, remaining: false });
  assert.deepEqual(store.read(), []);
});

test('locked database reports failure, preserves backlog, and catches up when unlocked', async (t) => {
  const directory = await fixture();
  let now = 100 * 86400000;
  const store = await openOperationalStore({ directory, create: true, clock: () => now });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  store.record({ source: 'application', level: 'warn' });
  now += 31 * 86400000;
  const other = new DatabaseSync(join(directory, 'operational-diagnostics.sqlite'));
  other.exec('BEGIN IMMEDIATE');
  assert.throws(() => store.purge(), /retention failed/);
  other.exec('ROLLBACK');
  other.close();
  assert.equal(store.read().length, 1);
  assert.deepEqual(store.purge(), { deleted: 1, remaining: false });
});

test('refuses an existing store at creation and hard-linked diagnostic file on reopen', async (t) => {
  const directory = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = await openOperationalStore({ directory, create: true });
  store.close();
  await assert.rejects(openOperationalStore({ directory, create: true }));
  await link(join(directory, 'operational-diagnostics.sqlite'), join(directory, 'foreign-copy'));
  await assert.rejects(openOperationalStore({ directory }), /links/);
});

test('rejects foreign databases and added delete triggers without modifying their data', async (t) => {
  const directory = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'operational-diagnostics.sqlite');
  const foreign = new DatabaseSync(path);
  foreign.exec("CREATE TABLE diagnostics(id INTEGER, recorded_at INTEGER, source TEXT, level TEXT, status_code INTEGER, duration_ms INTEGER); INSERT INTO diagnostics VALUES(1, 1, 'worker', 'info', NULL, NULL)");
  foreign.close();
  await assert.rejects(openOperationalStore({ directory }), /Cannot open/);
  const inspect = new DatabaseSync(path);
  assert.equal(inspect.prepare('SELECT count(*) AS n FROM diagnostics').get().n, 1);
  inspect.close();
});

test('retention rejects a trigger introduced after opening the store', async (t) => {
  const directory = await fixture();
  const store = await openOperationalStore({ directory, create: true, clock: () => 100 * 86400000 });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  store.record({ source: 'worker', level: 'info' });
  const other = new DatabaseSync(join(directory, 'operational-diagnostics.sqlite'));
  other.exec('CREATE TRIGGER foreign_trigger AFTER DELETE ON diagnostics BEGIN DELETE FROM diagnostics; END');
  other.close();
  assert.throws(() => store.purge(), /retention failed/);
  assert.equal(store.read().length, 1);
});
