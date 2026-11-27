import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  lstat,
  readFile,
  realpath,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  acquireRecoveryLock,
  releaseRecoveryLock,
} from '../../tests/integration/aspire-recovery/recovery-lock.mjs';
import {
  releasePilotLock,
  restoreUnstartedPilot,
  runPilotStartup,
  supervisePilotForLauncher,
} from './lifecycle.mjs';
import { openPilot } from './ownership.mjs';
import { withQuiescedSource } from '../../tests/integration/aspire-recovery/quiescence.mjs';

function gate() {
  let release;
  const waiting = new Promise((resolve) => {
    release = resolve;
  });
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  return {
    started,
    release: () => release(),
    wait: () => {
      entered();
      return waiting;
    },
  };
}

async function fixture(t, cleanupFails = false) {
  const directory = await mkdtemp(join(tmpdir(), 'mec-pilot-lifecycle-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'recovery.lock');
  const lock = await acquireRecoveryLock(path);
  const events = [];
  const pilotPath = join(directory, 'pilot.lock');
  const pilotLock = await acquireRecoveryLock(pilotPath);
  return {
    path,
    events,
    pilotPath,
    async release() {
      await releasePilotLock(lock, {
        completedNormally: false,
        run: {
          async cleanup() {
            events.push('cleanup');
            if (cleanupFails) throw new Error('shutdown uncertain');
          },
        },
        pilot: {
          async release() {
            await releaseRecoveryLock(pilotLock);
            events.push('pilot released');
          },
        },
      });
    },
  };
}

test('stop before graph creation skips startup and releases the lock', async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  const beforeGraph = gate();
  const work = (async () => {
    try {
      await runPilotStartup(controller.signal, [
        () => beforeGraph.wait(),
        () => f.events.push('graph'),
        () => f.events.push('seed'),
      ]);
      f.events.push('backup');
    } finally {
      await f.release();
    }
  })();
  await beforeGraph.started;
  controller.abort();
  beforeGraph.release();
  await assert.rejects(work, { name: 'AbortError' });
  assert.deepEqual(f.events, ['cleanup', 'pilot released']);
  await assert.rejects(lstat(f.path), { code: 'ENOENT' });
});

test('stop during startup or seeding skips remaining seed and backup', async (t) => {
  for (const interrupted of ['start', 'seed']) {
    await t.test(interrupted, async (t) => {
      const f = await fixture(t);
      const controller = new AbortController();
      const paused = gate();
      const work = (async () => {
        try {
          await runPilotStartup(controller.signal, [
            () => f.events.push('graph'),
            async () => {
              f.events.push('start');
              if (interrupted === 'start') await paused.wait();
            },
            async () => {
              f.events.push('seed');
              if (interrupted === 'seed') await paused.wait();
            },
            () => f.events.push('further seed'),
          ]);
          f.events.push('backup');
        } finally {
          await f.release();
        }
      })();
      await paused.started;
      controller.abort();
      paused.release();
      await assert.rejects(work, { name: 'AbortError' });
      assert.deepEqual(
        f.events,
        interrupted === 'start'
          ? ['graph', 'start', 'cleanup', 'pilot released']
          : ['graph', 'start', 'seed', 'cleanup', 'pilot released'],
      );
      await assert.rejects(lstat(f.path), { code: 'ENOENT' });
    });
  }
});

test('uncertain partial graph cleanup retains recovery and pilot locks', async (t) => {
  const f = await fixture(t, true);
  const controller = new AbortController();
  const paused = gate();
  const work = (async () => {
    try {
      await runPilotStartup(controller.signal, [
        () => f.events.push('graph'),
        () => paused.wait(),
        () => f.events.push('seed'),
      ]);
      f.events.push('backup');
    } finally {
      await f.release();
    }
  })();
  await paused.started;
  controller.abort();
  paused.release();
  await assert.rejects(work, /worktree lock retained/u);
  assert.deepEqual(f.events, ['graph', 'cleanup']);
  assert.equal((await lstat(f.path)).isFile(), true);
  assert.equal((await lstat(f.pilotPath)).isFile(), true);
});

test('unstarted seal restoration releases locks only after restoration succeeds', async (t) => {
  for (const fails of [false, true]) {
    await t.test(
      fails ? 'restoration fails' : 'restoration succeeds',
      async (t) => {
        const directory = await mkdtemp(join(tmpdir(), 'mec-pilot-restore-'));
        t.after(() => rm(directory, { recursive: true, force: true }));
        const path = join(directory, 'recovery.lock');
        const pilotPath = join(directory, 'pilot.lock');
        const lock = await acquireRecoveryLock(path);
        const pilotLock = await acquireRecoveryLock(pilotPath);
        const events = [];
        const work = releasePilotLock(lock, {
          pilot: {
            async release() {
              events.push('pilot released');
              await releaseRecoveryLock(pilotLock);
            },
          },
          restoreUnstarted: async () => {
            events.push('restore');
            if (fails) throw new Error('seal restoration failed');
          },
        });
        if (fails) {
          await assert.rejects(work, /worktree lock retained/u);
          assert.equal((await lstat(path)).isFile(), true);
          assert.equal((await lstat(pilotPath)).isFile(), true);
          assert.deepEqual(events, ['restore']);
        } else {
          await work;
          await assert.rejects(lstat(path), { code: 'ENOENT' });
          await assert.rejects(lstat(pilotPath), { code: 'ENOENT' });
          assert.deepEqual(events, ['restore', 'pilot released']);
        }
      },
    );
  }
});

test(
  'prelaunch cancellation restores real clean evidence only after safe verification and cleanup',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    for (const phase of [
      'before verification',
      'after verification',
      'incomplete verification',
      'verification fails',
      'cleanup fails',
      'restore fails',
    ]) {
      await t.test(phase, async (t) => {
        const parent = await mkdtemp(
          join(await realpath(tmpdir()), 'mec-pilot-prelaunch-'),
        );
        t.after(() => rm(parent, { recursive: true, force: true }));
        const directory = join(parent, 'pilot');
        await mkdir(directory, { mode: 0o700 });
        const initial = await openPilot({ directory, mode: 'init' });
        const evidence = {
          marker: initial.config.owner,
          runId: '12345678-1234-1234-1234-123456789abc',
          metabaseId: '42',
        };
        const manifest = { version: 1, digest: 'synthetic-seal' };
        await initial.markReady(evidence);
        await initial.markClean(manifest);
        await initial.release();

        const recoveryPath = join(parent, 'recovery.lock');
        const lock = await acquireRecoveryLock(recoveryPath);
        const pilot = await openPilot({ directory, mode: 'resume' });
        assert.deepEqual(pilot.serviceEvidence, evidence);
        await assert.rejects(lstat(join(directory, '.pilot-clean.json')), {
          code: 'ENOENT',
        });
        const events = [];
        const run = {
          async verifyPilotSeal(actual, key) {
            events.push('verify');
            assert.deepEqual(actual, manifest);
            assert.equal(key, pilot.config.customerHmacKey);
            if (phase === 'verification fails')
              throw new Error('verification failed');
          },
          async cleanup() {
            events.push('cleanup');
            if (phase === 'cleanup fails') throw new Error('cleanup failed');
          },
          async restoreUnstartedPilotSeal(key) {
            events.push('restore');
            assert.equal(key, pilot.config.customerHmacKey);
            if (phase === 'restore fails') throw new Error('restore failed');
            return manifest;
          },
        };
        const verified = phase === 'after verification';
        const work = releasePilotLock(lock, {
          pilot,
          run,
          restoreUnstarted: () =>
            restoreUnstartedPilot({
              pilot,
              run,
              sealVerificationStarted:
                verified || phase === 'incomplete verification',
              sealVerified: verified,
            }),
        });
        if (phase.endsWith('fails') || phase === 'incomplete verification') {
          await assert.rejects(work, /worktree lock retained/);
          assert.equal((await lstat(recoveryPath)).isFile(), true);
          assert.equal(
            (await lstat(join(directory, '.pilot-ownership.lock'))).isFile(),
            true,
          );
          await assert.rejects(lstat(join(directory, '.pilot-clean.json')), {
            code: 'ENOENT',
          });
        } else {
          await work;
          await assert.rejects(lstat(recoveryPath), { code: 'ENOENT' });
          await assert.rejects(
            lstat(join(directory, '.pilot-ownership.lock')),
            { code: 'ENOENT' },
          );
          assert.deepEqual(
            JSON.parse(
              await readFile(join(directory, '.pilot-clean.json'), 'utf8'),
            ),
            {
              owner: pilot.config.owner,
              manifest,
            },
          );
          const next = await openPilot({ directory, mode: 'resume' });
          assert.deepEqual(next.serviceEvidence, evidence);
          assert.deepEqual(next.volumeManifest, manifest);
          await next.release();
        }
        assert.deepEqual(
          events,
          {
            'before verification': ['verify', 'cleanup', 'restore'],
            'after verification': ['cleanup', 'restore'],
            'incomplete verification': [],
            'verification fails': ['verify'],
            'cleanup fails': ['verify', 'cleanup'],
            'restore fails': ['verify', 'cleanup', 'restore'],
          }[phase],
        );
      });
    }
  },
);

test(
  'launcher preserves writer resume failure as the supervised backup cause',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const directory = await mkdtemp(
      join(await realpath(tmpdir()), 'mec-pilot-launcher-'),
    );
    t.after(() => rm(directory, { recursive: true, force: true }));
    const pilot = await openPilot({ directory, mode: 'init' });
    const controller = new AbortController();
    const resumeFailure = new Error('synthetic writer resume failure');
    const control = {
      resources: ['writer'],
      async verifyReady() {},
      async stop() {},
      async verifyStopped() {},
      async verifyNoClients() {},
      async start() {
        throw resumeFailure;
      },
      async verifyResumed() {},
    };
    let reported;
    await assert.rejects(
      supervisePilotForLauncher(
        {
          directory: pilot.archiveDirectory,
          owner: pilot.config.owner,
          signal: controller.signal,
          clock: () => Date.parse('2026-11-10T12:00:00Z'),
          capture: () =>
            withQuiescedSource(control, async () => {
              controller.abort();
              controller.signal.throwIfAborted();
            }),
        },
        (error) => {
          reported = error;
        },
      ),
      (error) => {
        assert.match(error.message, /Pilot backup failed during supervision/);
        assert.equal(error.cause, reported);
        assert.equal(error.cause.errors[0], resumeFailure);
        assert.equal(error.cause.cause, controller.signal.reason);
        return true;
      },
    );
    await pilot.release();
  },
);
