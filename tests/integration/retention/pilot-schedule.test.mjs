import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmod,
  link,
  mkdtemp,
  readFile,
  realpath,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setPrivateFixtureAcl } from './windows-private-fixture.mjs';
import { readArchive, writeArchive } from '../aspire-recovery/archive.mjs';
import { withQuiescedSource } from '../aspire-recovery/quiescence.mjs';
import {
  readPilotArchiveForRestore,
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
  await writeFile(join(directory, '.pilot-owner'), `${owner}\n`, {
    mode: 0o600,
  });
  return directory;
}
const clock = (date) => () => Date.parse(date);
const durableTest = process.platform === 'win32' ? test.skip : test;

durableTest(
  'UTC trigger, validated same-day restart and seven-day boundary',
  async (t) => {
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
  },
);

durableTest(
  'separate scheduler processes preserve and prune the same owned inventory',
  async (t) => {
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
      execFileSync(
        process.execPath,
        ['--input-type=module', '-e', script, directory, marker, date],
        {
          cwd: new URL('../../../', import.meta.url),
          stdio: 'pipe',
        },
      );
    run('2026-11-01T00:00:00Z');
    const old = join(directory, 'daily-2026-11-01.archive');
    const before = await readFile(old);
    assert.throws(() => run('2026-11-08T00:00:00Z', foreign));
    assert.deepEqual(await readFile(old), before);
    run('2026-11-02T00:00:00Z');
    assert.deepEqual(await readFile(old), before);
    run('2026-11-08T00:00:00Z');
    assert.deepEqual(
      (await readdir(directory))
        .filter((name) => name.endsWith('.archive'))
        .sort(),
      ['daily-2026-11-02.archive', 'daily-2026-11-08.archive'],
    );
    const archive = await readArchive(
      join(directory, 'daily-2026-11-02.archive'),
    );
    assert.equal(archive.files.oltp.toString(), '2026-11-02T00:00:00Z-oltp');
  },
);

durableTest(
  'attempts serialize and failure budget survives new invocations',
  async (t) => {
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
  },
);
durableTest(
  'repeated clean cancellations do not consume the daily failure budget',
  async (t) => {
    const directory = await fixture(t);
    const base = { directory, owner, clock: clock('2026-11-10T12:00:00Z') };
    await assert.rejects(
      runPilotDay({
        ...base,
        capture: async () => {
          throw new Error('real failure');
        },
      }),
      /real failure/,
    );
    for (let i = 0; i < 4; i++) {
      const controller = new AbortController();
      const result = await runPilotDay({
        ...base,
        signal: controller.signal,
        capture: async ({ attempt }) => {
          assert.equal(attempt, 2);
          controller.abort();
          controller.signal.throwIfAborted();
        },
      });
      assert.deepEqual(result, { status: 'stopped' });
      assert.deepEqual(
        (await readdir(directory)).filter((name) =>
          name.startsWith('attempt-'),
        ),
        ['attempt-2026-11-10-1'],
      );
    }
    const result = await runPilotDay({ ...base, capture: async () => input() });
    assert.equal(result.status, 'success');
    assert.equal(
      (await readArchive(join(directory, 'daily-2026-11-10.archive'))).marker,
      owner,
    );
  },
);

durableTest(
  'cancelled capture retains replaced attempt evidence and reports the violation',
  async (t) => {
    const directory = await fixture(t);
    const controller = new AbortController();
    const attemptPath = join(directory, 'attempt-2026-11-10-1');
    await assert.rejects(
      runPilotDay({
        directory,
        owner,
        signal: controller.signal,
        clock: clock('2026-11-10T12:00:00Z'),
        capture: async () => {
          await rm(attemptPath);
          await writeFile(attemptPath, 'foreign evidence', { mode: 0o600 });
          controller.abort();
          controller.signal.throwIfAborted();
        },
      }),
      /attempt was (replaced|modified)/,
    );
    assert.equal(await readFile(attemptPath, 'utf8'), 'foreign evidence');
  },
);

durableTest(
  'a replaced lock is preserved and prevents archive publication',
  async (t) => {
    const directory = await fixture(t);
    const lockPath = join(directory, '.pilot-lock');
    const old = join(directory, 'daily-2026-11-01.archive');
    await writeArchive(old, input());
    const oldBytes = await readFile(old);
    await assert.rejects(
      runPilotDay({
        directory,
        owner,
        clock: clock('2026-11-10T12:00:00Z'),
        capture: async () => {
          await rm(lockPath);
          await writeFile(lockPath, 'replacement\n', { mode: 0o600 });
          return input();
        },
      }),
      /lock/u,
    );
    assert.equal(await readFile(lockPath, 'utf8'), 'replacement\n');
    assert.deepEqual(await readFile(old), oldBytes);
    assert.equal(
      (await readdir(directory)).includes('daily-2026-11-10.archive'),
      false,
    );
  },
);

durableTest(
  'a modified lock is preserved and prevents archive publication',
  async (t) => {
    const directory = await fixture(t);
    const lockPath = join(directory, '.pilot-lock');
    await assert.rejects(
      runPilotDay({
        directory,
        owner,
        clock: clock('2026-11-10T12:00:00Z'),
        capture: async () => {
          await writeFile(lockPath, 'modified\n');
          return input();
        },
      }),
      /lock/u,
    );
    assert.equal(await readFile(lockPath, 'utf8'), 'modified\n');
    assert.equal(
      (await readdir(directory)).includes('daily-2026-11-10.archive'),
      false,
    );
  },
);

durableTest(
  'foreign, corrupt, malformed and symlink entries prevent capture and pruning',
  async (t) => {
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
  },
);

durableTest(
  'failed capture and day boundary preserve old archive; wrong ownership refuses',
  async (t) => {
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
  },
);

durableTest(
  'supervisor waits for UTC trigger, retries failures, and sleeps to next day after success',
  async (t) => {
    const directory = await fixture(t);
    const controller = new AbortController();
    let now = Date.parse('2026-11-10T01:00:00Z');
    const waits = [];
    const errors = [];
    let captures = 0;
    const outcome = await supervisePilot({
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
    assert.deepEqual(outcome, { unresolvedError: false });
  },
);
durableTest(
  'supervisor alerts when the daily attempt budget was already exhausted',
  async (t) => {
    const directory = await fixture(t);
    const controller = new AbortController();
    const options = {
      directory,
      owner,
      clock: clock('2026-11-10T12:00:00Z'),
      capture: async () => {
        throw new Error('offline');
      },
    };
    for (let i = 0; i < 3; i++)
      await assert.rejects(runPilotDay(options), /offline/u);
    const errors = [];
    const outcome = await supervisePilot({
      ...options,
      signal: controller.signal,
      onError: (error) => {
        errors.push(error.message);
        controller.abort();
      },
    });
    assert.deepEqual(errors, [
      'Pilot backup attempts exhausted for 2026-11-10',
    ]);
    assert.deepEqual(outcome, { unresolvedError: true });
  },
);

durableTest(
  'supervisor retains unresolved error when stopped before a successful retry',
  async (t) => {
    const directory = await fixture(t);
    const controller = new AbortController();
    const outcome = await supervisePilot({
      directory,
      owner,
      signal: controller.signal,
      clock: clock('2026-11-10T12:00:00Z'),
      capture: async () => {
        throw new Error('offline');
      },
      onError: () => controller.abort(),
    });
    assert.deepEqual(outcome, { unresolvedError: true });
  },
);

durableTest(
  'cancellation during capture waits for writer cleanup in once and supervisor modes',
  async (t) => {
    for (const mode of ['once', 'supervisor']) {
      for (const cleanupFails of [false, true]) {
        await t.test(
          `${mode}, cleanup ${cleanupFails ? 'fails' : 'succeeds'}`,
          async (t) => {
            const directory = await fixture(t);
            const controller = new AbortController();
            const events = [];
            const errors = [];
            const control = {
              resources: ['writer'],
              async verifyReady() {},
              async stop(resource) {
                events.push(`stop ${resource}`);
              },
              async verifyStopped() {},
              async verifyNoClients() {},
              async start(resource) {
                events.push(`resume ${resource}`);
                if (cleanupFails) throw new Error('writer resume failed');
              },
              async verifyResumed() {
                events.push('verify resumed');
              },
            };
            const options = {
              directory,
              owner,
              signal: controller.signal,
              clock: clock('2026-11-10T12:00:00Z'),
              capture: () =>
                withQuiescedSource(control, async () => {
                  controller.abort();
                  controller.signal.throwIfAborted();
                }),
            };
            if (mode === 'once') {
              if (cleanupFails)
                await assert.rejects(
                  runPilotDay(options),
                  /Recovery source resume failed/,
                );
              else
                assert.deepEqual(await runPilotDay(options), {
                  status: 'stopped',
                });
            } else {
              const result = await supervisePilot({
                ...options,
                onError: (error) => errors.push(error),
              });
              assert.equal(result.unresolvedError, cleanupFails);
              assert.equal(errors.length, cleanupFails ? 1 : 0);
              if (cleanupFails)
                assert.match(
                  errors[0].message,
                  /Recovery source resume failed/,
                );
            }
            assert.deepEqual(events, [
              'stop writer',
              'resume writer',
              'verify resumed',
            ]);
            const names = await readdir(directory);
            assert(!names.includes('.pilot-lock'));
            assert(!names.some((name) => name.endsWith('.archive')));
            assert.equal(names.includes('attempt-2026-11-10-1'), cleanupFails);
          },
        );
      }
    }
  },
);

durableTest(
  'cancelling a retry does not clear an earlier unresolved backup failure',
  async (t) => {
    const directory = await fixture(t);
    const controller = new AbortController();
    const errors = [];
    let attempts = 0;
    const result = await supervisePilot({
      directory,
      owner,
      signal: controller.signal,
      clock: clock('2026-11-10T12:00:00Z'),
      capture: async () => {
        if (++attempts === 1) throw new Error('backup failed');
        controller.abort();
        controller.signal.throwIfAborted();
      },
      onError: (error) => errors.push(error.message),
      sleep: async () => {},
    });
    assert.deepEqual(result, { unresolvedError: true });
    assert.deepEqual(errors, ['backup failed']);
    assert.equal(attempts, 2);
  },
);

durableTest(
  'waiting and exhausted attempts do not clear an unresolved backup failure',
  async (t) => {
    const directory = await fixture(t);
    const controller = new AbortController();
    let now = Date.parse('2026-11-10T12:00:00Z');
    let sleeps = 0;
    const outcome = await supervisePilot({
      directory,
      owner,
      signal: controller.signal,
      triggerUtcMinute: 120,
      clock: () => now,
      capture: async () => {
        throw new Error('offline');
      },
      onError: () => {},
      sleep: async () => {
        if (++sleeps === 1) now = Date.parse('2026-11-11T01:00:00Z');
        else controller.abort();
      },
    });
    assert.deepEqual(outcome, { unresolvedError: true });

    const exhaustedController = new AbortController();
    for (let attempt = 0; attempt < 3; attempt++) {
      await assert.rejects(
        runPilotDay({
          directory,
          owner,
          clock: clock('2026-11-11T12:00:00Z'),
          capture: async () => {
            throw new Error('offline');
          },
        }),
        /offline/,
      );
    }
    const exhausted = await supervisePilot({
      directory,
      owner,
      signal: exhaustedController.signal,
      clock: clock('2026-11-11T12:00:00Z'),
      capture: async () => input(),
      onError: () => {},
      sleep: async () => exhaustedController.abort(),
    });
    assert.deepEqual(exhausted, { unresolvedError: true });
  },
);

durableTest(
  'interrupted process leaves a lock and preserves an ambiguous partial archive',
  { timeout: 20_000 },
  async (t) => {
    const directory = await fixture(t);
    const script = `
    import { runPilotDay } from './scripts/pilot/schedule.mjs';
    const [directory, owner] = process.argv.slice(1);
    await runPilotDay({
      directory, owner, clock: () => Date.parse('2026-11-10T12:00:00Z'),
      capture: async () => {
        process.stdout.write('ready\\n');
        await new Promise(() => setInterval(() => {}, 1000));
      },
    });
  `;
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', script, directory, owner],
      {
        cwd: new URL('../../../', import.meta.url),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    t.after(() => child.kill());
    const exit = once(child, 'exit');
    await Promise.race([
      once(child.stdout, 'data'),
      exit.then(() => {
        throw new Error('scheduler exited before capture');
      }),
    ]);
    child.kill('SIGKILL');
    await exit;
    const options = {
      directory,
      owner,
      clock: clock('2026-11-10T12:00:00Z'),
      capture: async () => input(),
    };
    await assert.rejects(runPilotDay(options), /exist/iu);
    const [, , , nonce] = (
      await readFile(join(directory, 'attempt-2026-11-10-1'), 'utf8')
    ).split('\n');
    const temporary = join(directory, `.pilot-tmp-2026-11-10-1-${nonce}`);
    await writeFile(temporary, 'interrupted archive', { mode: 0o600 });
    await rm(join(directory, '.pilot-lock'));
    await assert.rejects(runPilotDay(options));
    assert.equal(await readFile(temporary, 'utf8'), 'interrupted archive');
    assert.equal(
      (await readdir(directory)).includes('daily-2026-11-10.archive'),
      false,
    );
  },
);

durableTest(
  'recovers a crash after atomic publication without capturing again',
  async (t) => {
    const directory = await fixture(t);
    const nonce = 'a'.repeat(32);
    const temporary = join(directory, `.pilot-tmp-2026-11-10-1-${nonce}`);
    const archive = join(directory, 'daily-2026-11-10.archive');
    await writeFile(
      join(directory, 'attempt-2026-11-10-1'),
      `${owner}\n2026-11-10\n1\n${nonce}\n`,
      { mode: 0o600 },
    );
    await writeArchive(temporary, input());
    await link(temporary, archive);
    const bytes = await readFile(archive);
    const result = await runPilotDay({
      directory,
      owner,
      clock: clock('2026-11-10T12:00:00Z'),
      capture: async () => {
        throw new Error('unexpected capture');
      },
    });
    assert.equal(result.status, 'success');
    assert.deepEqual(await readFile(archive), bytes);
    assert.equal(
      (await readdir(directory)).includes(`.pilot-tmp-2026-11-10-1-${nonce}`),
      false,
    );
  },
);

durableTest(
  'publishes a completed third-attempt temporary before checking the retry budget',
  async (t) => {
    const directory = await fixture(t);
    const nonce = 'a'.repeat(32);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await writeFile(
        join(directory, `attempt-2026-11-10-${attempt}`),
        `${owner}\n2026-11-10\n${attempt}\n${attempt === 3 ? nonce : String(attempt).repeat(32)}\n`,
        { mode: 0o600 },
      );
    }
    const temporary = join(directory, `.pilot-tmp-2026-11-10-3-${nonce}`);
    await writeArchive(temporary, input());
    const bytes = await readFile(temporary);
    const result = await runPilotDay({
      directory,
      owner,
      clock: clock('2026-11-10T12:00:00Z'),
      capture: async () => {
        throw new Error('unexpected capture');
      },
    });
    assert.equal(result.status, 'success');
    assert.deepEqual(
      await readFile(join(directory, 'daily-2026-11-10.archive')),
      bytes,
    );
  },
);

durableTest(
  'preserves a complete temporary when its source key or owner does not match',
  async (t) => {
    for (const mismatch of ['key', 'owner']) {
      await t.test(mismatch, async (t) => {
        const directory = await fixture(t);
        const nonce = 'a'.repeat(32);
        const key = 'ab'.repeat(32);
        const temporary = join(directory, `.pilot-tmp-2026-11-10-1-${nonce}`);
        await writeFile(
          join(directory, 'attempt-2026-11-10-1'),
          `${owner}\n2026-11-10\n1\n${nonce}\n`,
          { mode: 0o600 },
        );
        await writeArchive(temporary, {
          ...input(mismatch === 'owner' ? foreign : owner),
          customerHmacKey: key,
        });
        const bytes = await readFile(temporary);
        await assert.rejects(
          runPilotDay({
            directory,
            owner,
            customerHmacKey: mismatch === 'key' ? 'cd'.repeat(32) : key,
            clock: clock('2026-11-10T12:00:00Z'),
            capture: async () => {
              throw new Error('unexpected capture');
            },
          }),
        );
        assert.deepEqual(await readFile(temporary), bytes);
        assert.equal(
          (await readdir(directory)).includes('daily-2026-11-10.archive'),
          false,
        );
      });
    }
  },
);

durableTest(
  'restore preflight accepts only a journal-matched hard link',
  async (t) => {
    const directory = await fixture(t);
    const nonce = 'a'.repeat(32);
    const key = 'ab'.repeat(32);
    const archive = join(directory, 'daily-2026-11-10.archive');
    const temporary = join(directory, `.pilot-tmp-2026-11-10-1-${nonce}`);
    const attempt = join(directory, 'attempt-2026-11-10-1');
    await writeArchive(archive, { ...input(), customerHmacKey: key });
    await link(archive, temporary);
    await assert.rejects(readPilotArchiveForRestore(archive, key));
    await writeFile(attempt, `${owner}\n2026-11-10\n1\n${nonce}\n`, {
      mode: 0o600,
    });
    assert.equal(
      (await readPilotArchiveForRestore(archive, key)).marker,
      owner,
    );
    await assert.rejects(readPilotArchiveForRestore(archive, 'cd'.repeat(32)));
    await writeFile(attempt, `${owner}\n2026-11-10\n1\n${'b'.repeat(32)}\n`);
    await assert.rejects(readPilotArchiveForRestore(archive, key));
  },
);

durableTest(
  'unknown or unjournaled temporaries prevent all deletion',
  async (t) => {
    for (const kind of [
      'unknown',
      'unmatched',
      'hardlinked',
      'unknown-with-owned-temp',
    ]) {
      await t.test(kind, async (t) => {
        const directory = await fixture(t);
        const old = join(directory, 'daily-2026-11-01.archive');
        await writeArchive(old, input());
        const oldBytes = await readFile(old);
        const nonce = 'a'.repeat(32);
        const temporary = join(directory, `.pilot-tmp-2026-11-10-1-${nonce}`);
        if (kind === 'unknown')
          await writeFile(join(directory, '.unknown'), 'keep', { mode: 0o600 });
        if (kind === 'unmatched')
          await writeFile(temporary, 'keep', { mode: 0o600 });
        if (kind === 'unknown-with-owned-temp') {
          await writeFile(
            join(directory, 'attempt-2026-11-10-1'),
            `${owner}\n2026-11-10\n1\n${nonce}\n`,
            { mode: 0o600 },
          );
          await writeFile(temporary, 'partial', { mode: 0o600 });
          await writeFile(join(directory, '.unknown'), 'keep', { mode: 0o600 });
        }
        if (kind === 'hardlinked') {
          await writeFile(
            join(directory, 'attempt-2026-11-10-1'),
            `${owner}\n2026-11-10\n1\n${nonce}\n`,
            { mode: 0o600 },
          );
          await link(old, temporary);
        }
        await assert.rejects(
          runPilotDay({
            directory,
            owner,
            clock: clock('2026-11-10T12:00:00Z'),
            capture: async () => {
              throw new Error('unexpected capture');
            },
          }),
        );
        assert.deepEqual(await readFile(old), oldBytes);
        assert.ok(
          (await readdir(directory)).includes(
            kind === 'unknown'
              ? '.unknown'
              : `.pilot-tmp-2026-11-10-1-${nonce}`,
          ),
        );
      });
    }
  },
);

durableTest(
  'publication never overwrites an archive appearing during capture',
  async (t) => {
    const directory = await fixture(t);
    const archive = join(directory, 'daily-2026-11-10.archive');
    let original;
    await assert.rejects(
      runPilotDay({
        directory,
        owner,
        clock: clock('2026-11-10T12:00:00Z'),
        capture: async () => {
          await writeArchive(archive, input(foreign));
          original = await readFile(archive);
          return input();
        },
      }),
      /exist/iu,
    );
    assert.deepEqual(await readFile(archive), original);
  },
);

durableTest(
  'rejects non-private archive files before capture or pruning',
  async (t) => {
    const directory = await fixture(t);
    const old = join(directory, 'daily-2026-11-01.archive');
    await writeArchive(old, input());
    await chmod(old, 0o644);
    let captured = false;
    await assert.rejects(
      runPilotDay({
        directory,
        owner,
        clock: clock('2026-11-10T12:00:00Z'),
        capture: async () => {
          captured = true;
          return input();
        },
      }),
      /private/u,
    );
    assert.equal(captured, false);
    assert.ok((await readdir(directory)).includes('daily-2026-11-01.archive'));
  },
);

test(
  'Windows private archive inventory survives a supervisor restart',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const directory = await mkdtemp(
      join(await realpath(tmpdir()), 'pilot-schedule-windows-'),
    );
    t.after(() => rm(directory, { recursive: true, force: true }));
    setPrivateFixtureAcl(directory);
    await writeFile(join(directory, '.pilot-owner'), `${owner}\n`);
    let captures = 0;
    const capture = async () => {
      captures++;
      return input();
    };
    for (const date of [
      '2026-11-01',
      '2026-11-10',
      '2026-11-10',
      '2026-11-11',
    ]) {
      await runPilotDay({
        directory,
        owner,
        clock: clock(`${date}T12:00:00Z`),
        capture,
      });
    }
    assert.equal(captures, 3);
    assert.equal(
      (
        await readArchive(join(directory, 'daily-2026-11-10.archive'))
      ).files.oltp.toString(),
      'graph-oltp',
    );
    assert.ok((await readdir(directory)).includes('daily-2026-11-11.archive'));
    assert.ok((await readdir(directory)).includes('daily-2026-11-01.archive'));
    assert.equal(
      (
        await readPilotArchiveForRestore(
          join(directory, 'daily-2026-11-11.archive'),
        )
      ).marker,
      owner,
    );
    assert.ok(
      (await readdir(directory)).some((name) =>
        name.startsWith('.pilot-tmp-2026-11-11-'),
      ),
    );
  },
);
