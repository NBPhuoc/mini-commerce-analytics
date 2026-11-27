import assert from 'node:assert/strict';
import { lstat, open, unlink } from 'node:fs/promises';

export async function acquireRecoveryLock(path) {
  const handle = await open(path, 'wx', 0o600);
  try {
    return { path, handle, identity: await handle.stat() };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function releaseRecoveryLock(lock, cleanups = []) {
  const errors = [];
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    await lock.handle.close();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length) {
    throw new AggregateError(
      errors,
      'Recovery cleanup could not prove the graph stopped; worktree lock retained',
    );
  }
  const current = await lstat(lock.path);
  assert(
    current.isFile() &&
      !current.isSymbolicLink() &&
      current.dev === lock.identity.dev &&
      current.ino === lock.identity.ino,
    'worktree recovery lock changed; refusing to remove it',
  );
  await unlink(lock.path);
}
