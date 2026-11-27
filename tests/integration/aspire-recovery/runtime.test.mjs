import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertPilotCleanupSafe,
  assertPilotGuardAttachments,
  assertPilotVolumesDetached,
  assertPilotVolume,
  assertPilotContentTrusted,
  assertReconciledPilotSession,
  assertRestorablePilotSeal,
  createRun,
  destroyPresentPilotVolumes,
  pilotVolumeMarkerCommand,
  releasePilotGuard,
} from './runtime.mjs';
import { seedPilotMetadataPostgres } from './postgres.mjs';
import {
  assertMarkerRows,
  assertStorageMarker,
  verifyPilot,
} from '../../../infra/apphost/pilot-verify.mjs';

const pilot = {
  owner: '1'.repeat(32),
  adminPassword: '2'.repeat(64),
  customerHmacKey: '3'.repeat(64),
  appSecret: '4'.repeat(64),
  mockWriter: '5'.repeat(64),
  mockReader: '6'.repeat(64),
};

test('retained pilot content cannot be started or destroyed based on root markers alone', () => {
  assert.throws(
    () => assertPilotContentTrusted({ ...pilot, fresh: false }, 'start'),
    /resume disabled/u,
  );
  assert.throws(
    () => assertPilotContentTrusted(pilot, 'destroy', ['volume']),
    /destruction disabled/u,
  );
  assert.doesNotThrow(() =>
    assertPilotContentTrusted({ ...pilot, fresh: true }, 'start'),
  );
  assert.doesNotThrow(() => assertPilotContentTrusted(pilot, 'destroy', []));
});

test('pilot cleanup refuses missing sessions and force removal while recovery fixtures retain their existing fallback', () => {
  assert.doesNotThrow(() => assertPilotCleanupSafe(pilot, true));
  assert.throws(
    () => assertPilotCleanupSafe(pilot, false),
    /retain the pilot lock/u,
  );
  assert.doesNotThrow(() => assertPilotCleanupSafe(undefined, false));
});

test('cleanup rejects every remaining pilot volume attachment, even before launch', () => {
  const volumes = { storage: 's', oltp: 'o', analytics: 'a' };
  assert.doesNotThrow(() => assertPilotVolumesDetached(volumes, () => []));
  for (const attached of Object.values(volumes))
    assert.throws(
      () =>
        assertPilotVolumesDetached(volumes, (name) =>
          name === attached ? ['scanner'] : [],
        ),
      /remains attached/u,
    );
});

test('a consumed seal is restorable only after verified cleanup without any launch attempt', () => {
  const manifest = { verified: true };
  const state = {
    verifiedSeal: manifest,
    cleanupSucceeded: true,
    launchAttempted: false,
    launched: false,
    launchUncertain: false,
    guard: undefined,
    scannerUncertain: false,
  };
  assert.equal(assertRestorablePilotSeal(state), manifest);
  for (const change of [
    { verifiedSeal: undefined },
    { cleanupSucceeded: false },
    { launchAttempted: true },
    { launched: true },
    { launchUncertain: true },
    { guard: 'guard' },
    { scannerUncertain: true },
  ]) {
    assert.throws(
      () => assertRestorablePilotSeal({ ...state, ...change }),
      /cannot be restored/u,
    );
  }
});

test('guard release validates all volume attachments before removing the guard', () => {
  const pilotVolumes = { storage: 's', oltp: 'o', analytics: 'a' };
  const removed = [];
  const options = {
    guard: 'guard',
    guardToken: 'token',
    pilotVolumes,
    writable: false,
    inspectGuard: () => ({
      Config: { Labels: { 'com.mec.pilot-guard': 'token' } },
      State: { Running: false },
      Mounts: Object.entries(pilotVolumes).map(([role, name]) => ({
        Type: 'volume',
        Name: name,
        Destination: '/guard/' + role,
        RW: false,
      })),
    }),
    verifyVolume: () => {},
    attachedTo: (name) => (name === 'a' ? ['guard', 'other'] : ['guard']),
    remove: (id) => removed.push(id),
  };
  assert.throws(() => releasePilotGuard(options), /another container/u);
  assert.deepEqual(removed, []);
  releasePilotGuard({ ...options, attachedTo: () => ['guard'] });
  assert.deepEqual(removed, ['guard']);
});

test('pilot creation requires explicit fresh or resume mode before Docker access', () => {
  assert.throws(() => createRun({ pilot }), /pilot fresh must be explicit/u);
});

test('pilot creation rejects invalid credentials before Docker access', () => {
  for (const field of [
    'owner',
    'adminPassword',
    'customerHmacKey',
    'appSecret',
    'mockWriter',
    'mockReader',
  ])
    assert.throws(
      () =>
        createRun({ pilot: { ...pilot, fresh: false, [field]: 'invalid' } }),
      /invalid pilot/u,
    );
});

test('pilot cannot use the recovery relay', () => {
  assert.throws(
    () => createRun({ pilot: { ...pilot, fresh: true }, pendingReplay: true }),
    /pilot cannot use/u,
  );
});

test('resume requires the exact owned volume, role, and local driver', () => {
  const volume = {
    Name: 'mec-postgres-pilot-' + pilot.owner,
    Driver: 'local',
    Options: null,
    Labels: {
      'com.mec.pilot-owner': pilot.owner,
      'com.mec.pilot-role': 'oltp',
    },
  };
  assert.doesNotThrow(() =>
    assertPilotVolume(volume, volume.Name, 'oltp', pilot.owner),
  );
  assert.throws(
    () => assertPilotVolume(undefined, volume.Name, 'oltp', pilot.owner),
    /missing/u,
  );
  assert.throws(
    () =>
      assertPilotVolume(
        { ...volume, Name: 'foreign' },
        volume.Name,
        'oltp',
        pilot.owner,
      ),
    /wrong/u,
  );
  assert.throws(
    () =>
      assertPilotVolume(
        { ...volume, Labels: {} },
        volume.Name,
        'oltp',
        pilot.owner,
      ),
    /foreign/u,
  );
  assert.throws(
    () => assertPilotVolume(volume, volume.Name, 'analytics', pilot.owner),
    /role/u,
  );
  assert.throws(
    () =>
      assertPilotVolume(
        { ...volume, Driver: 'other' },
        volume.Name,
        'oltp',
        pilot.owner,
      ),
    /driver/u,
  );
  assert.throws(
    () =>
      assertPilotVolume(
        { ...volume, Options: { device: '/foreign' } },
        volume.Name,
        'oltp',
        pilot.owner,
      ),
    /options/u,
  );
});

test('volume guard rejects concurrent attachments and lost guards', () => {
  assert.doesNotThrow(() => assertPilotGuardAttachments(['guard'], 'guard'));
  assert.throws(
    () => assertPilotGuardAttachments([], 'guard'),
    /another container/u,
  );
  assert.throws(
    () => assertPilotGuardAttachments(['guard', 'foreign'], 'guard'),
    /another container/u,
  );
});

test('resume marker preflight mounts every volume read-only without Docker copy-up', () => {
  const volumes = { storage: 'storage', oltp: 'oltp', analytics: 'analytics' };
  const args = pilotVolumeMarkerCommand(
    volumes,
    pilot.owner,
    'postgres-image',
    false,
    'check',
  );
  for (const [role, name] of Object.entries(volumes)) {
    assert(
      args.includes(
        `type=volume,src=${name},dst=/guard/${role},volume-nocopy,readonly`,
      ),
    );
    assert(
      args[args.indexOf('-c') + 1].includes(`/guard/${role}/.mec-pilot-owner`),
    );
    assert(
      args[args.indexOf('-c') + 1].includes(`/guard/${role}/.mec-pilot-ready`),
    );
  }
  assert(!args[args.indexOf('-c') + 1].includes('printf'));
  assert.equal(args.at(-1), pilot.owner);
});

test('fresh marker creation checks all markers before writing any', () => {
  const args = pilotVolumeMarkerCommand(
    { storage: 's', oltp: 'o', analytics: 'a' },
    pilot.owner,
    'postgres-image',
    true,
  );
  const script = args[args.indexOf('-c') + 1];
  assert(script.lastIndexOf('find /guard/') < script.indexOf('printf'));
  assert.equal(args.filter((arg) => arg.includes('volume-nocopy')).length, 3);
});

test('partial pilot destruction validates every present target before removing any', () => {
  const volumes = { storage: 's', oltp: 'o', analytics: 'a' };
  const removed = [];
  const verify = (name) => {
    if (name === 'a') throw new Error('foreign');
  };
  assert.throws(
    () =>
      destroyPresentPilotVolumes(
        volumes,
        new Set(['s', 'a']),
        verify,
        () => [],
        () => {},
        (name) => removed.push(name),
      ),
    /foreign/u,
  );
  assert.deepEqual(removed, []);
  assert.throws(
    () =>
      destroyPresentPilotVolumes(
        volumes,
        new Set(['s', 'a']),
        () => {},
        (name) => (name === 'a' ? ['foreign-container'] : []),
        () => {},
        (name) => removed.push(name),
      ),
    /attached/u,
  );
  assert.deepEqual(removed, []);
  assert.throws(
    () =>
      destroyPresentPilotVolumes(
        volumes,
        new Set(['s', 'a']),
        () => {},
        () => [],
        () => {
          throw new Error('missing or foreign marker');
        },
        (name) => removed.push(name),
      ),
    /missing or foreign marker/u,
  );
  assert.deepEqual(removed, []);
  destroyPresentPilotVolumes(
    volumes,
    new Set(['s', 'a']),
    () => {},
    () => [],
    (present) => assert.deepEqual(present, { storage: 's', analytics: 'a' }),
    (name) => removed.push(name),
  );
  assert.deepEqual(removed, ['s', 'a']);
});

test('detached launch reconciliation requires one session and owned graph evidence', () => {
  const session = { appHostPid: 123, cliPid: 456 };
  assert.doesNotThrow(() =>
    assertReconciledPilotSession([session], ['owned'], ['owned']),
  );
  assert.throws(() => assertReconciledPilotSession([], [], []), /unverified/u);
  assert.throws(
    () => assertReconciledPilotSession([], ['owned'], []),
    /unverified/u,
  );
  assert.throws(
    () =>
      assertReconciledPilotSession([session, session], ['owned'], ['owned']),
    /unverified/u,
  );
  assert.throws(
    () => assertReconciledPilotSession([session], [], []),
    /evidence/u,
  );
  assert.throws(
    () => assertReconciledPilotSession([session], ['owned'], ['foreign']),
    /evidence/u,
  );
  assert.throws(
    () =>
      assertReconciledPilotSession(
        [{ ...session, cliPid: 0 }],
        ['owned'],
        ['owned'],
      ),
    /unverified/u,
  );
});

test('ownership markers reject missing, duplicate, and foreign values', () => {
  assert.doesNotThrow(() =>
    assertMarkerRows([{ marker: pilot.owner }], pilot.owner),
  );
  assert.throws(() => assertMarkerRows([], pilot.owner), /invalid/u);
  assert.throws(
    () =>
      assertMarkerRows(
        [{ marker: pilot.owner }, { marker: pilot.owner }],
        pilot.owner,
      ),
    /invalid/u,
  );
  assert.throws(
    () => assertMarkerRows([{ marker: '0'.repeat(32) }], pilot.owner),
    /foreign/u,
  );
  const bytes = Buffer.concat([
    Buffer.from('mec-aspire-recovery\0', 'ascii'),
    Buffer.from(pilot.owner, 'hex'),
    Buffer.from([0, 255, 17, 128, 65, 0, 254]),
  ]);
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
  assert.deepEqual(
    calls.map(({ args }) => args[args.indexOf('-d') + 1]),
    ['dagster', 'metabase'],
  );
  for (const call of calls) {
    assert.match(
      call.sql,
      new RegExp(`CREATE TABLE public\\.recovery_${pilot.owner}`),
    );
    assert.match(call.sql, /REVOKE ALL/u);
  }
});

test('resume barrier verifies both metadata databases before storage and fails closed', async () => {
  const env = {
    MEC_PILOT_OWNER: pilot.owner,
    BOOTSTRAP_ADMIN_DATABASE_URL:
      'postgresql://postgres:secret@127.0.0.1:5432/mec',
    ANALYTICS_ADMIN_DATABASE_URL:
      'postgresql://postgres:secret@127.0.0.1:5433/analytics_aaaaaaaaaaaaaaaaaaaaaaaa',
  };
  const calls = [];
  const checks = {
    async database(url, schemas, owner) {
      calls.push([new URL(url).pathname, schemas, owner]);
    },
    async storage(owner) {
      calls.push(['storage', owner]);
    },
    async admin() {
      throw new Error('unexpected admin check');
    },
  };
  await verifyPilot('barrier', env, checks);
  assert.deepEqual(
    calls.map((call) => call[0]),
    [
      '/mec',
      '/analytics_aaaaaaaaaaaaaaaaaaaaaaaa',
      '/dagster',
      '/metabase',
      'storage',
    ],
  );
  calls.length = 0;
  await assert.rejects(
    verifyPilot('barrier', env, {
      ...checks,
      async database(url, schemas, owner) {
        if (new URL(url).pathname === '/metabase')
          throw new Error('foreign metadata marker');
        await checks.database(url, schemas, owner);
      },
    }),
    /foreign metadata marker/u,
  );
  assert(!calls.some((call) => call[0] === 'storage'));
});
