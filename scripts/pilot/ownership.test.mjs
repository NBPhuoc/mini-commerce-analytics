import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  link,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setPrivateFixtureAcl } from '../../tests/integration/retention/windows-private-fixture.mjs';
import { acquireRecoveryLock } from '../../tests/integration/aspire-recovery/recovery-lock.mjs';
import { releasePilotLock } from './lifecycle.mjs';
import { openPilot } from './ownership.mjs';

const unsupported = process.platform === 'win32';

async function privateDirectory(t) {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'mec-pilot-ownership-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function evidence(owner) {
  return {
    marker: owner,
    runId: '12345678-1234-1234-1234-123456789abc',
    metabaseId: '123',
  };
}

test(
  'initialization preserves credentials and consumes clean state on resume',
  { skip: unsupported },
  async (t) => {
    const directory = await privateDirectory(t);
    const first = await openPilot({ directory, mode: 'init' });
    assert.match(first.config.owner, /^[a-f0-9]{32}$/u);
    for (const name of [
      'adminPassword',
      'customerHmacKey',
      'appSecret',
      'mockWriter',
      'mockReader',
      'servicePassword',
    ]) {
      assert.match(first.config[name], /^[a-f0-9]{64}$/u);
    }
    assert.equal(
      await readFile(join(first.archiveDirectory, '.pilot-owner'), 'utf8'),
      `${first.config.owner}\n`,
    );
    const expected = evidence(first.config.owner);
    const archive = join(first.archiveDirectory, 'retained-archive');
    await writeFile(archive, 'retained bytes', { mode: 0o600 });
    await first.markReady(expected);
    const manifest = { version: 1, volumes: { postgres: 'digest' } };
    await first.markClean(manifest);
    await first.release();

    const resumed = await openPilot({ directory, mode: 'resume' });
    assert.deepEqual(resumed.volumeManifest, manifest);
    assert.deepEqual(resumed.config, first.config);
    assert.deepEqual(resumed.serviceEvidence, expected);
    await resumed.release();
    await assert.rejects(openPilot({ directory, mode: 'resume' }), /clean/i);
    assert.equal(await readFile(archive, 'utf8'), 'retained bytes');
    const retained = await openPilot({ directory, mode: 'destroy' });
    assert.deepEqual(retained.config, first.config);
    assert.deepEqual(retained.serviceEvidence, expected);
    await retained.release();
    await assert.rejects(
      openPilot({ directory, mode: 'init' }),
      /empty|existing/i,
    );
  },
);

test(
  'failed destruction preserves clean state; successful destruction invalidates it',
  { skip: unsupported },
  async (t) => {
    const directory = await privateDirectory(t);
    const initial = await openPilot({ directory, mode: 'init' });
    await initial.markReady(evidence(initial.config.owner));
    await initial.markClean({ version: 1, digest: 'sealed' });
    await initial.release();
    const destroying = await openPilot({ directory, mode: 'destroy' });
    await assert.rejects(
      destroying.destroyVolumes(async () => {
        throw new Error('refused');
      }),
      /refused/i,
    );
    assert.ok(await readFile(join(directory, '.pilot-clean.json'), 'utf8'));
    await destroying.destroyVolumes(async () => {});
    await destroying.release();
    await assert.rejects(openPilot({ directory, mode: 'resume' }), /clean/i);
  },
);

test(
  'incomplete initialization cannot be resumed or initialized over',
  { skip: unsupported },
  async (t) => {
    const directory = await privateDirectory(t);
    const first = await openPilot({ directory, mode: 'init' });
    await assert.rejects(first.markClean({ version: 1 }), /clean/i);
    await first.release();
    await assert.rejects(
      openPilot({ directory, mode: 'resume' }),
      /ready|initializ/i,
    );
    await assert.rejects(
      openPilot({ directory, mode: 'init' }),
      /empty|existing/i,
    );
  },
);

test(
  'destroy locks and validates an incomplete initialization without deleting it',
  { skip: unsupported },
  async (t) => {
    const directory = await privateDirectory(t);
    const first = await openPilot({ directory, mode: 'init' });
    await first.release();
    const destroying = await openPilot({ directory, mode: 'destroy' });
    assert.deepEqual(destroying.config, first.config);
    assert.equal(destroying.serviceEvidence, undefined);
    await assert.rejects(openPilot({ directory, mode: 'destroy' }), /lock/i);
    await assert.rejects(
      destroying.markReady(evidence(first.config.owner)),
      /marked ready/i,
    );
    await destroying.release();
    assert.equal(
      await readFile(join(first.archiveDirectory, '.pilot-owner'), 'utf8'),
      `${first.config.owner}\n`,
    );
    await assert.rejects(
      openPilot({ directory, mode: 'resume' }),
      /ready|initializ/i,
    );
  },
);

test(
  'destroy rejects foreign or malformed state rather than adopting it',
  { skip: unsupported },
  async (t) => {
    const directory = await privateDirectory(t);
    const first = await openPilot({ directory, mode: 'init' });
    await first.release();
    const marker = join(first.archiveDirectory, '.pilot-owner');
    await writeFile(marker, `${'0'.repeat(32)}\n`);
    await assert.rejects(openPilot({ directory, mode: 'destroy' }), /foreign/i);
    await writeFile(marker, `${first.config.owner}\n`);
    await writeFile(join(directory, '.pilot-ready.json'), '{bad');
    await assert.rejects(
      openPilot({ directory, mode: 'destroy' }),
      /state|ready/i,
    );
    await unlink(join(directory, '.pilot-ready.json'));
    await writeFile(join(directory, 'foreign'), 'untouched');
    await assert.rejects(openPilot({ directory, mode: 'destroy' }), /foreign/i);
  },
);

test(
  'exclusive ownership prevents concurrent init and resume',
  { skip: unsupported },
  async (t) => {
    const directory = await privateDirectory(t);
    const first = await openPilot({ directory, mode: 'init' });
    await assert.rejects(
      openPilot({ directory, mode: 'init' }),
      /lock|EEXIST/i,
    );
    await assert.rejects(
      openPilot({ directory, mode: 'resume' }),
      /lock|EEXIST/i,
    );
    await first.markReady(evidence(first.config.owner));
    await first.release();
    const retained = await openPilot({ directory, mode: 'destroy' });
    await assert.rejects(
      openPilot({ directory, mode: 'resume' }),
      /lock|EEXIST/i,
    );
    await retained.release();
  },
);

test(
  'foreign entries are never adopted or overwritten',
  { skip: unsupported },
  async (t) => {
    const directory = await privateDirectory(t);
    const foreign = join(directory, 'foreign');
    await writeFile(foreign, 'untouched');
    await assert.rejects(
      openPilot({ directory, mode: 'init' }),
      /empty|existing/i,
    );
    assert.equal(await readFile(foreign, 'utf8'), 'untouched');
  },
);

test(
  'a stale lock is not stolen or removed',
  { skip: unsupported },
  async (t) => {
    const directory = await privateDirectory(t);
    const path = join(directory, '.pilot-ownership.lock');
    await writeFile(path, 'inspect before recovery', { mode: 0o600 });
    await assert.rejects(openPilot({ directory, mode: 'init' }), /lock/i);
    assert.equal(await readFile(path, 'utf8'), 'inspect before recovery');
  },
);

test(
  'malformed or foreign durable state is rejected',
  { skip: unsupported },
  async (t) => {
    const directory = await privateDirectory(t);
    const first = await openPilot({ directory, mode: 'init' });
    await assert.rejects(
      first.markReady(evidence('0'.repeat(32))),
      /evidence/i,
    );
    await first.markReady(evidence(first.config.owner));
    await first.release();
    await writeFile(join(directory, '.pilot-ready.json'), '{invalid');
    await assert.rejects(
      openPilot({ directory, mode: 'resume' }),
      /state|ready|json/i,
    );
    await writeFile(
      join(directory, '.pilot-ready.json'),
      JSON.stringify(evidence('0'.repeat(32))),
    );
    await assert.rejects(
      openPilot({ directory, mode: 'resume' }),
      /evidence|state/i,
    );
    await writeFile(join(directory, '.pilot-config.json'), '{}');
    await assert.rejects(
      openPilot({ directory, mode: 'resume' }),
      /config|state/i,
    );
  },
);

test(
  'symlink and insecure directory targets are rejected',
  { skip: unsupported },
  async (t) => {
    const parent = await privateDirectory(t);
    const directory = join(parent, 'actual');
    await mkdir(directory, { mode: 0o700 });
    const link = join(parent, 'link');
    await symlink(directory, link, 'dir');
    await assert.rejects(
      openPilot({ directory: link, mode: 'init' }),
      /symlink|canonical|directory/i,
    );
    await mkdir(join(parent, 'public'), { mode: 0o700 });
    await chmod(join(parent, 'public'), 0o755);
    await assert.rejects(
      openPilot({ directory: join(parent, 'public'), mode: 'init' }),
      /private|permission/i,
    );
  },
);

test(
  'requires absolute external directory and explicit mode',
  { skip: unsupported },
  async (t) => {
    const directory = await privateDirectory(t);
    await assert.rejects(
      openPilot({ directory: 'relative', mode: 'init' }),
      /absolute/i,
    );
    await assert.rejects(openPilot({ directory, mode: 'automatic' }), /mode/i);
    await mkdir(join(directory, '.git'));
    await mkdir(join(directory, 'nested'), { mode: 0o700 });
    await assert.rejects(
      openPilot({ directory: join(directory, 'nested'), mode: 'init' }),
      /outside|repository/i,
    );
  },
);

test(
  'missing, linked, or foreign state cannot be resumed',
  { skip: unsupported },
  async (t) => {
    const directory = await privateDirectory(t);
    const first = await openPilot({ directory, mode: 'init' });
    await first.markReady(evidence(first.config.owner));
    await first.release();
    const configPath = join(directory, '.pilot-config.json');
    const config = await readFile(configPath, 'utf8');
    await unlink(configPath);
    await assert.rejects(
      openPilot({ directory, mode: 'resume' }),
      /config|state/i,
    );
    const outside = join(first.archiveDirectory, 'other');
    await writeFile(outside, config, { mode: 0o600 });
    await symlink(outside, configPath);
    await assert.rejects(
      openPilot({ directory, mode: 'resume' }),
      /foreign|config|state/i,
    );
    await unlink(configPath);
    await link(outside, configPath);
    await unlink(outside);
    const secondLink = join(first.archiveDirectory, 'unexpected');
    await link(configPath, secondLink);
    await assert.rejects(
      openPilot({ directory, mode: 'resume' }),
      /config|state/i,
    );
    await unlink(secondLink);
    await writeFile(join(directory, 'foreign'), 'untouched');
    await assert.rejects(openPilot({ directory, mode: 'resume' }), /foreign/i);
  },
);

test(
  'Windows rejects an untrusted ACL before writing pilot state',
  { skip: !unsupported },
  async (t) => {
    const directory = await privateDirectory(t);
    execFileSync('icacls.exe', [directory, '/grant', '*S-1-1-0:(OI)(CI)R']);
    await assert.rejects(openPilot({ directory, mode: 'init' }), /ACL/i);
    assert.deepEqual(
      await (await import('node:fs/promises')).readdir(directory),
      [],
    );
  },
);

test(
  'Windows refuses interrupted runs even after stale-lock recovery',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const directory = await privateDirectory(t);
    setPrivateFixtureAcl(directory);
    const script = `
      import { openPilot } from './scripts/pilot/ownership.mjs';
      const pilot = await openPilot({ directory: process.argv[1], mode: 'init' });
      await pilot.markReady({
        marker: pilot.config.owner,
        runId: '12345678-1234-1234-1234-123456789abc',
        metabaseId: '123',
      });
      process.exit(0);
    `;
    execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      script,
      directory,
    ]);
    const config = await readFile(
      join(directory, '.pilot-config.json'),
      'utf8',
    );
    const lockPath = join(directory, '.pilot-ownership.lock');
    await assert.rejects(
      openPilot({ directory, mode: 'resume' }),
      /stale lock/i,
    );
    await unlink(lockPath);
    await assert.rejects(openPilot({ directory, mode: 'resume' }), /clean/i);
    const retained = await openPilot({ directory, mode: 'destroy' });
    assert.deepEqual(retained.config, JSON.parse(config));
    assert.deepEqual(retained.serviceEvidence, evidence(retained.config.owner));
    await retained.release();
    await unlink(join(directory, '.pilot-ready.json'));
    await assert.rejects(
      openPilot({ directory, mode: 'resume' }),
      /ready|state/i,
    );
    assert.equal(
      await readFile(join(directory, '.pilot-config.json'), 'utf8'),
      config,
    );
  },
);

test('clean state is private, single-use, and survives a separate process restart', async (t) => {
  const directory = await privateDirectory(t);
  if (process.platform === 'win32') {
    setPrivateFixtureAcl(directory);
  }
  const script = `
      import { openPilot } from './scripts/pilot/ownership.mjs';
      const pilot = await openPilot({ directory: process.argv[1], mode: 'init' });
      await pilot.markReady({
        marker: pilot.config.owner,
        runId: '12345678-1234-1234-1234-123456789abc',
        metabaseId: '123',
      });
      await pilot.markClean({ version: 1, digest: 'sealed' });
      await pilot.release();
    `;
  execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    script,
    directory,
  ]);
  const resumeAndCrash = `
      import assert from 'node:assert/strict';
      import { openPilot } from './scripts/pilot/ownership.mjs';
      const pilot = await openPilot({ directory: process.argv[1], mode: 'resume' });
      assert.deepEqual(pilot.volumeManifest, { version: 1, digest: 'sealed' });
      process.exit(0);
    `;
  execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    resumeAndCrash,
    directory,
  ]);
  await assert.rejects(openPilot({ directory, mode: 'resume' }), /lock/i);
  await unlink(join(directory, '.pilot-ownership.lock'));
  await assert.rejects(openPilot({ directory, mode: 'resume' }), /clean/i);
});

test('uncertain marker cleanup leaves both locks unavailable after owner process exits', async (t) => {
  const directory = await privateDirectory(t);
  if (process.platform === 'win32') setPrivateFixtureAcl(directory);
  const pilotDirectory = join(directory, 'pilot');
  await mkdir(pilotDirectory);
  if (process.platform === 'win32') setPrivateFixtureAcl(pilotDirectory);
  const worktreeLock = join(directory, 'worktree.lock');
  const script = `
    import { acquireRecoveryLock } from ${JSON.stringify(new URL('../../tests/integration/aspire-recovery/recovery-lock.mjs', import.meta.url).href)};
    import { releasePilotLock } from ${JSON.stringify(new URL('./lifecycle.mjs', import.meta.url).href)};
    import { openPilot } from ${JSON.stringify(new URL('./ownership.mjs', import.meta.url).href)};
    const lock = await acquireRecoveryLock(process.argv[1]);
    const pilot = await openPilot({ directory: process.argv[2], mode: 'init' });
    try {
      await releasePilotLock(lock, {
        run: { async cleanup() { throw new Error('marker write uncertain'); } },
        pilot,
        completedNormally: false,
      });
    } catch (error) {
      if (!/worktree lock retained/u.test(error.message)) throw error;
      process.exit(0);
    }
    process.exit(2);
  `;
  execFileSync(
    process.execPath,
    ['--input-type=module', '-e', script, worktreeLock, pilotDirectory],
    { cwd: process.cwd() },
  );

  await assert.rejects(acquireRecoveryLock(worktreeLock), { code: 'EEXIST' });
  await assert.rejects(
    openPilot({ directory: pilotDirectory, mode: 'init' }),
    /lock/i,
  );
  assert.equal((await readFile(worktreeLock)).length, 0);
  assert.equal(
    (await readFile(join(pilotDirectory, '.pilot-ownership.lock'))).length,
    0,
  );
});

test(
  'clean state is refused when missing, malformed, foreign, or linked',
  { skip: unsupported },
  async (t) => {
    const directory = await privateDirectory(t);
    const pilot = await openPilot({ directory, mode: 'init' });
    await pilot.markReady(evidence(pilot.config.owner));
    await assert.rejects(pilot.markClean(null), /manifest/i);
    await pilot.markClean({ version: 1, digest: 'sealed' });
    await assert.rejects(pilot.markClean({ version: 1 }), /clean/i);
    await pilot.release();
    const clean = join(directory, '.pilot-clean.json');
    const contents = await readFile(clean, 'utf8');
    await writeFile(clean, '{bad');
    await assert.rejects(openPilot({ directory, mode: 'resume' }), /clean/i);
    await writeFile(
      clean,
      JSON.stringify({ owner: '0'.repeat(32), manifest: {} }),
    );
    await assert.rejects(openPilot({ directory, mode: 'resume' }), /clean/i);
    await unlink(clean);
    const other = join(pilot.archiveDirectory, 'linked-clean');
    await writeFile(other, contents, { mode: 0o600 });
    await link(other, clean);
    await assert.rejects(openPilot({ directory, mode: 'resume' }), /clean/i);
    await unlink(clean);
    await assert.rejects(openPilot({ directory, mode: 'resume' }), /clean/i);
  },
);
