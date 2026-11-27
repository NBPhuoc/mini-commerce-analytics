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
  const dockerTimeouts = [];
  const container = 'a'.repeat(64);
  const foreign = 'b'.repeat(64);
  const ok = (stdout = '') => ({ status: 0, stdout });
  const failed = () => ({ status: 1, stdout: '' });
  const spawnSync = (executable, args, options) => {
    assert.equal(resolve(options.cwd), root);
    if (executable === 'docker' && stopped) {
      dockerTimeouts.push(options.timeout);
      assert(options.timeout > 0 && options.timeout <= 30_000);
      if (
        (scenario === 'docker-ps-timeout' && args[0] === 'ps') ||
        (scenario === 'docker-ls-timeout' && args[1] === 'ls') ||
        (scenario === 'docker-rm-timeout' && args[1] === 'rm')
      ) {
        return { error: { code: 'ETIMEDOUT' }, status: null };
      }
    }
    calls.push([executable, ...args]);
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
      return ok(JSON.stringify(owned));
    }
    if (executable === 'aspire' && args[0] === 'describe') {
      const services = ['storefront', 'admin', 'merchant-api', 'mailpit'];
      return ok(
        JSON.stringify({
          resources: [
            ...services.map((displayName) => ({
              displayName,
              state: 'Running',
              healthStatus: 'Healthy',
              urls: [{ url: 'http://127.0.0.1:1234' }],
            })),
            { displayName: 'demo-admin-init', state: 'Finished' },
          ],
        }),
      );
    }
    if (executable === 'aspire' && args[0] === 'stop') {
      if (scenario === 'both-fail') return failed();
      if (scenario === 'lock-replaced') {
        renameSync(lock, lock + '.original');
        writeFileSync(lock, 'foreign lock');
      }
      stopped = true;
      return ok();
    }
    if (executable === 'docker' && args[0] === 'volume' && args[1] === 'ls') {
      return ok(stopped ? options.env.MEC_S3_VOLUME : '');
    }
    if (executable === 'docker' && args[0] === 'ps') {
      if (!stopped) return ok(scenario === 'unproven-graph' ? '' : container);
      if (scenario === 'orphan' && args.includes('-q')) return ok(container);
      if (
        scenario === 'foreign-running' &&
        args.includes('-q') &&
        !args.includes('--filter')
      )
        return ok(foreign);
      return ok();
    }
    if (executable === 'docker' && args[0] === 'volume' && args[1] === 'rm') {
      assert.equal(args[2], options.env.MEC_S3_VOLUME);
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
  const originalArgv = process.argv;
  process.argv = [process.execPath, 'fixture', 'm4-provider'];
  let error;
  try {
    await import(pathToFileURL(join(root, 'tests/e2e/aspire-core.mjs')).href);
  } catch (caught) {
    error = caught;
  } finally {
    process.argv = originalArgv;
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
    'docker-ls-timeout',
    'docker-rm-timeout',
  ]) {
    await t.test(`${scenario} retains the lock`, async (t) => {
      const result = await fixture(t, scenario);
      assert(result.error);
      assert.equal(result.lockPresent, true);
      assert(result.dockerTimeouts.length > 0);
      if (scenario !== 'docker-rm-timeout') {
        assert.equal(commands(result, 'docker', 'volume', 'rm').length, 0);
      }
    });
  }
  await t.test(
    'orphaned graph container retains the lock and volume',
    async (t) => {
      const result = await fixture(t, 'orphan');
      assert(result.error);
      assert.equal(result.lockPresent, true);
      assert.equal(commands(result, 'docker', 'volume', 'rm').length, 0);
    },
  );
  await t.test('foreign running containers are left alone', async (t) => {
    const result = await fixture(t, 'foreign-running');
    assert.equal(result.error, undefined);
    assert.equal(result.lockPresent, false);
    assert.equal(commands(result, 'docker', 'stop').length, 0);
  });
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
    'a replacement lock is not removed after a clean stop',
    async (t) => {
      const result = await fixture(t, 'lock-replaced');
      assert(result.error);
      assert.equal(result.lockContents, 'foreign lock');
      assert.equal(commands(result, 'aspire', 'stop').length, 1);
    },
  );
  await t.test(
    'clean owned stop removes its lock and only its volume',
    async (t) => {
      const result = await fixture(t, 'clean');
      assert.equal(result.error, undefined);
      assert.equal(result.lockPresent, false);
      assert.equal(commands(result, 'aspire', 'stop').length, 1);
      assert.equal(commands(result, 'docker', 'volume', 'rm').length, 1);
    },
  );
});
