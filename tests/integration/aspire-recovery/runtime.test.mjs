import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertPilotGuardAttachments, assertPilotVolume, createRun } from './runtime.mjs';
import { seedPilotMetadataPostgres } from './postgres.mjs';
import { assertMarkerRows, assertStorageMarker, verifyPilot } from '../../../infra/apphost/pilot-verify.mjs';

const pilot = {
  owner: '1'.repeat(32),
  adminPassword: '2'.repeat(64),
  customerHmacKey: '3'.repeat(64),
  appSecret: '4'.repeat(64),
  mockWriter: '5'.repeat(64),
  mockReader: '6'.repeat(64),
};

test('pilot creation requires explicit fresh or resume mode before Docker access', () => {
  assert.throws(() => createRun({ pilot }), /pilot fresh must be explicit/u);
});

test('pilot creation rejects invalid credentials before Docker access', () => {
  for (const field of ['owner', 'adminPassword', 'customerHmacKey', 'appSecret', 'mockWriter', 'mockReader'])
    assert.throws(() => createRun({ pilot: { ...pilot, fresh: false, [field]: 'invalid' } }), /invalid pilot/u);
});

test('pilot cannot use the recovery relay', () => {
  assert.throws(() => createRun({ pilot: { ...pilot, fresh: true }, pendingReplay: true }), /pilot cannot use/u);
});

test('resume requires the exact owned volume, role, and local driver', () => {
  const volume = {
    Name: 'mec-postgres-pilot-' + pilot.owner,
    Driver: 'local',
    Options: null,
    Labels: { 'com.mec.pilot-owner': pilot.owner, 'com.mec.pilot-role': 'oltp' },
  };
  assert.doesNotThrow(() => assertPilotVolume(volume, volume.Name, 'oltp', pilot.owner));
  assert.throws(() => assertPilotVolume(undefined, volume.Name, 'oltp', pilot.owner), /missing/u);
  assert.throws(() => assertPilotVolume({ ...volume, Name: 'foreign' }, volume.Name, 'oltp', pilot.owner), /wrong/u);
  assert.throws(() => assertPilotVolume({ ...volume, Labels: {} }, volume.Name, 'oltp', pilot.owner), /foreign/u);
  assert.throws(() => assertPilotVolume(volume, volume.Name, 'analytics', pilot.owner), /role/u);
  assert.throws(() => assertPilotVolume({ ...volume, Driver: 'other' }, volume.Name, 'oltp', pilot.owner), /driver/u);
  assert.throws(() => assertPilotVolume({ ...volume, Options: { device: '/foreign' } }, volume.Name, 'oltp', pilot.owner), /options/u);
});

test('volume guard rejects concurrent attachments and lost guards', () => {
  assert.doesNotThrow(() => assertPilotGuardAttachments(['guard'], 'guard'));
  assert.throws(() => assertPilotGuardAttachments([], 'guard'), /another container/u);
  assert.throws(() => assertPilotGuardAttachments(['guard', 'foreign'], 'guard'), /another container/u);
});

test('ownership markers reject missing, duplicate, and foreign values', () => {
  assert.doesNotThrow(() => assertMarkerRows([{ marker: pilot.owner }], pilot.owner));
  assert.throws(() => assertMarkerRows([], pilot.owner), /invalid/u);
  assert.throws(() => assertMarkerRows([{ marker: pilot.owner }, { marker: pilot.owner }], pilot.owner), /invalid/u);
  assert.throws(() => assertMarkerRows([{ marker: '0'.repeat(32) }], pilot.owner), /foreign/u);
  const bytes = Buffer.concat([Buffer.from('mec-aspire-recovery\0', 'ascii'), Buffer.from(pilot.owner, 'hex'), Buffer.from([0, 255, 17, 128, 65, 0, 254])]);
  assert.doesNotThrow(() => assertStorageMarker(bytes, pilot.owner));
  assert.throws(() => assertStorageMarker(bytes, '0'.repeat(32)), /foreign/u);
});

test('fresh pilot writes separate metadata markers to both exact databases', async () => {
  const calls = [];
  const ctx = {
    containers: { oltp: 'oltp-id', analytics: 'analytics-id' },
    docker(args, options) {
      if (args.includes('printenv')) return 'analytics_' + 'a'.repeat(24);
      calls.push({ args, sql: options.input });
      return '';
    },
  };
  await seedPilotMetadataPostgres(ctx, pilot.owner);
  assert.deepEqual(calls.map(({ args }) => args[args.indexOf('-d') + 1]), ['dagster', 'metabase']);
  for (const call of calls) {
    assert.match(call.sql, new RegExp(`CREATE TABLE public\\.recovery_${pilot.owner}`));
    assert.match(call.sql, /REVOKE ALL/u);
  }
});

test('resume barrier verifies both metadata databases before storage and fails closed', async () => {
  const env = {
    MEC_PILOT_OWNER: pilot.owner,
    BOOTSTRAP_ADMIN_DATABASE_URL: 'postgresql://postgres:secret@127.0.0.1:5432/mec',
    ANALYTICS_ADMIN_DATABASE_URL: 'postgresql://postgres:secret@127.0.0.1:5433/analytics_aaaaaaaaaaaaaaaaaaaaaaaa',
  };
  const calls = [];
  const checks = {
    async database(url, schemas, owner) {
      calls.push([new URL(url).pathname, schemas, owner]);
    },
    async storage(owner) { calls.push(['storage', owner]); },
    async admin() { throw new Error('unexpected admin check'); },
  };
  await verifyPilot('barrier', env, checks);
  assert.deepEqual(calls.map((call) => call[0]),
    ['/mec', '/analytics_aaaaaaaaaaaaaaaaaaaaaaaa', '/dagster', '/metabase', 'storage']);
  calls.length = 0;
  await assert.rejects(verifyPilot('barrier', env, {
    ...checks,
    async database(url, schemas, owner) {
      if (new URL(url).pathname === '/metabase') throw new Error('foreign metadata marker');
      await checks.database(url, schemas, owner);
    },
  }), /foreign metadata marker/u);
  assert(!calls.some((call) => call[0] === 'storage'));
});
