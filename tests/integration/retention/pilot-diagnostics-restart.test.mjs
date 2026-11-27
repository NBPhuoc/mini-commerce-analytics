import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { purgePilotDiagnostics } from '../../../packages/config/dist/index.js';
import { preparePilotDiagnostics } from '../../../scripts/pilot/diagnostics-store.mjs';
import { windowsAcl } from './windows-acl.mjs';

test('explicit pilot store survives restart and cannot be opened by another pilot', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pilot-restart-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await windowsAcl(directory);
  const pilot = join(directory, 'pilot-a');
  const otherPilot = join(directory, 'pilot-b');
  await mkdir(pilot);
  await mkdir(otherPilot);
  const path = join(directory, 'diagnostics.sqlite');
  const otherPath = join(directory, 'other.sqlite');

  await assert.rejects(preparePilotDiagnostics(undefined, pilot, false));
  await assert.rejects(preparePilotDiagnostics(path, pilot, false));
  await preparePilotDiagnostics(path, pilot, true);
  await preparePilotDiagnostics(otherPath, otherPilot, true);
  const db = new DatabaseSync(path);
  try {
    const insert = db.prepare(
      'INSERT INTO pilot_diagnostics (timestamp, source, event, fields) VALUES (?, ?, ?, ?)',
    );
    insert.run(1, 'worker', 'worker.job.started', '{}');
    insert.run(
      Date.parse('2026-11-30T12:00:00Z'),
      'worker',
      'worker.job.completed',
      '{}',
    );
  } finally {
    db.close();
  }
  const otherBefore = await readFile(otherPath);
  await assert.rejects(preparePilotDiagnostics(path, otherPilot, false));
  await assert.rejects(preparePilotDiagnostics(otherPath, pilot, false));
  await assert.rejects(preparePilotDiagnostics(path, pilot, true));
  assert.equal(await preparePilotDiagnostics(path, pilot, false), path);
  assert.equal(
    purgePilotDiagnostics(path, new Date('2026-11-30T12:00:00Z')),
    1,
  );
  const reopened = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(
      reopened.prepare('SELECT COUNT(*) AS count FROM pilot_diagnostics').get()
        .count,
      1,
    );
  } finally {
    reopened.close();
  }
  assert.deepEqual(await readFile(otherPath), otherBefore);
});
