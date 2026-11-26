import assert from 'node:assert/strict';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  rmdir,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { readArchive, writeArchive } from '../aspire-recovery/archive.mjs';
import {
  createRetentionFixture,
  disposeRetentionFixture,
  runDailyRetention,
} from './daily-retention.mjs';

const fixtures = [];
const otherMarker = 'fedcba9876543210fedcba9876543210';
const archiveInput = (archiveMarker) => ({
  marker: archiveMarker,
  files: Object.fromEntries(
    ['oltp', 'analytics', 'dagster', 'metabase', 'object'].map((name) => [
      name,
      Buffer.from(`synthetic-${name}\n`),
    ]),
  ),
  serviceEvidence: {
    runId: 'deaddead-0000-4000-8000-000000000001',
    marker: archiveMarker,
    metabaseId: '42',
  },
});

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(disposeRetentionFixture));
});

async function ownedFixture() {
  const fixture = await createRetentionFixture();
  fixtures.push(fixture);
  return fixture;
}

test('daily synthetic archives retain exactly the seven UTC days at the age boundary', async () => {
  const directory = await ownedFixture();
  const start = Date.parse('2026-11-01T00:00:00.000Z');
  let tenth;
  let marker;
  for (let offset = 0; offset < 10; offset += 1) {
    const day = new Date(start + offset * 86_400_000)
      .toISOString()
      .slice(0, 10);
    tenth = await runDailyRetention(directory, day);
    if (offset === 0)
      marker = (await readArchive(join(directory, tenth.created))).marker;
  }
  const retained = (await readdir(directory))
    .filter((name) => name.startsWith('daily-'))
    .sort();
  assert.deepEqual(retained, [
    'daily-2026-11-04.archive',
    'daily-2026-11-05.archive',
    'daily-2026-11-06.archive',
    'daily-2026-11-07.archive',
    'daily-2026-11-08.archive',
    'daily-2026-11-09.archive',
    'daily-2026-11-10.archive',
  ]);
  assert.deepEqual(tenth.removed, ['daily-2026-11-03.archive']);
  assert.equal(
    (await readArchive(join(directory, 'daily-2026-11-04.archive'))).marker,
    marker,
  );
  await assert.rejects(
    runDailyRetention(directory, '2026-11-10'),
    /already exists/u,
  );
});

test('corrupt, foreign, unowned, and symlink entries fail closed without changing target data', async (t) => {
  const directory = await ownedFixture();
  const protectedTarget = await mkdtemp(join(tmpdir(), 'm6-27-protected-'));
  const protectedFile = join(protectedTarget, 'do-not-touch');
  t.after(async () => {
    await rm(protectedFile, { force: true });
    await rmdir(protectedTarget);
  });
  await writeFile(protectedFile, 'unchanged', { flag: 'wx' });

  const corrupt = join(directory, 'daily-2026-11-01.archive');
  await writeFile(corrupt, 'corrupt');
  await assert.rejects(runDailyRetention(directory, '2026-11-10'));
  assert.equal(await readFile(corrupt, 'utf8'), 'corrupt');
  await rm(corrupt);

  const foreignArchive = join(directory, 'daily-2026-11-01.archive');
  await writeArchive(foreignArchive, archiveInput(otherMarker));
  await assert.rejects(
    runDailyRetention(directory, '2026-11-10'),
    /Foreign retention archive/u,
  );
  assert.equal(
    await readArchive(foreignArchive).then((data) => data.marker),
    otherMarker,
  );
  await rm(foreignArchive);

  const foreignPath = join(directory, 'foreign.txt');
  await writeFile(foreignPath, 'foreign', { flag: 'wx' });
  await assert.rejects(
    runDailyRetention(directory, '2026-11-10'),
    /Foreign retention fixture entry/u,
  );
  await rm(foreignPath);

  const link = join(directory, 'daily-2026-11-01.archive');
  await symlink(protectedTarget, link, 'junction');
  await assert.rejects(
    runDailyRetention(directory, '2026-11-10'),
    /Invalid retention fixture entry/u,
  );
  assert.equal(await readFile(protectedFile, 'utf8'), 'unchanged');
  await rm(link);

  const unowned = await mkdtemp(join(tmpdir(), 'm6-27-unowned-'));
  t.after(() => rmdir(unowned));
  await assert.rejects(
    runDailyRetention(unowned, '2026-11-10'),
    /Unowned retention fixture/u,
  );
  assert.equal((await readdir(unowned)).length, 0);
});
