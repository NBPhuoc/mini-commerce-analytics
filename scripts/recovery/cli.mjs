import { lstat, readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  cleanup,
  createArchive,
  resetFixture,
  restoreArchive,
} from './fixture.mjs';

const [command, ...args] = process.argv.slice(2);
const archiveOption = { archive: { type: 'string' } };
const options = {
  backup: archiveOption,
  restore: archiveOption,
  reset: {
    env: { type: 'string' },
    target: { type: 'string' },
    confirm: { type: 'string' },
  },
};

try {
  if (!Object.hasOwn(options, command))
    throw new Error('expected backup, restore or reset');
  const { values } = parseArgs({
    args,
    options: { fixture: { type: 'boolean' }, ...options[command] },
  });
  if (!values.fixture) throw new Error('explicit --fixture is required');
  if (command === 'reset') {
    await resetFixture(values);
    console.log('PASS reset: isolated synthetic target removed');
  } else {
    if (!values.archive) throw new Error('explicit --archive is required');
    if (command === 'backup') {
      await writeFile(values.archive, await createArchive(), {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      });
      console.log('PASS backup: checksummed fixture archive written');
    } else {
      const file = await lstat(values.archive);
      if (!file.isFile() || file.size > 16 * 1024 * 1024)
        throw new Error('expected a small regular fixture archive');
      await restoreArchive(await readFile(values.archive, 'utf8'));
      console.log(
        'PASS restore: OLTP refs and grants, warehouse cutoff, both metadata databases and RustFS bytes verified',
      );
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  cleanup();
}
