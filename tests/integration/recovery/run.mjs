import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(
  new URL('../../../scripts/recovery/cli.mjs', import.meta.url),
);
const folder = await mkdtemp(join(tmpdir(), 'mec-g3-recovery-'));
const archive = join(folder, 'fixture.json');
const corrupt = join(folder, 'corrupt.json');

function run(args, expected, marker) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    timeout: 150000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expected, result.stderr);
  assert.match(result.stdout + result.stderr, marker);
  assert.match(result.stdout, /CLEANUP PASS/);
  console.log((expected === 0 ? result.stdout : result.stderr).trim());
}

try {
  run(['backup', '--archive', archive], 1, /explicit --fixture/);
  run(['backup', '--fixture', '--archive', archive], 0, /PASS backup/);
  // This subprocess has already removed its own source containers.
  const first = await readFile(archive, 'utf8');
  const changed = JSON.parse(first);
  changed.payloads.object = Buffer.from('corrupt').toString('base64');
  await writeFile(corrupt, JSON.stringify(changed), {
    flag: 'wx',
    mode: 0o600,
  });
  run(
    ['restore', '--fixture', '--archive', corrupt],
    1,
    /object checksum mismatch/,
  );
  run(['restore', '--fixture', '--archive', archive], 0, /PASS restore/);
  run(['restore', '--fixture', '--archive', archive], 0, /PASS restore/);
  assert.equal(
    await readFile(archive, 'utf8'),
    first,
    'restore modified the source archive',
  );
  const target = 'synthetic-recovery-target';
  for (const flags of [
    [],
    ['--env', 'dev', '--target', target, '--confirm', target],
    ['--env', 'test', '--target', 'postgres', '--confirm', 'postgres'],
    ['--env', 'test', '--target', target, '--confirm', 'wrong'],
  ])
    run(['reset', '--fixture', ...flags], 1, /refusing reset/);
  run(
    [
      'reset',
      '--fixture',
      '--env',
      'test',
      '--target',
      target,
      '--confirm',
      target,
    ],
    0,
    /PASS reset/,
  );
  console.log(
    'PASS SC-T07: independent backup and restore processes, two fresh targets, corruption and unsafe resets refused',
  );
} finally {
  await rm(corrupt, { force: true });
  await rm(archive, { force: true });
  await rmdir(folder);
}
