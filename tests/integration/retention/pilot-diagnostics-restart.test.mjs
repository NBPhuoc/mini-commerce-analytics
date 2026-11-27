import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { preparePilotDiagnostics } from '../../../scripts/pilot/diagnostics-store.mjs';
import { windowsAcl } from './windows-acl.mjs';

test('diagnostics restart is refused without adopting or changing a foreign store', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pilot-restart-disabled-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await windowsAcl(directory);
  const pilot = join(directory, 'pilot');
  const path = join(directory, 'foreign.sqlite');
  const contents = Buffer.from('foreign synthetic store');
  await writeFile(path, contents, { mode: 0o600 });

  await assert.rejects(
    preparePilotDiagnostics(path, pilot, false),
    /disabled/u,
  );
  assert.deepEqual(await readFile(path), contents);
  assert.deepEqual((await readdir(directory)).sort(), ['foreign.sqlite']);
});
