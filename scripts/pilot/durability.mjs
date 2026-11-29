import { lstat, open } from 'node:fs/promises';

export async function syncDirectory(directory) {
  if (process.platform === 'win32') {
    // Node cannot open a directory for fsync on Windows. File contents are
    // flushed by their writers, but directory-entry durability across sudden
    // power loss is not guaranteed.
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error('Directory sync target is not a directory');
    return;
  }
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
