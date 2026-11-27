import assert from 'node:assert/strict';
import { mkdtemp, lstat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  acquireRecoveryLock,
  releaseRecoveryLock,
} from '../../tests/integration/aspire-recovery/recovery-lock.mjs';
import { releasePilotLock, runPilotStartup } from './lifecycle.mjs';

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
