import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertMatchingVolumeSeal, captureVolumeSeal, hashPilotVolume, pilotSealImage, requirePilotScannerImage, volumeIdentity } from './volume-seal.mjs';

const volumes = { storage: 's', oltp: 'o', analytics: 'a' };
const key = 'ab'.repeat(32);
const identity = (name) => ({ Name: name, Driver: 'local', Scope: 'local', CreatedAt: '2026-01-01T00:00:00Z', Mountpoint: '/private/' + name, Labels: {}, Options: null });
const setup = () => ({
  volumes, key, guard: 'guard',
  verifyIdentity: identity,
  attachedTo: () => ['guard'],
  hashVolume: async (name, role, volumeIdentity) => createHash('sha256').update(name + role + volumeIdentity).digest('hex'),
});

test('pilot scanner requires its exact pinned image locally', () => {
  let inspected;
  assert.doesNotThrow(() => requirePilotScannerImage((image) => {
    inspected = image;
    return true;
  }));
  assert.equal(inspected, pilotSealImage);
  assert.match(inspected, /^python:3\.12\.16-slim-bookworm@sha256:[a-f0-9]{64}$/u);
  assert.throws(() => requirePilotScannerImage(() => false), /must be present locally/u);
});

test('volume identity label order is ordinal and independent of locale and insertion order', () => {
  const labels = { z: '1', A: '2', a: '3', 'ä': '4' };
  const reverse = Object.fromEntries(Object.entries(labels).reverse());
  const one = volumeIdentity({ ...identity('test'), Labels: labels });
  const two = volumeIdentity({ ...identity('test'), Labels: reverse });
  assert.equal(one, two);
  assert.deepEqual(JSON.parse(one)[5].map(([name]) => name), ['A', 'a', 'z', 'ä']);
});

test('mountinfo and inode flag handling reject nested binds and unsupported ioctls', { skip: process.platform !== 'linux' }, () => {
  const script = fileURLToPath(new URL('./volume-seal.py', import.meta.url));
  const code = `
import fcntl, runpy, struct, sys
from unittest.mock import patch
m = runpy.run_path(sys.argv[1], run_name='seal_test')
check = m['assert_no_nested_mounts']
base = b'1 0 8:1 / /data rw - ext4 /dev/a rw\\n'
check(b'/data', [base, b'2 1 8:1 / /database rw - ext4 /dev/a rw\\n'])
for child in (b'/data/nested', b'/data/dir\\\\040with\\\\040space'):
    try:
        check(b'/data', [base, b'2 1 8:1 / ' + child + b' rw - ext4 /dev/a rw\\n'])
    except RuntimeError:
        pass
    else:
        raise AssertionError('nested bind mount accepted')
try:
    check(b'/data', [b'malformed'])
except RuntimeError:
    pass
else:
    raise AssertionError('malformed mountinfo accepted')
def fake(fd, op, value, mutate):
    struct.pack_into('=I', value, 0, 0x40)
    return 0
with patch.object(fcntl, 'ioctl', side_effect=fake):
    assert m['inode_flags'](1) == 0x40
with patch.object(fcntl, 'ioctl', side_effect=OSError('unsupported')):
    try:
        m['inode_flags'](1)
    except OSError:
        pass
    else:
        raise AssertionError('unsupported inode flags accepted')
`;
  const result = spawnSync('python3', ['-I', '-c', code, script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('inode flags contribute to the framed volume contents', { skip: process.platform !== 'linux' }, (t) => {
  const base = mkdtempSync(join(tmpdir(), 'mec-seal-flags-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const data = join(base, 'data');
  mkdirSync(data);
  writeFileSync(join(data, 'file'), 'synthetic');
  const script = fileURLToPath(new URL('./volume-seal.py', import.meta.url));
  const code = `
import io, os, runpy, sys
m = runpy.run_path(sys.argv[1], run_name='seal_test')
visit = m['visit']
g = visit.__globals__
parent, name = os.path.split(os.fsencode(sys.argv[2]))
root = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
try:
    values = []
    for flags in (0, 0x40):
        g['out'] = io.BytesIO()
        g['inode_flags'] = lambda fd: flags
        visit(root, name, b'.', {})
        values.append(g['out'].getvalue())
    assert values[0] != values[1], 'inode flags were not sealed'
finally:
    os.close(root)
`;
  const result = spawnSync('python3', ['-I', '-c', code, script, data], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('scanner timeout terminates the Docker client and rejects without disclosing the key', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  const signals = [];
  child.kill = (signal) => {
    signals.push(signal);
    queueMicrotask(() => child.emit('close', null));
    return true;
  };
  let args;
  const result = hashPilotVolume('synthetic', 'storage', 'identity', key, {
    timeoutMs: 5,
    killGraceMs: 5,
    spawnProcess: (_command, supplied) => { args = supplied; return child; },
  });
  await assert.rejects(result, /timed out/u);
  assert.deepEqual(signals, ['SIGTERM']);
  assert(args.includes('--pull=never'));
  assert(args.includes('--network=none'));
  assert(!args.some((arg) => arg.includes(key)));
});

test('all volume seals bind content and identity and reject incomplete or changed manifests', async () => {
  const options = setup();
  const original = await captureVolumeSeal(options);
  assert.doesNotThrow(() => assertMatchingVolumeSeal(original, original));
  for (const role of Object.keys(volumes)) {
    const changed = { ...original, volumes: { ...original.volumes, [role]: '0'.repeat(64) } };
    assert.throws(() => assertMatchingVolumeSeal(original, changed), /mismatch/u);
  }
  assert.throws(() => assertMatchingVolumeSeal(original, { version: 1, volumes: {} }), /incomplete/u);
  const replaced = await captureVolumeSeal({ ...options, verifyIdentity: (name) => ({ ...identity(name), CreatedAt: 'replacement' }) });
  assert.throws(() => assertMatchingVolumeSeal(original, replaced), /mismatch/u);
});

test('all volumes must exist, be owned and detached before hashing begins', async () => {
  const options = setup();
  let hashes = 0;
  const hashVolume = async () => { hashes += 1; return 'a'.repeat(64); };
  await assert.rejects(captureVolumeSeal({ ...options, hashVolume, verifyIdentity: (name) => {
    if (name === 'a') throw new Error('missing or foreign volume');
    return identity(name);
  } }), /missing or foreign/u);
  await assert.rejects(captureVolumeSeal({ ...options, hashVolume, attachedTo: (name) => name === 'a' ? ['guard', 'foreign'] : ['guard'] }), /attached/u);
  assert.equal(hashes, 0);
});

test('read errors, new attachments, and replaced volumes fail closed', async () => {
  const options = setup();
  await assert.rejects(captureVolumeSeal({ ...options, hashVolume: async () => { throw new Error('read failed'); } }), /read failed/u);
  let reads = 0;
  await assert.rejects(captureVolumeSeal({ ...options, verifyIdentity: (name) => {
    reads += 1;
    return { ...identity(name), CreatedAt: reads > 3 ? 'replacement' : 'original' };
  } }), /identity changed/u);
  let checks = 0;
  await assert.rejects(captureVolumeSeal({ ...options, attachedTo: () => ++checks > 3 ? ['guard', 'foreign'] : ['guard'] }), /attached/u);
});

test('read-only traversal includes hidden files, metadata and symlinks without following them', { skip: process.platform !== 'linux' }, (t) => {
  const base = mkdtempSync(join(tmpdir(), 'mec-seal-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const data = join(base, 'data');
  const outside = join(base, 'outside');
  mkdirSync(data);
  writeFileSync(outside, 'external');
  const script = fileURLToPath(new URL('./volume-seal.py', import.meta.url));
  const scan = () => {
    const result = spawnSync('python3', ['-I', script, data], { encoding: null });
    assert.equal(result.status, 0, 'traversal failed');
    return createHash('sha256').update(result.stdout).digest('hex');
  };
  const empty = scan();
  writeFileSync(join(data, '.hidden\nname'), 'one');
  symlinkSync(outside, join(data, 'link'));
  const initial = scan();
  assert.notEqual(initial, empty);
  writeFileSync(outside, 'changed outside');
  assert.equal(scan(), initial);
  writeFileSync(join(data, '.hidden\nname'), 'two');
  const changed = scan();
  assert.notEqual(changed, initial);
  chmodSync(join(data, '.hidden\nname'), 0o700);
  assert.notEqual(scan(), changed);
});

test('read-only traversal includes xattrs and rejects special files', { skip: process.platform !== 'linux' }, (t) => {
  const base = mkdtempSync(join(tmpdir(), 'mec-seal-xattr-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const data = join(base, 'data');
  mkdirSync(data);
  const file = join(data, 'file');
  writeFileSync(file, 'synthetic');
  const script = fileURLToPath(new URL('./volume-seal.py', import.meta.url));
  const scan = () => spawnSync('python3', ['-I', script, data], { encoding: null });
  const original = scan();
  assert.equal(original.status, 0);
  const setAttribute = spawnSync('python3', ['-c',
    'import errno,os,sys\ntry: os.setxattr(sys.argv[1], b\"user.mec-test\", b\"synthetic\")\nexcept OSError as e: sys.exit(77 if e.errno in (errno.ENOTSUP, errno.EOPNOTSUPP) else 1)',
    file], { encoding: 'utf8' });
  if (setAttribute.status === 0) {
    const changed = scan();
    assert.equal(changed.status, 0);
    assert.notDeepEqual(changed.stdout, original.stdout);
  } else {
    assert.equal(setAttribute.status, 77, 'setting synthetic xattr failed');
  }
  const fifo = spawnSync('python3', ['-c', 'import os,sys; os.mkfifo(sys.argv[1])', join(data, 'fifo')]);
  assert.equal(fifo.status, 0);
  assert.notEqual(scan().status, 0);
});

test('Windows Docker hashes owned stopped volumes and detects a changed dataset', {
  skip: process.platform !== 'win32' || process.env.MEC_PILOT_SEAL_DOCKER_TEST !== '1',
}, async (t) => {
  const image = 'python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64';
  const owner = randomBytes(16).toString('hex');
  const names = Object.fromEntries(Object.keys(volumes).map((role) => [role, `mec-seal-test-${role}-${owner}`]));
  const created = [];
  let guard;
  const docker = (args) => execFileSync('docker', args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const inspectVolume = (name) => JSON.parse(docker(['volume', 'inspect', name]))[0];
  const attachedTo = (name) => docker(['container', 'ls', '-aq', '--no-trunc', '--filter', 'volume=' + name]).split(/\r?\n/u).filter(Boolean);
  const verifyIdentity = (name, role) => {
    const volume = inspectVolume(name);
    assert.equal(volume.Name, name);
    assert.equal(volume.Driver, 'local');
    assert.equal(volume.Labels?.['com.mec.seal-test-owner'], owner);
    assert.equal(volume.Labels?.['com.mec.seal-test-role'], role);
    return volume;
  };
  const removeGuard = () => {
    if (!guard) return;
    const info = JSON.parse(docker(['container', 'inspect', guard]))[0];
    assert.equal(info.Config.Labels?.['com.mec.seal-test-owner'], owner);
    docker(['container', 'rm', guard]);
    guard = undefined;
  };
  t.after(() => {
    removeGuard();
    for (const [role, name] of created) {
      verifyIdentity(name, role);
      assert.equal(attachedTo(name).length, 0);
      docker(['volume', 'rm', name]);
    }
  });
  docker(['image', 'inspect', image]);
  for (const [role, name] of Object.entries(names)) {
    const existing = spawnSync('docker', ['volume', 'inspect', name], { windowsHide: true, stdio: 'ignore' });
    assert.notEqual(existing.status, 0, 'test volume unexpectedly exists');
    docker(['volume', 'create', '--label', 'com.mec.seal-test-owner=' + owner, '--label', 'com.mec.seal-test-role=' + role, name]);
    created.push([role, name]);
    verifyIdentity(name, role);
    docker(['run', '--rm', '--pull=never', '--network=none', '--read-only', '--log-driver=none',
      '--mount', `type=volume,src=${name},dst=/data,volume-nocopy`,
      '--entrypoint', 'python', image, '-c',
      "import os; open('/data/.synthetic','wb').write(b'first'); os.symlink('/etc','/data/link')"]);
  }
  const makeGuard = () => {
    guard = docker(['container', 'create', '--pull=never', '--label', 'com.mec.seal-test-owner=' + owner,
      ...Object.entries(names).flatMap(([role, name]) => ['--mount', `type=volume,src=${name},dst=/guard/${role},volume-nocopy,readonly`]),
      image]);
    assert.match(guard, /^[a-f0-9]{64}$/u);
  };
  makeGuard();
  const first = await captureVolumeSeal({ volumes: names, verifyIdentity, attachedTo, guard, key });
  removeGuard();
  docker(['run', '--rm', '--pull=never', '--network=none', '--read-only', '--log-driver=none',
    '--mount', `type=volume,src=${names.storage},dst=/data,volume-nocopy`,
    '--entrypoint', 'python', image, '-c', "open('/data/.synthetic','wb').write(b'other')"]);
  makeGuard();
  const second = await captureVolumeSeal({ volumes: names, verifyIdentity, attachedTo, guard, key });
  assert.throws(() => assertMatchingVolumeSeal(first, second), /mismatch/u);
});
