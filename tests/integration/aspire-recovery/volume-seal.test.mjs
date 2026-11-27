import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  lstatSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertMatchingVolumeSeal,
  captureVolumeSeal,
  hashPilotVolume,
  pilotSealImage,
  requirePilotScannerImage,
  volumeIdentity,
} from './volume-seal.mjs';
import { createRun, releasePilotGuard } from './runtime.mjs';
import { acquireRecoveryLock, releaseRecoveryLock } from './recovery-lock.mjs';
import { releasePilotLock } from '../../../scripts/pilot/lifecycle.mjs';

const volumes = { storage: 's', oltp: 'o', analytics: 'a' };
const key = 'ab'.repeat(32);
const identity = (name) => ({
  Name: name,
  Driver: 'local',
  Scope: 'local',
  CreatedAt: '2026-01-01T00:00:00Z',
  Mountpoint: '/private/' + name,
  Labels: {},
  Options: null,
});
const setup = () => ({
  volumes,
  key,
  guard: 'guard',
  verifyIdentity: identity,
  attachedTo: () => ['guard'],
  hashVolume: async (name, role, volumeIdentity) =>
    createHash('sha256')
      .update(name + role + volumeIdentity)
      .digest('hex'),
});

test('pilot scanner requires its exact pinned image locally', () => {
  let inspected;
  assert.doesNotThrow(() =>
    requirePilotScannerImage((image) => {
      inspected = image;
      return true;
    }),
  );
  assert.equal(inspected, pilotSealImage);
  assert.match(
    inspected,
    /^python:3\.12\.16-slim-bookworm@sha256:[a-f0-9]{64}$/u,
  );
  assert.throws(
    () => requirePilotScannerImage(() => false),
    /must be present locally/u,
  );
});

test('volume identity label order is ordinal and independent of locale and insertion order', () => {
  const labels = { z: '1', A: '2', a: '3', ä: '4' };
  const reverse = Object.fromEntries(Object.entries(labels).reverse());
  const one = volumeIdentity({ ...identity('test'), Labels: labels });
  const two = volumeIdentity({ ...identity('test'), Labels: reverse });
  assert.equal(one, two);
  assert.deepEqual(
    JSON.parse(one)[5].map(([name]) => name),
    ['A', 'a', 'z', 'ä'],
  );
});

test(
  'mountinfo and inode flag handling reject nested binds and unsupported ioctls',
  { skip: process.platform !== 'linux' },
  () => {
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
    const result = spawnSync('python3', ['-I', '-c', code, script], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
  },
);

test(
  'inode flags contribute to the framed volume contents',
  { skip: process.platform !== 'linux' },
  (t) => {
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
    const result = spawnSync('python3', ['-I', '-c', code, script, data], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
  },
);

function scannerHarness({
  inspect = 'owned',
  remove = true,
  attached = ['guard'],
  closeOnKill = true,
} = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  const signals = [];
  const commands = [];
  const uncertain = [];
  let args;
  child.kill = (signal) => {
    signals.push(signal);
    if (closeOnKill) queueMicrotask(() => child.emit('close', null));
    return true;
  };
  const runDocker = (_command, supplied) => {
    commands.push(supplied);
    if (supplied[1] === 'inspect') {
      if (inspect === 'missing') return { status: 1 };
      const scanner = args[args.indexOf('--name') + 1];
      const ownerLabel = args.find((arg) =>
        arg.startsWith('com.mec.pilot-owner='),
      );
      const scannerLabel = args.find((arg) =>
        arg.startsWith('com.mec.pilot-scanner='),
      );
      const labels = Object.fromEntries(
        [ownerLabel, scannerLabel].map((label) => label.split('=')),
      );
      if (inspect === 'foreign') labels['com.mec.pilot-scanner'] = 'foreign';
      return {
        status: 0,
        stdout: JSON.stringify([
          {
            Id: 'c'.repeat(64),
            Name: '/' + scanner,
            Config: { Labels: labels },
            Mounts: [
              {
                Type: 'volume',
                Name: 'synthetic',
                Destination: '/data',
                RW: false,
              },
            ],
          },
        ]),
      };
    }
    return { status: remove ? 0 : 1 };
  };
  const result = hashPilotVolume('synthetic', 'storage', 'identity', key, {
    owner: 'a'.repeat(32),
    guard: 'guard',
    attachedTo: () => attached,
    onScannerUncertain: (error) => uncertain.push(error),
    timeoutMs: 5,
    killGraceMs: 5,
    runDocker,
    spawnProcess: (_command, supplied) => {
      args = supplied;
      return child;
    },
  });
  return { child, result, signals, commands, uncertain, args: () => args };
}

test('scanner timeout removes the identified daemon container and proves detachment', async () => {
  const scanner = scannerHarness();
  await assert.rejects(scanner.result, /timed out/u);
  assert.deepEqual(scanner.signals, ['SIGKILL']);
  assert.equal(scanner.uncertain.length, 0);
  assert.deepEqual(
    scanner.commands.map((command) => command.slice(0, 2)),
    [
      ['container', 'inspect'],
      ['container', 'rm'],
    ],
  );
  assert.deepEqual(scanner.commands[1], [
    'container',
    'rm',
    '--force',
    'c'.repeat(64),
  ]);
  const args = scanner.args();
  assert(args.includes('--pull=never'));
  assert(args.includes('--network=none'));
  assert.match(
    args[args.indexOf('--name') + 1],
    /^mec-pilot-scanner-[a-f0-9]{32}$/u,
  );
  assert(args.includes('com.mec.pilot-owner=' + 'a'.repeat(32)));
  assert(
    args.some((arg) => /^com\.mec\.pilot-scanner=[a-f0-9]{32}$/u.test(arg)),
  );
  assert(!args.some((arg) => arg.includes(key)));
});

test('successful scanner exit returns a digest only after detachment is verified', async () => {
  const scanner = scannerHarness();
  scanner.child.stdout.write(Buffer.from('scanner output'));
  scanner.child.emit('close', 0);
  assert.match(await scanner.result, /^[a-f0-9]{64}$/u);
  assert.deepEqual(scanner.commands, []);
  assert.deepEqual(scanner.uncertain, []);
});

test('failed scanner exit attempts daemon cleanup instead of trusting the client', async () => {
  const scanner = scannerHarness();
  scanner.child.emit('close', 1);
  await assert.rejects(scanner.result, /seal failed/u);
  assert.deepEqual(
    scanner.commands.map((command) => command.slice(0, 2)),
    [
      ['container', 'inspect'],
      ['container', 'rm'],
    ],
  );
  assert.deepEqual(scanner.uncertain, []);
});

test('scanner uncertainty retains the caller guard when cleanup cannot be proven', async () => {
  for (const options of [
    { inspect: 'missing' },
    { inspect: 'foreign' },
    { remove: false },
    { attached: ['guard', 'scanner'] },
    { closeOnKill: false },
  ]) {
    const scanner = scannerHarness(options);
    await assert.rejects(scanner.result, /preserve.*guard.*lock/iu);
    assert.equal(scanner.uncertain.length, 1);
    if (
      options.inspect === 'missing' ||
      options.inspect === 'foreign' ||
      options.closeOnKill === false
    )
      assert(!scanner.commands.some((command) => command[1] === 'rm'));
  }
});

test('scanner names and ownership tokens are unique across scans', async () => {
  const first = scannerHarness();
  const second = scannerHarness();
  await Promise.all([
    assert.rejects(first.result),
    assert.rejects(second.result),
  ]);
  assert.notEqual(
    first.args()[first.args().indexOf('--name') + 1],
    second.args()[second.args().indexOf('--name') + 1],
  );
  assert.notEqual(
    first.args().find((arg) => arg.startsWith('com.mec.pilot-scanner=')),
    second.args().find((arg) => arg.startsWith('com.mec.pilot-scanner=')),
  );
});

test('capture forwards scanner ownership and uncertainty to the caller', async () => {
  const options = setup();
  const owner = 'a'.repeat(32);
  let uncertainty;
  const problem = new Error('scanner cleanup cannot be proven');
  await assert.rejects(
    captureVolumeSeal({
      ...options,
      owner,
      onScannerUncertain: (error) => {
        uncertainty = error;
      },
      hashVolume: async (_name, _role, _identity, _key, scanner) => {
        assert.equal(scanner.owner, owner);
        assert.equal(scanner.guard, options.guard);
        assert.equal(scanner.attachedTo, options.attachedTo);
        scanner.onScannerUncertain(problem);
        throw problem;
      },
    }),
    /scanner cleanup cannot be proven/u,
  );
  assert.equal(uncertainty, problem);
});

test('all volume seals bind content and identity and reject incomplete or changed manifests', async () => {
  const options = setup();
  const original = await captureVolumeSeal(options);
  assert.doesNotThrow(() => assertMatchingVolumeSeal(original, original));
  for (const role of Object.keys(volumes)) {
    const changed = {
      ...original,
      volumes: { ...original.volumes, [role]: '0'.repeat(64) },
    };
    assert.throws(
      () => assertMatchingVolumeSeal(original, changed),
      /mismatch/u,
    );
  }
  assert.throws(
    () => assertMatchingVolumeSeal(original, { version: 1, volumes: {} }),
    /incomplete/u,
  );
  const replaced = await captureVolumeSeal({
    ...options,
    verifyIdentity: (name) => ({ ...identity(name), CreatedAt: 'replacement' }),
  });
  assert.throws(
    () => assertMatchingVolumeSeal(original, replaced),
    /mismatch/u,
  );
});

test('all volumes must exist, be owned and detached before hashing begins', async () => {
  const options = setup();
  let hashes = 0;
  const hashVolume = async () => {
    hashes += 1;
    return 'a'.repeat(64);
  };
  await assert.rejects(
    captureVolumeSeal({
      ...options,
      hashVolume,
      verifyIdentity: (name) => {
        if (name === 'a') throw new Error('missing or foreign volume');
        return identity(name);
      },
    }),
    /missing or foreign/u,
  );
  await assert.rejects(
    captureVolumeSeal({
      ...options,
      hashVolume,
      attachedTo: (name) => (name === 'a' ? ['guard', 'foreign'] : ['guard']),
    }),
    /attached/u,
  );
  assert.equal(hashes, 0);
});

test('read errors, new attachments, and replaced volumes fail closed', async () => {
  const options = setup();
  await assert.rejects(
    captureVolumeSeal({
      ...options,
      hashVolume: async () => {
        throw new Error('read failed');
      },
    }),
    /read failed/u,
  );
  let reads = 0;
  await assert.rejects(
    captureVolumeSeal({
      ...options,
      verifyIdentity: (name) => {
        reads += 1;
        return {
          ...identity(name),
          CreatedAt: reads > 3 ? 'replacement' : 'original',
        };
      },
    }),
    /identity changed/u,
  );
  let checks = 0;
  await assert.rejects(
    captureVolumeSeal({
      ...options,
      attachedTo: () => (++checks > 3 ? ['guard', 'foreign'] : ['guard']),
    }),
    /attached/u,
  );
});

test(
  'read-only traversal includes hidden files, metadata and symlinks without following them',
  { skip: process.platform !== 'linux' },
  (t) => {
    const base = mkdtempSync(join(tmpdir(), 'mec-seal-test-'));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const data = join(base, 'data');
    const outside = join(base, 'outside');
    mkdirSync(data);
    writeFileSync(outside, 'external');
    const script = fileURLToPath(new URL('./volume-seal.py', import.meta.url));
    const scan = () => {
      const result = spawnSync('python3', ['-I', script, data], {
        encoding: null,
      });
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
  },
);

test(
  'read-only traversal includes xattrs and rejects special files',
  { skip: process.platform !== 'linux' },
  (t) => {
    const base = mkdtempSync(join(tmpdir(), 'mec-seal-xattr-'));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const data = join(base, 'data');
    mkdirSync(data);
    const file = join(data, 'file');
    writeFileSync(file, 'synthetic');
    const script = fileURLToPath(new URL('./volume-seal.py', import.meta.url));
    const scan = () =>
      spawnSync('python3', ['-I', script, data], { encoding: null });
    const original = scan();
    assert.equal(original.status, 0);
    const setAttribute = spawnSync(
      'python3',
      [
        '-c',
        'import errno,os,sys\ntry: os.setxattr(sys.argv[1], b\"user.mec-test\", b\"synthetic\")\nexcept OSError as e: sys.exit(77 if e.errno in (errno.ENOTSUP, errno.EOPNOTSUPP) else 1)',
        file,
      ],
      { encoding: 'utf8' },
    );
    if (setAttribute.status === 0) {
      const changed = scan();
      assert.equal(changed.status, 0);
      assert.notDeepEqual(changed.stdout, original.stdout);
    } else {
      assert.equal(setAttribute.status, 77, 'setting synthetic xattr failed');
    }
    const fifo = spawnSync('python3', [
      '-c',
      'import os,sys; os.mkfifo(sys.argv[1])',
      join(data, 'fifo'),
    ]);
    assert.equal(fifo.status, 0);
    assert.notEqual(scan().status, 0);
  },
);

test(
  'Windows Docker hashes owned stopped volumes and detects a changed dataset',
  {
    skip:
      process.platform !== 'win32' ||
      process.env.MEC_PILOT_SEAL_DOCKER_TEST !== '1',
  },
  async (t) => {
    const image =
      'python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64';
    const owner = randomBytes(16).toString('hex');
    const names = Object.fromEntries(
      Object.keys(volumes).map((role) => [
        role,
        `mec-seal-test-${role}-${owner}`,
      ]),
    );
    const created = [];
    let guard;
    let extraAttachment;
    let scannerUncertain;
    const onScannerUncertain = (error) => {
      scannerUncertain = error;
    };
    const docker = (args) =>
      execFileSync('docker', args, {
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    const inspectVolume = (name) =>
      JSON.parse(docker(['volume', 'inspect', name]))[0];
    const attachedTo = (name) =>
      docker([
        'container',
        'ls',
        '-aq',
        '--no-trunc',
        '--filter',
        'volume=' + name,
      ])
        .split(/\r?\n/u)
        .filter(Boolean);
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
      if (scannerUncertain)
        throw new Error(
          'scanner state uncertain; retaining test guard and volumes',
          { cause: scannerUncertain },
        );
      if (extraAttachment) {
        const info = JSON.parse(
          docker(['container', 'inspect', extraAttachment]),
        )[0];
        assert.equal(info.Config.Labels?.['com.mec.seal-test-owner'], owner);
        docker(['container', 'rm', extraAttachment]);
      }
      removeGuard();
      for (const [role, name] of created) {
        verifyIdentity(name, role);
        assert.equal(attachedTo(name).length, 0);
        docker(['volume', 'rm', name]);
      }
    });
    docker(['image', 'inspect', image]);
    for (const [role, name] of Object.entries(names)) {
      const existing = spawnSync('docker', ['volume', 'inspect', name], {
        windowsHide: true,
        stdio: 'ignore',
      });
      assert.notEqual(existing.status, 0, 'test volume unexpectedly exists');
      docker([
        'volume',
        'create',
        '--label',
        'com.mec.seal-test-owner=' + owner,
        '--label',
        'com.mec.seal-test-role=' + role,
        name,
      ]);
      created.push([role, name]);
      verifyIdentity(name, role);
      docker([
        'run',
        '--rm',
        '--pull=never',
        '--network=none',
        '--read-only',
        '--log-driver=none',
        '--mount',
        `type=volume,src=${name},dst=/data,volume-nocopy`,
        '--entrypoint',
        'python',
        image,
        '-c',
        "import os; open('/data/.synthetic','wb').write(b'first'); os.symlink('/etc','/data/link')",
      ]);
    }
    const makeGuard = () => {
      guard = docker([
        'container',
        'create',
        '--pull=never',
        '--label',
        'com.mec.seal-test-owner=' + owner,
        '--label',
        'com.mec.pilot-guard=' + owner,
        ...Object.entries(names).flatMap(([role, name]) => [
          '--mount',
          `type=volume,src=${name},dst=/guard/${role},volume-nocopy,readonly`,
        ]),
        image,
      ]);
      assert.match(guard, /^[a-f0-9]{64}$/u);
    };
    makeGuard();
    extraAttachment = docker([
      'container',
      'create',
      '--pull=never',
      '--label',
      'com.mec.seal-test-owner=' + owner,
      '--mount',
      `type=volume,src=${names.storage},dst=/data,volume-nocopy,readonly`,
      image,
    ]);
    assert.throws(
      () =>
        releasePilotGuard({
          guard,
          guardToken: owner,
          pilotVolumes: names,
          writable: false,
          inspectGuard: (id) =>
            JSON.parse(docker(['container', 'inspect', id]))[0],
          verifyVolume: verifyIdentity,
          attachedTo,
          remove: (id) => docker(['container', 'rm', id]),
        }),
      /another container/u,
    );
    assert.equal(
      JSON.parse(docker(['container', 'inspect', guard]))[0].Id,
      guard,
    );
    docker(['container', 'rm', extraAttachment]);
    extraAttachment = undefined;
    const first = await captureVolumeSeal({
      volumes: names,
      verifyIdentity,
      attachedTo,
      guard,
      key,
      owner,
      onScannerUncertain,
    });
    removeGuard();
    docker([
      'run',
      '--rm',
      '--pull=never',
      '--network=none',
      '--read-only',
      '--log-driver=none',
      '--mount',
      `type=volume,src=${names.storage},dst=/data,volume-nocopy`,
      '--entrypoint',
      'python',
      image,
      '-c',
      "open('/data/.synthetic','wb').write(b'other')",
    ]);
    makeGuard();
    const second = await captureVolumeSeal({
      volumes: names,
      verifyIdentity,
      attachedTo,
      guard,
      key,
      owner,
      onScannerUncertain,
    });
    assert.throws(() => assertMatchingVolumeSeal(first, second), /mismatch/u);
  },
);

test(
  'production cleanup retains real guard and both locks when attachment proof fails',
  {
    skip:
      process.platform !== 'win32' ||
      process.env.MEC_PILOT_SEAL_DOCKER_TEST !== '1',
  },
  async (t) => {
    const owner = randomBytes(16).toString('hex');
    const secret = randomBytes(32).toString('hex');
    const pilot = {
      owner,
      fresh: true,
      adminPassword: secret,
      customerHmacKey: secret,
      appSecret: secret,
      mockWriter: secret,
      mockReader: secret,
    };
    const names = {
      storage: 'mec-rustfs-pilot-' + owner,
      oltp: 'mec-postgres-pilot-' + owner,
      analytics: 'mec-analytics-pilot-' + owner,
    };
    const directory = mkdtempSync(join(tmpdir(), 'mec-guard-lock-test-'));
    const recoveryPath = join(directory, 'recovery.lock');
    const pilotPath = join(directory, 'pilot.lock');
    const recoveryLock = await acquireRecoveryLock(recoveryPath);
    const pilotLock = await acquireRecoveryLock(pilotPath);
    let guard;
    let failAttachmentQuery = false;
    let failAfterRemoval = false;
    let removed = false;
    const realDocker = (args) =>
      execFileSync('docker', args, {
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    const docker = (args) => {
      if (
        args[0] === 'container' &&
        args[1] === 'ls' &&
        args.some((arg) => arg.startsWith('volume=')) &&
        (failAttachmentQuery || (failAfterRemoval && removed))
      )
        throw new Error('synthetic attachment query failure');
      const output = realDocker(args);
      if (
        args[0] === 'container' &&
        args[1] === 'create' &&
        args.some((arg) => arg.startsWith('com.mec.pilot-guard='))
      )
        guard = output;
      if (args[0] === 'container' && args[1] === 'rm' && args[2] === guard)
        removed = true;
      return output;
    };
    t.after(async () => {
      if (guard && !removed) {
        const info = JSON.parse(realDocker(['container', 'inspect', guard]))[0];
        assert.equal(info.Id, guard);
        assert(info.Config.Labels?.['com.mec.pilot-guard']);
        realDocker(['container', 'rm', guard]);
      }
      for (const [role, name] of Object.entries(names)) {
        const inspected = spawnSync('docker', ['volume', 'inspect', name], {
          encoding: 'utf8',
          windowsHide: true,
        });
        if (inspected.status !== 0) continue;
        const volume = JSON.parse(inspected.stdout)[0];
        assert.equal(volume.Labels?.['com.mec.pilot-owner'], owner);
        assert.equal(volume.Labels?.['com.mec.pilot-role'], role);
        realDocker(['volume', 'rm', name]);
      }
      await pilotLock.handle.close().catch(() => {});
      rmSync(directory, { recursive: true, force: true });
    });
    const run = createRun({
      pilot,
      commandDocker: docker,
      commandExecute: (bin, args, options) =>
        bin === 'aspire'
          ? { status: 1, stdout: '', stderr: 'No AppHost is currently running' }
          : spawnSync(bin, args, {
              ...options,
              encoding: 'utf8',
              windowsHide: true,
            }),
      commandResult: () => '[]',
      commandAspire: () => {
        throw new Error('synthetic missing Aspire', {
          cause: { code: 'ENOENT' },
        });
      },
    });
    await assert.rejects(run.start(), /synthetic missing Aspire/u);
    assert.match(guard, /^[a-f0-9]{64}$/u);
    failAttachmentQuery = true;
    await assert.rejects(
      releasePilotLock(recoveryLock, {
        run,
        pilot: { release: () => releaseRecoveryLock(pilotLock) },
        completedNormally: false,
      }),
      /worktree lock retained/u,
    );
    assert(lstatSync(recoveryPath).isFile());
    assert(lstatSync(pilotPath).isFile());
    assert.equal(
      JSON.parse(realDocker(['container', 'inspect', guard]))[0].Id,
      guard,
    );
    for (const name of Object.values(names)) {
      const attached = realDocker([
        'container',
        'ls',
        '-aq',
        '--no-trunc',
        '--filter',
        'volume=' + name,
      ])
        .split(/\r?\n/u)
        .filter(Boolean);
      assert.deepEqual(attached, [guard]);
    }
    failAttachmentQuery = false;
    failAfterRemoval = true;
    await run.cleanup();
    assert.equal(removed, true);
    await releaseRecoveryLock(pilotLock);
  },
);
