import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createPilotDiagnostics,
  openPilotDiagnostics,
  purgePilotDiagnostics,
  recordPilotDiagnostic,
} from '../../../packages/config/dist/index.js';
import { preparePilotDiagnostics } from '../../../scripts/pilot/diagnostics-store.mjs';
import { windowsAcl } from './windows-acl.mjs';

const childScript = fileURLToPath(
  new URL('./pilot-diagnostics-disabled-child.mjs', import.meta.url),
);

async function fixture(t) {
  const directory = await mkdtemp(
    join(tmpdir(), 'pilot-diagnostics-disabled-'),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  await windowsAcl(directory);
  return directory;
}

test('concurrent provisioning is disabled without creating store artifacts', async (t) => {
  const directory = await fixture(t);
  const path = join(directory, 'diagnostics.sqlite');
  const outcomes = await Promise.allSettled(
    Array.from({ length: 8 }, () =>
      preparePilotDiagnostics(path, directory, true),
    ),
  );
  assert.ok(outcomes.every(({ status }) => status === 'rejected'));
  assert.deepEqual(await readdir(directory), []);
});

test('process death cannot leave a partial diagnostics store', async (t) => {
  const directory = await fixture(t);
  const path = join(directory, 'diagnostics.sqlite');
  const child = fork(childScript, [path], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(() => child.kill());
  const exited = new Promise((resolve, reject) => {
    child.once('exit', resolve);
    child.once('error', reject);
  });
  const disabled = new Promise((resolve, reject) => {
    child.once('message', (message) => resolve(message));
    child.once('exit', (code) =>
      reject(new Error(`child exited before disabled response (${code})`)),
    );
    child.once('error', reject);
  });
  assert.equal(await disabled, 'disabled');
  child.kill('SIGKILL');
  await exited;
  assert.deepEqual(await readdir(directory), []);
  await assert.rejects(
    preparePilotDiagnostics(path, directory, false),
    /disabled/u,
  );
  assert.deepEqual(await readdir(directory), []);
});

test('disabled operations preserve foreign files and never delete active or unknown files', async (t) => {
  const directory = await fixture(t);
  const path = join(directory, 'foreign.sqlite');
  const journal = `${path}-journal`;
  const databaseBytes = Buffer.from('foreign synthetic business data');
  const journalBytes = Buffer.from('foreign journal sentinel');
  await writeFile(path, databaseBytes, { mode: 0o600 });
  await writeFile(journal, journalBytes, { mode: 0o600 });

  assert.throws(() => createPilotDiagnostics(path), /disabled/u);
  assert.throws(() => openPilotDiagnostics(path), /disabled/u);
  assert.throws(() => purgePilotDiagnostics(path), /disabled/u);
  recordPilotDiagnostic({ source: 'worker', event: 'worker.job.started' });

  assert.deepEqual(await readFile(path), databaseBytes);
  assert.deepEqual(await readFile(journal), journalBytes);
  assert.deepEqual((await readdir(directory)).sort(), [
    'foreign.sqlite',
    'foreign.sqlite-journal',
  ]);
});
