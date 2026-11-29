import assert from 'node:assert/strict';
import { renameSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const files = [
  'tests/e2e/aspire-core.mjs',
  'tests/e2e/m1/startup-diagnostics.mjs',
  'tests/e2e/m1-owner.mjs',
  'tests/e2e/owned-graph.mjs',
  'tests/e2e/owned-aspire.mjs',
  'tests/e2e/owned-aspire-cleanup.mjs',
  'tests/integration/aspire-recovery/recovery-lock.mjs',
];

async function fixture(t, scenario) {
  const root = await mkdtemp(join(tmpdir(), 'mec-runner-safety-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const file of files) {
    const target = join(root, file);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(new URL('../../' + file, import.meta.url), target);
  }
  const appHost = join(root, 'infra/apphost/apphost.mts');
  const lock = join(root, 'infra/apphost/.aspire/mec-recovery.lock');
  const owned = { appHostPath: appHost, appHostPid: 123, cliPid: 456 };
  const calls = [];
  let sessionReads = 0;
  let stopped = false;
  let started = false;
  const dockerTimeouts = [];
  let elapsed = 0;
  let testVolume;
  let volumeRemoved = false;
  t.mock.method(Date, 'now', () => 100_000 + elapsed);
  t.mock.module('node:timers/promises', {
    exports: {
      setTimeout: async () => {
        elapsed += 10_000;
      },
    },
  });
  if (scenario.startsWith('full-fixture-')) {
    const ownershipUrl = pathToFileURL(
      join(root, 'tests/e2e/owned-aspire.mjs'),
    ).href;
    const ownership = await import(ownershipUrl);
    t.mock.module(ownershipUrl, {
      exports: {
        ...ownership,
        refuseUnsafeSessionInventory: () => {
          sessionReads += 1;
          return sessionReads === 1 ? [] : stopped ? [] : [owned];
        },
      },
    });
  }
  const full = scenario.startsWith('full-');
  const names = ['oltp-postgres', 'redis', 'mailpit', 'object-storage'];
  if (full)
    names.push(
      'analytics-postgres',
      'metabase',
      'dagster-code',
      'dagster-daemon',
      'dagster-web',
    );
  const ids = names.map((_, index) => (index + 1).toString(16).repeat(64));
  const container = ids[0];
  const foreign = 'b'.repeat(64);
  const ok = (stdout = '') => ({ status: 0, stdout });
  const failed = () => ({ status: 1, stdout: '' });
  const spawnSync = (executable, args, options) => {
    assert.equal(resolve(options.cwd), root);
    if (
      (executable === 'docker' && stopped) ||
      (executable === 'aspire' &&
        (args[0] === 'stop' || (args[0] === 'ps' && sessionReads >= 2)))
    ) {
      dockerTimeouts.push(options.timeout);
      assert(options.timeout > 0 && options.timeout <= 30_000);
    }
    if (executable === 'aspire' && args[0] === 'run')
      assert.equal(
        options.env.ASPIRE_ENABLE_CONTAINER_TUNNEL,
        full && process.env.MEC_TEST_NO_TUNNEL === '1' ? 'false' : 'true',
      );
    calls.push([executable, ...args]);
    if (
      (scenario === 'stop-timeout' &&
        executable === 'aspire' &&
        args[0] === 'stop') ||
      (scenario === 'sessions-timeout' &&
        executable === 'aspire' &&
        args[0] === 'ps' &&
        stopped) ||
      (scenario === 'docker-ps-timeout' &&
        executable === 'docker' &&
        args[0] === 'ps' &&
        stopped)
    ) {
      return { error: { code: 'ETIMEDOUT' }, status: null };
    }
    if (executable === 'aspire' && args[0] === 'ps') {
      sessionReads += 1;
      if (sessionReads === 1 && scenario === 'malformed-preflight')
        return ok(JSON.stringify([{}]));
      if (sessionReads >= 3 && !stopped && scenario === 'malformed-ownership')
        return ok(JSON.stringify([owned, { appHostPath: null }]));
      if (sessionReads === 1 || stopped) return ok('[]');
      if (sessionReads >= 3 && scenario === 'replaced') {
        return ok(JSON.stringify([{ ...owned, cliPid: 789 }]));
      }
      if (sessionReads >= 3 && scenario === 'absent') return ok('[]');
      return ok(JSON.stringify([owned]));
    }
    if (executable === 'aspire' && args[0] === 'run') {
      if (scenario === 'enoent') return { error: { code: 'ENOENT' } };
      if (scenario === 'launch-failed') return failed();
      if (scenario === 'malformed') return ok('{');
      started = true;
      return ok(JSON.stringify(owned));
    }
    if (executable === 'aspire' && args[0] === 'describe') {
      const services = ['storefront', 'admin', 'merchant-api', 'mailpit'];
      if (full) services.push('object-storage', 'metabase', 'dagster-web');
      return ok(
        JSON.stringify({
          resources: [
            ...services.map((displayName) => ({
              displayName,
              name: displayName,
              resourceType: names.includes(displayName)
                ? 'Container'
                : 'Executable',
              state:
                scenario === 'startup-failed' && displayName === 'mailpit'
                  ? 'FailedToStart'
                  : 'Running',
              healthStatus: 'Healthy',
              urls: [{ url: 'http://127.0.0.1:1234' }],
            })),
            ...names
              .filter((name) => !services.includes(name))
              .map((name) => ({
                displayName: name,
                name,
                resourceType: 'Container',
                state: 'Running',
              })),
            ...[
              'demo-admin-init',
              ...(full ? ['object-storage-init', 'analytics-init'] : []),
            ].map((displayName) => ({ displayName, state: 'Finished' })),
          ],
        }),
      );
    }
    if (executable === 'aspire' && args[0] === 'stop') {
      if (scenario === 'elapsed-stop') elapsed += 12_000;
      if (scenario === 'both-fail') return failed();
      if (scenario === 'lock-replaced') {
        renameSync(lock, lock + '.original');
        writeFileSync(lock, 'foreign lock');
      }
      stopped = true;
      return ok();
    }
    if (executable === 'docker' && args[0] === 'volume' && args[1] === 'ls') {
      const volumes =
        stopped && scenario === 'persistent-baseline-missing'
          ? []
          : ['existing-pilot-volume'];
      if (
        (stopped && scenario === 'volume-present') ||
        (testVolume && !volumeRemoved)
      )
        volumes.push(options.env.MEC_S3_VOLUME);
      if (stopped && scenario.includes('residual-anonymous'))
        volumes.push('a'.repeat(64));
      if (stopped && scenario.includes('residual-named'))
        volumes.push('foreign-new-volume');
      return ok(volumes.join('\n'));
    }
    if (
      executable === 'docker' &&
      args[0] === 'volume' &&
      args[1] === 'create'
    ) {
      if (scenario === 'persistent-create-timeout')
        return { error: { code: 'ETIMEDOUT' }, status: null };
      testVolume = {
        Name: options.env.MEC_S3_VOLUME,
        Driver: 'local',
        Scope: 'local',
        CreatedAt: 'synthetic',
        Mountpoint: '/synthetic',
        Labels: { 'com.mec.e2e-volume': args[3].split('=')[1] },
      };
      return ok(testVolume.Name);
    }
    if (
      executable === 'docker' &&
      args[0] === 'volume' &&
      args[1] === 'inspect'
    ) {
      return ok(
        JSON.stringify([
          scenario === 'persistent-replaced' && stopped
            ? { ...testVolume, CreatedAt: 'changed' }
            : testVolume,
        ]),
      );
    }
    if (executable === 'docker' && args[0] === 'inspect') {
      const index = names.indexOf(args[1]);
      assert(index >= 0);
      return ok(
        JSON.stringify([
          {
            Id: ids[index],
            State: { Running: true },
            Config: {
              Labels: {
                'com.mec.e2e-run':
                  scenario === 'wrong-label'
                    ? 'other'
                    : options.env.MEC_S3_VOLUME.slice(-24),
              },
            },
          },
        ]),
      );
    }
    if (executable === 'docker' && args[0] === 'ps') {
      if (args.some((arg) => arg.startsWith('volume=')))
        return ok(scenario === 'persistent-attached' ? foreign : '');
      if (!started) return ok();
      if (!stopped)
        return ok(scenario === 'unproven-graph' ? '' : ids.join('\n'));
      if (scenario === 'orphan') return ok(container);
      if (scenario === 'foreign-running' && !args.includes('--filter'))
        return ok(foreign);
      if (scenario === 'delayed-stop' && elapsed < 10_000) return ok(container);
      return ok();
    }
    if (executable === 'docker' && args[0] === 'volume' && args[1] === 'rm') {
      assert.equal(args[2], options.env.MEC_S3_VOLUME);
      volumeRemoved = true;
      return ok();
    }
    if (executable === process.execPath)
      return scenario === 'both-fail' ? failed() : ok();
    throw new Error('Unexpected child process request');
  };
  t.mock.module('node:child_process', {
    exports: {
      spawnSync,
      fork: () => {
        throw new Error('Unexpected fork');
      },
    },
  });
  const originalStorage = process.env.MEC_TEST_MEMORY_STORAGE;
  const originalTunnel = process.env.ASPIRE_ENABLE_CONTAINER_TUNNEL;
  const originalNoTunnel = process.env.MEC_TEST_NO_TUNNEL;
  process.env.ASPIRE_ENABLE_CONTAINER_TUNNEL = 'true';
  if (scenario.endsWith('-no-tunnel')) process.env.MEC_TEST_NO_TUNNEL = '1';
  else delete process.env.MEC_TEST_NO_TUNNEL;
  if (scenario.startsWith('persistent-') || scenario.startsWith('full-'))
    process.env.MEC_TEST_MEMORY_STORAGE = '0';
  const originalArgv = process.argv;
  process.argv = [
    process.execPath,
    'fixture',
    full ? 'm5-full' : 'm4-provider',
  ];
  let error;
  try {
    await import(pathToFileURL(join(root, 'tests/e2e/aspire-core.mjs')).href);
  } catch (caught) {
    error = caught;
  } finally {
    process.argv = originalArgv;
    if (originalStorage === undefined)
      delete process.env.MEC_TEST_MEMORY_STORAGE;
    else process.env.MEC_TEST_MEMORY_STORAGE = originalStorage;
    if (originalTunnel === undefined)
      delete process.env.ASPIRE_ENABLE_CONTAINER_TUNNEL;
    else process.env.ASPIRE_ENABLE_CONTAINER_TUNNEL = originalTunnel;
    if (originalNoTunnel === undefined) delete process.env.MEC_TEST_NO_TUNNEL;
    else process.env.MEC_TEST_NO_TUNNEL = originalNoTunnel;
  }
  let lockContents;
  try {
    lockContents = await readFile(lock, 'utf8');
  } catch (caught) {
    if (caught.code !== 'ENOENT') throw caught;
  }
  return {
    error,
    lockPresent: lockContents !== undefined,
    dockerTimeouts,
    lockContents,
    calls,
  };
}

function commands(result, executable, ...prefix) {
  return result.calls.filter(
    (call) =>
      call[0] === executable &&
      prefix.every((value, index) => call[index + 1] === value),
  );
}

test('Aspire runner retains exclusive ownership through failure and cleanup', async (t) => {
  await t.test('definite Aspire ENOENT releases its lock', async (t) => {
    const result = await fixture(t, 'enoent');
    assert.equal(result.error?.code, 'ENOENT');
    assert.equal(result.lockPresent, false);
    assert.equal(commands(result, 'aspire', 'stop').length, 0);
  });
  await t.test('malformed preflight never launches', async (t) => {
    const result = await fixture(t, 'malformed-preflight');
    assert(result.error);
    assert.equal(result.lockPresent, false);
    assert.equal(commands(result, 'aspire', 'run').length, 0);
  });
  for (const scenario of [
    'malformed',
    'launch-failed',
    'replaced',
    'absent',
    'malformed-ownership',
    'unproven-graph',
    'startup-failed',
    'wrong-label',
  ]) {
    await t.test(
      `${scenario} retains the lock without stopping or deleting volumes`,
      async (t) => {
        const result = await fixture(t, scenario);
        assert(result.error);
        assert.equal(result.lockPresent, true);
        assert.equal(commands(result, 'aspire', 'stop').length, 0);
        assert.equal(commands(result, 'docker', 'volume', 'rm').length, 0);
      },
    );
  }
  for (const scenario of [
    'docker-ps-timeout',
    'stop-timeout',
    'sessions-timeout',
  ]) {
    await t.test(`${scenario} retains the lock`, async (t) => {
      const result = await fixture(t, scenario);
      assert(result.error);
      assert.equal(result.lockPresent, true);
      assert(result.dockerTimeouts.length > 0);
      assert.equal(commands(result, 'docker', 'volume', 'rm').length, 0);
    });
  }
  await t.test(
    'stop and subsequent inspection share one deadline',
    async (t) => {
      const result = await fixture(t, 'elapsed-stop');
      assert.equal(result.error, undefined);
      assert.equal(result.lockPresent, false);
      assert.equal(result.dockerTimeouts[1], 30_000);
      assert(
        result.dockerTimeouts.slice(-4).every((timeout) => timeout === 18_000),
      );
    },
  );
  await t.test(
    'orphaned graph container retains the lock and volume',
    async (t) => {
      const result = await fixture(t, 'orphan');
      assert(result.error);
      assert.equal(result.lockPresent, true);
      assert.equal(commands(result, 'docker', 'volume', 'rm').length, 0);
    },
  );
  await t.test(
    'foreign running containers are left alone and proof fails closed',
    async (t) => {
      const result = await fixture(t, 'foreign-running');
      assert(result.error);
      assert.equal(result.lockPresent, true);
      assert.equal(commands(result, 'docker', 'stop').length, 0);
    },
  );
  await t.test('delayed stop is polled', async (t) => {
    const result = await fixture(t, 'delayed-stop');
    assert.equal(result.error, undefined);
    assert.equal(result.lockPresent, false);
  });
  await t.test('persistent volume is preserved', async (t) => {
    const result = await fixture(t, 'volume-present');
    assert(result.error);
    assert.equal(result.lockPresent, true);
    assert.equal(commands(result, 'docker', 'volume', 'rm').length, 0);
  });
  for (const scenario of [
    'residual-named',
    'persistent-residual-anonymous',
    'full-fixture-residual-anonymous',
    'full-fixture-residual-named',
  ]) {
    await t.test(
      `${scenario} preserves all residual volumes and lock`,
      async (t) => {
        const result = await fixture(t, scenario);
        assert(result.error);
        assert.equal(commands(result, 'aspire', 'stop').length, 1);
        assert.equal(result.lockPresent, true);
        assert.equal(commands(result, 'docker', 'volume', 'rm').length, 0);
      },
    );
  }
  await t.test(
    'owned persistent volume is removed after graph stops',
    async (t) => {
      const result = await fixture(t, 'persistent-clean');
      assert.equal(result.error, undefined);
      assert.equal(result.lockPresent, false);
      assert.equal(commands(result, 'docker', 'volume', 'rm').length, 1);
    },
  );
  await t.test(
    'Full runner refuses unsafe session inventory before side effects',
    async (t) => {
      const result = await fixture(t, 'full-refuse-inventory');
      assert.match(
        result.error?.message ?? '',
        /session inventory is not read-only/u,
      );
      assert.equal(result.lockPresent, false);
      assert.equal(result.calls.length, 0);
    },
  );
  await t.test(
    'Full-only no-tunnel opt-in overrides the child env',
    async (t) => {
      const result = await fixture(t, 'full-fixture-no-tunnel');
      assert.equal(result.error, undefined);
      assert.equal(commands(result, 'aspire', 'run').length, 1);
    },
  );
  await t.test('Core ignores the no-tunnel opt-in', async (t) => {
    const result = await fixture(t, 'core-no-tunnel');
    assert.equal(result.error, undefined);
    assert.equal(commands(result, 'aspire', 'run').length, 1);
  });
  await t.test(
    'Full uses inherited tunnel setting by default and cleans only its volume',
    async (t) => {
      const result = await fixture(t, 'full-fixture-clean');
      assert.equal(result.error, undefined);
      assert.equal(result.lockPresent, false);
      assert.equal(commands(result, 'aspire', 'run').length, 1);
      assert.equal(commands(result, 'docker', 'volume', 'rm').length, 1);
    },
  );
  for (const scenario of [
    'persistent-create-timeout',
    'persistent-replaced',
    'persistent-attached',
    'persistent-baseline-missing',
  ]) {
    await t.test(`${scenario} retains lock and volume`, async (t) => {
      const result = await fixture(t, scenario);
      assert(result.error);
      assert.equal(result.lockPresent, true);
      assert.equal(commands(result, 'docker', 'volume', 'rm').length, 0);
    });
  }
  await t.test('primary and cleanup failures are both reported', async (t) => {
    const result = await fixture(t, 'both-fail');
    assert(result.error instanceof AggregateError);
    assert.match(result.error.errors[0].message, /failed/u);
    assert(result.error.errors[1] instanceof AggregateError);
    assert.match(
      result.error.errors[1].errors[0].message,
      /aspire stop failed/u,
    );
    assert.equal(result.lockPresent, true);
  });
  await t.test(
    'verified complete graph cleans up and releases the lock',
    async (t) => {
      const result = await fixture(t, 'clean');
      assert.equal(result.error, undefined);
      assert.equal(result.lockPresent, false);
      assert.equal(commands(result, 'aspire', 'stop').length, 1);
      assert.equal(commands(result, 'docker', 'volume', 'rm').length, 0);
    },
  );
});
