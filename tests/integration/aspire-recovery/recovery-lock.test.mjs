import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acquireRecoveryLock, releaseRecoveryLock } from './recovery-lock.mjs';

async function withDirectory(action) {
  const directory = await mkdtemp(join(tmpdir(), 'mec-recovery-lock-'));
  try {
    await action(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('successful cleanup releases the owned lock', async () => {
  await withDirectory(async (directory) => {
    const path = join(directory, 'lock');
    const lock = await acquireRecoveryLock(path);
    let cleaned = false;
    await releaseRecoveryLock(lock, [
      async () => {
        cleaned = true;
      },
    ]);
    assert.equal(cleaned, true);
    await assert.rejects(readFile(path), { code: 'ENOENT' });
  });
});

test('failed cleanup retains the lock and still attempts other graph cleanups', async () => {
  await withDirectory(async (directory) => {
    const path = join(directory, 'lock');
    const lock = await acquireRecoveryLock(path);
    let cleaned = false;
    await assert.rejects(
      releaseRecoveryLock(lock, [
        async () => {
          throw new Error('unverified detached graph');
        },
        async () => {
          cleaned = true;
        },
      ]),
      /lock retained/u,
    );
    assert.equal(cleaned, true);
    assert.equal((await readFile(path)).length, 0);
    await assert.rejects(acquireRecoveryLock(path), { code: 'EEXIST' });
  });
});

test('cleanup refuses a lock replaced before release', async () => {
  await withDirectory(async (directory) => {
    const path = join(directory, 'lock');
    const lock = await acquireRecoveryLock(path);
    await rename(path, join(directory, 'original'));
    await writeFile(path, 'replacement');
    await assert.rejects(releaseRecoveryLock(lock), /lock changed/u);
    assert.equal(await readFile(path, 'utf8'), 'replacement');
  });
});
