import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { releasePilotLock } from '../../../scripts/pilot/lifecycle.mjs';
import { acquireRecoveryLock, releaseRecoveryLock } from './recovery-lock.mjs';
import { createRun } from './runtime.mjs';

const graphNames = [
  'oltp-postgres',
  'analytics-postgres',
  'object-storage',
  'dagster-code',
  'dagster-daemon',
  'dagster-web',
  'metabase',
  'redis',
  'mailpit',
];
const healthNames = [
  ...graphNames,
  'merchant-api',
  'merchant-worker',
  'storefront',
  'admin',
];
const jobNames = [
  'oltp-init',
  'merchant-migrate',
  'object-storage-init',
  'analytics-init',
  'demo-admin-init',
];

function syntheticDocker({ loseCreateResponse = false, loseMarker } = {}) {
  const owner = randomBytes(16).toString('hex');
  const secret = randomBytes(32).toString('hex');
  const pilot = {
    owner,
    fresh: true,
    adminPassword: secret,
    customerHmacKey: secret,
    appSecret: secret,
    mockWriter: secret,
    mockReader: secret,
  };
  const names = {
    storage: 'mec-rustfs-pilot-' + owner,
    oltp: 'mec-postgres-pilot-' + owner,
    analytics: 'mec-analytics-pilot-' + owner,
  };
  const guardId = 'a'.repeat(64);
  const volumes = new Map();
  const containers = new Map();
  const removals = [];
  let pendingGuard;
  let pendingMarker;
  let running = false;
  const session = {
    appHostPath: fileURLToPath(
      new URL('../../../infra/apphost/apphost.mts', import.meta.url),
    ),
    appHostPid: 101,
    cliPid: 102,
  };
  const graphIds = new Map(
    graphNames.map((name, index) => [
      name,
      (index + 1).toString(16).padStart(64, '0'),
    ]),
  );
  const graphVolumes = {
    'oltp-postgres': [names.oltp, '/var/lib/postgresql/data'],
    'analytics-postgres': [names.analytics, '/var/lib/postgresql/data'],
    'object-storage': [names.storage, '/data'],
  };
  const resources = [
    ...healthNames.map((name) => ({
      displayName: name,
      name,
      state: 'Running',
      healthStatus: 'Healthy',
      urls: [{ url: 'http://127.0.0.1:12345/' }],
    })),
    ...jobNames.map((name) => ({ displayName: name, name, state: 'Finished' })),
  ];
  function docker(args) {
    if (args[0] === 'volume' && args[1] === 'ls')
      return [...volumes.keys()].join('\n');
    if (args[0] === 'volume' && args[1] === 'create') {
      const name = args.at(-1);
      const labels = args.filter((arg) => arg.startsWith('com.mec.'));
      volumes.set(name, {
        Name: name,
        Driver: 'local',
        Options: {},
        Labels: Object.fromEntries(labels.map((label) => label.split('='))),
      });
      return name;
    }
    if (args[0] === 'volume' && args[1] === 'inspect')
      return JSON.stringify([volumes.get(args[2])]);
    if (args[0] === 'run') {
      const markerName = args[args.indexOf('--name') + 1];
      const markerLabel = args.find((arg) =>
        arg.startsWith('com.mec.pilot-marker='),
      );
      if (!markerLabel) return '';
      assert.match(markerName, /^mec-pilot-marker-[a-f0-9]{32}$/u);
      assert(args.includes('com.mec.pilot-owner=' + owner));
      const mounts = args.filter((arg) => arg.startsWith('type=volume,'));
      const marker = {
        Id: 'b'.repeat(64),
        Name: '/' + markerName,
        Config: {
          Labels: {
            'com.mec.pilot-owner': owner,
            'com.mec.pilot-marker': markerLabel.split('=')[1],
          },
        },
        State: { Running: true },
        Mounts: mounts.map((mount) => ({
          Name: mount
            .split(',')
            .find((part) => part.startsWith('src='))
            .slice(4),
        })),
      };
      const readiness =
        args[args.indexOf('-c') + 1].includes('.mec-pilot-ready');
      if (loseMarker === (readiness ? 'readiness' : 'ownership')) {
        pendingMarker = marker;
        throw new Error('docker run timed out', {
          cause: { code: 'ETIMEDOUT' },
        });
      }
      return '';
    }
    if (args[0] === 'container' && args[1] === 'create') {
      const label = args.find((arg) => arg.startsWith('com.mec.pilot-guard='));
      assert(label, 'guard creation must carry its ownership token');
      const mounts = args.filter((arg) => arg.startsWith('type=volume,'));
      pendingGuard = {
        Id: guardId,
        Config: { Labels: { 'com.mec.pilot-guard': label.split('=')[1] } },
        State: { Running: false },
        Mounts: mounts.map((mount) => {
          const parts = mount.split(',');
          return {
            Type: 'volume',
            Name: parts.find((part) => part.startsWith('src=')).slice(4),
            Destination: parts.find((part) => part.startsWith('dst=')).slice(4),
            RW: !parts.includes('readonly'),
          };
        }),
      };
      if (loseCreateResponse)
        throw new Error('docker container create timed out', {
          cause: { code: 'ETIMEDOUT' },
        });
      containers.set(guardId, pendingGuard);
      return guardId;
    }
    if (args[0] === 'container' && args[1] === 'inspect') {
      const target = args[2];
      const container =
        containers.get(target) ?? containers.get(graphIds.get(target));
      assert(container, 'unknown synthetic container: ' + target);
      return JSON.stringify([container]);
    }
    if (args[0] === 'container' && args[1] === 'ls') {
      const filter = args.find(
        (arg) =>
          arg.startsWith('volume=') ||
          arg.startsWith('label=') ||
          arg.startsWith('name='),
      );
      assert(filter, 'unexpected container list');
      return [...containers.values()]
        .filter((container) =>
          filter.startsWith('volume=')
            ? container.Mounts.some((mount) => mount.Name === filter.slice(7))
            : filter.startsWith('name=')
              ? container.Name === filter.slice(7, -1)
              : container.Config.Labels?.['com.mec.recovery-run'] === owner,
        )
        .map((container) => container.Id)
        .join('\n');
    }
    if (args[0] === 'container' && args[1] === 'rm') {
      const id = args.at(-1);
      removals.push(id);
      containers.delete(id);
      return id;
    }
    throw new Error('unexpected synthetic Docker command: ' + args.join(' '));
  }
  function aspire(args) {
    if (args[0] === 'run') {
      running = true;
      for (const [name, id] of graphIds) {
        const mount = graphVolumes[name];
        containers.set(id, {
          Id: id,
          Config: { Labels: { 'com.mec.recovery-run': owner } },
          State: { Running: true },
          Mounts: mount
            ? [
                {
                  Type: 'volume',
                  Name: mount[0],
                  Destination: mount[1],
                  RW: true,
                },
              ]
            : [],
          NetworkSettings: { Ports: {} },
        });
      }
      return JSON.stringify(session);
    }
    if (args[0] === 'describe') return JSON.stringify({ resources });
    if (args[0] === 'stop') throw new Error('synthetic Aspire stop failure');
    throw new Error('unexpected synthetic Aspire command: ' + args.join(' '));
  }
  const run = createRun({
    pilot,
    commandDocker: docker,
    commandAspire: aspire,
    commandResult: (bin, args) => {
      assert.equal(bin, 'aspire');
      assert.equal(args[0], 'ps');
      return JSON.stringify(running ? [session] : []);
    },
    commandExecute: (bin, args) => {
      if (bin === 'aspire' && args[0] === 'describe')
        return {
          status: 1,
          stdout: '',
          stderr: 'No AppHost is currently running',
        };
      if (bin === 'docker' && args[0] === 'image' && args[1] === 'inspect')
        return { status: 0, stdout: '', stderr: '' };
      throw new Error(
        'unexpected synthetic execute command: ' + bin + ' ' + args.join(' '),
      );
    },
  });
  return {
    run,
    guardId,
    names,
    containers,
    removals,
    completeDelayedCreate() {
      assert(pendingGuard, 'no guard creation was requested');
      containers.set(guardId, pendingGuard);
    },
    completeDelayedMarker() {
      assert(pendingMarker, 'no marker creation was requested');
      containers.set(pendingMarker.Id, pendingMarker);
      return pendingMarker;
    },
  };
}

async function locks(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mec-guard-lifecycle-'));
  const worktree = await acquireRecoveryLock(join(directory, 'worktree.lock'));
  const pilot = await acquireRecoveryLock(join(directory, 'pilot.lock'));
  t.after(async () => {
    await worktree.handle.close().catch(() => {});
    await pilot.handle.close().catch(() => {});
    await rm(directory, { recursive: true, force: true });
  });
  return { worktree, pilot };
}

async function assertLocksRetained(run, { worktree, pilot }) {
  await assert.rejects(
    releasePilotLock(worktree, {
      run,
      pilot: { release: () => releaseRecoveryLock(pilot) },
      completedNormally: false,
    }),
    /worktree lock retained/u,
  );
  assert((await lstat(worktree.path)).isFile());
  assert((await lstat(pilot.path)).isFile());
}

test('guard remains attached throughout graph startup and a failed stop retains guard and locks', async (t) => {
  const fixture = syntheticDocker();
  const held = await locks(t);
  await fixture.run.start();
  const guard = fixture.containers.get(fixture.guardId);
  assert(guard, 'guard must still exist after graph is ready');
  for (const name of Object.values(fixture.names)) {
    assert(guard.Mounts.some((mount) => mount.Name === name));
    assert(
      [...fixture.containers.values()].some(
        (container) =>
          container.Id !== fixture.guardId &&
          container.Mounts.some((mount) => mount.Name === name),
      ),
      'graph must actually be attached to ' + name,
    );
  }
  await assertLocksRetained(fixture.run, held);
  assert.equal(fixture.containers.get(fixture.guardId), guard);
  assert(!fixture.removals.includes(fixture.guardId));
});

test('lost guard create response retains locks before and after late daemon creation', async (t) => {
  const fixture = syntheticDocker({ loseCreateResponse: true });
  const held = await locks(t);
  await assert.rejects(fixture.run.start(), /guard creation uncertain/u);
  assert.equal(fixture.containers.has(fixture.guardId), false);
  await assertLocksRetained(fixture.run, held);
  fixture.completeDelayedCreate();
  await assert.rejects(fixture.run.cleanup());
  assert(fixture.containers.has(fixture.guardId));
  for (const name of Object.values(fixture.names))
    assert(
      fixture.containers
        .get(fixture.guardId)
        .Mounts.some((mount) => mount.Name === name),
    );
  assert(!fixture.removals.includes(fixture.guardId));
  assert((await lstat(held.worktree.path)).isFile());
  assert((await lstat(held.pilot.path)).isFile());
});

for (const kind of ['ownership', 'readiness']) {
  test(`lost ${kind} marker response retains both locks and any guard after late daemon creation`, async (t) => {
    const fixture = syntheticDocker({ loseMarker: kind });
    const held = await locks(t);
    await assert.rejects(fixture.run.start(), /marker write uncertain/u);
    const guard = fixture.containers.get(fixture.guardId);
    if (kind === 'readiness')
      assert(guard, 'started graph must retain its guard');
    await assertLocksRetained(fixture.run, held);
    const marker = fixture.completeDelayedMarker();
    assert.match(
      marker.Config.Labels['com.mec.pilot-marker'],
      /^[a-f0-9]{32}$/u,
    );
    assert(marker.Mounts.length > 0);
    await assert.rejects(fixture.run.cleanup(), /marker.*uncertain/u);
    assert.equal(fixture.containers.get(marker.Id), marker);
    if (guard) assert.equal(fixture.containers.get(fixture.guardId), guard);
    assert(!fixture.removals.includes(marker.Id));
    assert(!fixture.removals.includes(fixture.guardId));
    assert((await lstat(held.worktree.path)).isFile());
    assert((await lstat(held.pilot.path)).isFile());
  });
}
