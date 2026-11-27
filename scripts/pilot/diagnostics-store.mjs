import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import {
  createPilotDiagnostics,
  openPilotDiagnostics,
} from '../../packages/config/dist/index.js';

// Bind each explicitly provisioned store to one canonical pilot worktree.
export async function preparePilotDiagnostics(path, worktree, initialize) {
  assert(path && isAbsolute(path), 'absolute --diagnostics-db required');
  const root = await realpath(worktree);
  const location = relative(root, path);
  assert(
    isAbsolute(location) || /^\.\.(?:[\\/]|$)/u.test(location),
    'diagnostics store must be outside the worktree',
  );
  const binding = `mec-pilot-v1:${createHash('sha256').update(root).digest('hex')}\n`;
  const marker = `${path}.pilot`;
  if (initialize) {
    // Exclusive database creation prevents adopting another pilot's store.
    createPilotDiagnostics(path);
    const file = await open(marker, 'wx', 0o600);
    try {
      await file.writeFile(binding, 'utf8');
    } finally {
      await file.close();
    }
  } else {
    const info = await lstat(marker);
    assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1);
    if (process.platform !== 'win32') {
      assert((info.mode & 0o077) === 0);
      assert(info.uid === process.getuid());
    }
    assert(info.size === Buffer.byteLength(binding), 'invalid pilot binding');
    const file = await open(marker, 'r');
    try {
      const current = await file.stat();
      assert(current.dev === info.dev && current.ino === info.ino);
      assert.equal(
        await file.readFile('utf8'),
        binding,
        'different pilot worktree',
      );
    } finally {
      await file.close();
    }
    openPilotDiagnostics(path);
  }
  return path;
}
