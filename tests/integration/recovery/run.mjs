import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };

const cli = fileURLToPath(
  new URL('../../../scripts/recovery/cli.mjs', import.meta.url),
);
const folder = await mkdtemp(join(tmpdir(), 'mec-g3-recovery-'));
const archive = join(folder, 'fixture.json');
const corrupt = join(folder, 'corrupt.json');

function cleanupInterruptedRun(owner) {
  const listed = spawnSync(
    'docker',
    ['ps', '-aq', '--filter', 'label=mec.g3.recovery-test=' + owner],
    { encoding: 'utf8', timeout: 15000, windowsHide: true },
  );
  assert.equal(
    listed.status,
    0,
    'could not list containers from interrupted recovery fixture ' + owner,
  );
  for (const id of listed.stdout.trim().split(/\s+/).filter(Boolean)) {
    assert.match(id, /^[0-9a-f]{12,64}$/u);
    const inspected = spawnSync(
      'docker',
      [
        'container',
        'inspect',
        '--format',
        '{{.Name}} {{index .Config.Labels "mec.g3.recovery-test"}}',
        id,
      ],
      { encoding: 'utf8', timeout: 15000, windowsHide: true },
    );
    assert.equal(inspected.status, 0);
    const [name, label] = inspected.stdout.trim().split(' ');
    assert.match(name, /^\/mec-g3-recovery-[0-9a-f]{32}-\d+$/u);
    assert.equal(
      label,
      owner,
      'refusing recovery fixture cleanup with a foreign label',
    );
    const removed = spawnSync('docker', ['rm', '-f', '-v', id], {
      timeout: 30000,
      windowsHide: true,
    });
    assert.equal(
      removed.status,
      0,
      'could not remove interrupted recovery fixture ' + id,
    );
  }
}

function run(args, expected, marker) {
  const owner = randomBytes(16).toString('hex');
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    timeout: 150000,
    windowsHide: true,
    env: { ...process.env, MEC_G3_RECOVERY_TEST_OWNER: owner },
  });
  if (result.error || !result.stdout?.includes('CLEANUP PASS'))
    cleanupInterruptedRun(owner);
  if (result.error) throw result.error;
  assert.equal(result.status, expected, result.stderr);
  assert.match(result.stdout + result.stderr, marker);
  assert.match(result.stdout, /CLEANUP PASS/);
  console.log((expected === 0 ? result.stdout : result.stderr).trim());
}

function exerciseInterruptedCleanup() {
  const owner = randomBytes(16).toString('hex');
  const runId = randomBytes(16).toString('hex');
  const localImage = pins.images.postgres;
  const made = spawnSync(
    'docker',
    [
      'create',
      '--platform',
      localImage.platform,
      '--name',
      'mec-g3-recovery-' + runId + '-1',
      '--label',
      'mec.g3.recovery=' + runId,
      '--label',
      'mec.g3.recovery-test=' + owner,
      localImage.repository + '@' + localImage.digest,
    ],
    { encoding: 'utf8', timeout: 30000, windowsHide: true },
  );
  assert.equal(made.status, 0, 'could not create interrupted cleanup fixture');
  const id = made.stdout.trim();
  assert.match(id, /^[0-9a-f]{64}$/u);
  cleanupInterruptedRun(owner);
  const gone = spawnSync('docker', ['container', 'inspect', id], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.notEqual(gone.status, 0);
  assert.match(gone.stderr, /no such (container|object)/i);
  console.log(
    'PASS recovery supervision: removed the labelled container from the interrupted-run fixture',
  );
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
  exerciseInterruptedCleanup();
  console.log(
    'PASS SC-T07: independent backup and restore processes, two fresh targets, corruption and unsafe resets refused',
  );
} finally {
  await rm(corrupt, { force: true });
  await rm(archive, { force: true });
  await rmdir(folder);
}
