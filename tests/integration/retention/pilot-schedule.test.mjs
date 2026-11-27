import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  link,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readArchive, writeArchive } from '../aspire-recovery/archive.mjs';
import {
  runPilotDay,
  supervisePilot,
} from '../../../scripts/pilot/schedule.mjs';

const owner = '0123456789abcdef0123456789abcdef';
const foreign = 'fedcba9876543210fedcba9876543210';
const input = (marker = owner) => ({
  marker,
  files: Object.fromEntries(
    ['oltp', 'analytics', 'dagster', 'metabase', 'object'].map((name) => [
      name,
      Buffer.from(`graph-${name}`),
    ]),
  ),
  serviceEvidence: {
    marker,
    runId: '12345678-1234-1234-1234-123456789abc',
    metabaseId: '42',
  },
});
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'pilot-schedule-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, '.pilot-owner'), `${owner}\n`);
  return directory;
}
const clock = (date) => () => Date.parse(date);

test('UTC trigger, validated same-day restart and seven-day boundary', async (t) => {
  const directory = await fixture(t);
  let captures = 0;
  const capture = async () => {
    captures++;
    return input();
  };
  let result = await runPilotDay({
    directory,
    owner,
    capture,
    clock: clock('2026-11-01T01:59:59Z'),
    triggerUtcMinute: 120,
  });
  assert.equal(result.status, 'waiting');
  assert.equal(captures, 0);
  for (let day = 1; day <= 10; day++) {
    result = await runPilotDay({
      directory,
      owner,
      capture,
      clock: clock(`2026-11-${String(day).padStart(2, '0')}T02:00:00Z`),
      triggerUtcMinute: 120,
    });
    assert.equal(result.status, 'success');
  }
  assert.equal(captures, 10);
  const archive = await readArchive(
    join(directory, 'daily-2026-11-10.archive'),
  );
  assert.equal(archive.files.oltp.toString(), 'graph-oltp');
  await runPilotDay({
    directory,
    owner,
    capture,
    clock: clock('2026-11-10T23:00:00Z'),
  });
  assert.equal(captures, 10);
  assert.deepEqual(
    (await readdir(directory))
      .filter((name) => name.endsWith('.archive'))
      .sort(),
    [4, 5, 6, 7, 8, 9, 10].map(
      (day) => `daily-2026-11-${String(day).padStart(2, '0')}.archive`,
    ),
  );
});

test('separate scheduler processes preserve and prune the same owned inventory', async (t) => {
  const directory = await fixture(t);
  const script = `
    import { runPilotDay } from './scripts/pilot/schedule.mjs';
    const [directory, owner, date] = process.argv.slice(1);
    const capture = async () => ({
      marker: owner,
      files: Object.fromEntries(
        ['oltp', 'analytics', 'dagster', 'metabase', 'object']
          .map((name) => [name, Buffer.from(date + '-' + name)])
      ),
      serviceEvidence: {
        marker: owner,
        runId: '12345678-1234-1234-1234-123456789abc',
        metabaseId: '42',
      },
    });
    await runPilotDay({ directory, owner, capture, clock: () => Date.parse(date) });
  `;
  const run = (date, marker = owner) =>
    execFileSync(process.execPath, ['--input-type=module', '-e', script, directory, marker, date], {
      cwd: new URL('../../../', import.meta.url),
      stdio: 'pipe',
    });
  run('2026-11-01T00:00:00Z');
  const old = join(directory, 'daily-2026-11-01.archive');
  const before = await readFile(old);
  assert.throws(() => run('2026-11-08T00:00:00Z', foreign));
  assert.deepEqual(await readFile(old), before);
  run('2026-11-02T00:00:00Z');
  assert.deepEqual(await readFile(old), before);
  run('2026-11-08T00:00:00Z');
  assert.deepEqual(
    (await readdir(directory)).filter((name) => name.endsWith('.archive')).sort(),
    ['daily-2026-11-02.archive', 'daily-2026-11-08.archive'],
  );
  const archive = await readArchive(join(directory, 'daily-2026-11-02.archive'));
  assert.equal(archive.files.oltp.toString(), '2026-11-02T00:00:00Z-oltp');
});

test('attempts serialize and failure budget survives new invocations', async (t) => {
  const directory = await fixture(t);
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const options = {
    directory,
    owner,
    clock: clock('2026-11-10T12:00:00Z'),
    capture: async () => {
      entered();
      await blocked;
      throw new Error('capture failed');
    },
  };
  const first = runPilotDay(options);
  await started;
  await assert.rejects(runPilotDay(options), /exist/iu);
  release();
  await assert.rejects(first, /capture failed/u);
  for (let i = 0; i < 2; i++)
    await assert.rejects(runPilotDay(options), /capture failed/u);
  assert.equal((await runPilotDay(options)).status, 'exhausted');
  assert.equal(
    (await readdir(directory)).filter((name) => name.startsWith('attempt-'))
      .length,
    3,
  );
});

test('foreign, corrupt, malformed and symlink entries prevent capture and pruning', async (t) => {
  for (const kind of [
    'foreign',
    'corrupt',
    'malformed',
    'symlink',
    'hardlink',
  ]) {
    await t.test(kind, async (t) => {
      const directory = await fixture(t);
      const old = join(directory, 'daily-2026-11-01.archive');
      await writeArchive(old, input());
      const path = join(directory, 'daily-2026-11-02.archive');
      if (kind === 'foreign') await writeArchive(path, input(foreign));
      if (kind === 'corrupt') await writeFile(path, 'broken');
      if (kind === 'malformed')
        await writeFile(join(directory, 'unknown'), 'keep');
      if (kind === 'symlink') {
        try {
          await symlink(old, path, 'file');
        } catch (error) {
          if (error.code !== 'EPERM') throw error;
          t.skip('Creating symlinks requires Windows privileges');
          return;
        }
      }
      if (kind === 'hardlink') await link(old, path);
      const before = await readFile(old);
      let captured = false;
      await assert.rejects(
        runPilotDay({
          directory,
          owner,
          capture: async () => {
            captured = true;
            return input();
          },
          clock: clock('2026-11-10T00:00:00Z'),
        }),
      );
      assert.equal(captured, false);
      assert.deepEqual(await readFile(old), before);
    });
  }
});

test('failed capture and day boundary preserve old archive; wrong ownership refuses', async (t) => {
  const directory = await fixture(t);
  const old = join(directory, 'daily-2026-11-01.archive');
  await writeArchive(old, input());
  const before = await readFile(old);
  await assert.rejects(
    runPilotDay({
      directory,
      owner: foreign,
      capture: async () => input(),
      clock: clock('2026-11-10T00:00:00Z'),
    }),
    /Foreign/u,
  );
  const times = [
    Date.parse('2026-11-10T23:59:59Z'),
    Date.parse('2026-11-11T00:00:00Z'),
  ];
  await assert.rejects(
    runPilotDay({
      directory,
      owner,
      capture: async () => input(),
      clock: () => times.shift(),
    }),
    /boundary/u,
  );
  assert.deepEqual(await readFile(old), before);
});

test('supervisor waits for UTC trigger, retries failures, and sleeps to next day after success', async (t) => {
  const directory = await fixture(t);
  const controller = new AbortController();
  let now = Date.parse('2026-11-10T01:00:00Z');
  const waits = [];
  const errors = [];
  let captures = 0;
  await supervisePilot({
    directory,
    owner,
    triggerUtcMinute: 120,
    retryMs: 60_000,
    signal: controller.signal,
    clock: () => now,
    capture: async () => {
      if (++captures === 1) throw new Error('offline');
      return input();
    },
    onError: (error) => errors.push(error.message),
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
      if (waits.length === 3) controller.abort();
    },
  });
  assert.deepEqual(waits, [3_600_000, 60_000, 86_340_000]);
  assert.deepEqual(errors, ['offline']);
  assert.equal(captures, 2);
});
