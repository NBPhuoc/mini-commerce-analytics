import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertPrivateAccess } from '../../../scripts/pilot/private-access.mjs';
import { setPrivateFixtureAcl } from './windows-private-fixture.mjs';

async function fixture(t) {
  const path = await mkdtemp(join(tmpdir(), 'pilot-private-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('unsupported platforms fail closed', async (t) => {
  const path = await fixture(t);
  await assert.rejects(
    assertPrivateAccess(path, { kind: 'directory', platform: 'unsupported' }),
    /unsupported/,
  );
});

test(
  'Linux rejects broad permissions and symlinks without repairing them',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const path = await fixture(t);
    const file = join(path, 'archive');
    await writeFile(file, 'synthetic', { mode: 0o600 });
    const hardlink = join(path, 'hardlink');
    await link(file, hardlink);
    await assert.rejects(
      assertPrivateAccess(file, { kind: 'file' }),
      /number of links/,
    );
    await unlink(hardlink);
    await assertPrivateAccess(path, { kind: 'directory' });
    await assertPrivateAccess(file, { kind: 'file' });
    await chmod(file, 0o644);
    await assert.rejects(
      assertPrivateAccess(file, { kind: 'file' }),
      /private/,
    );
    await chmod(path, 0o755);
    await assert.rejects(
      assertPrivateAccess(path, { kind: 'directory' }),
      /private/,
    );
    await chmod(path, 0o700);
    const symlinkPath = join(path, 'link');
    await symlink(file, symlinkPath);
    await assert.rejects(
      assertPrivateAccess(symlinkPath, { kind: 'file' }),
      /type/,
    );
  },
);

test(
  'Windows refuses inherited and explicit foreign access without changing ACLs',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const path = await fixture(t);
    const sid = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
      ],
      { encoding: 'utf8' },
    ).trim();
    const icacls = (...args) =>
      execFileSync('icacls.exe', args, { encoding: 'utf8' });
    icacls(path, '/setowner', `*${sid}`);
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            'scripts/pilot/run.mjs',
            '--isolated-pilot',
            '--pilot-directory',
            path,
            '--init',
          ],
          { stdio: 'pipe' },
        ),
      /private Windows archive ACL/,
    );
    assert.deepEqual(await readdir(path), []);
    icacls(path, '/inheritance:r', '/grant:r', `*${sid}:(CI)F`);
    await assert.rejects(
      assertPrivateAccess(path, { kind: 'directory', protectedAcl: true }),
      /ACL/,
    );
    icacls(path, '/grant', '*S-1-1-0:(OI)(CI)R');
    icacls(
      path,
      '/inheritance:r',
      '/grant:r',
      `*${sid}:(OI)(CI)F`,
      '*S-1-5-18:(OI)(CI)F',
    );
    await assert.rejects(
      assertPrivateAccess(path, { kind: 'directory', protectedAcl: true }),
      /untrusted ACE/,
    );
    setPrivateFixtureAcl(path);
    await assertPrivateAccess(path, { kind: 'directory', protectedAcl: true });
    const child = join(path, 'child');
    await mkdir(child);
    const file = join(child, 'archive');
    await writeFile(file, 'synthetic');
    await assertPrivateAccess(child, { kind: 'directory' });
    await assertPrivateAccess(file, { kind: 'file' });
    icacls(path, '/grant', '*S-1-1-0:(OI)(CI)R');
    const before = icacls(path);
    await assert.rejects(
      assertPrivateAccess(path, { kind: 'directory', protectedAcl: true }),
      /ACL/,
    );
    assert.equal(icacls(path), before);
    await assert.rejects(
      assertPrivateAccess(child, { kind: 'directory' }),
      /ACL/,
    );
    await assert.rejects(assertPrivateAccess(file, { kind: 'file' }), /ACL/);
  },
);
