import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const pilotSealImage =
  'python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64';
const program = readFileSync(
  new URL('./volume-seal.py', import.meta.url),
  'utf8',
);
const roles = ['storage', 'oltp', 'analytics'];

export function requirePilotScannerImage(inspect) {
  assert(
    inspect(pilotSealImage),
    'Pinned Python 3.12.16 scanner image must be present locally; pilot startup cannot continue',
  );
}

export function assertVolumeSeal(manifest) {
  assert(
    manifest && typeof manifest === 'object' && !Array.isArray(manifest),
    'invalid pilot volume seal',
  );
  assert.deepEqual(Object.keys(manifest).sort(), ['version', 'volumes']);
  assert.equal(manifest.version, 1, 'unsupported pilot volume seal');
  assert(
    manifest.volumes &&
      typeof manifest.volumes === 'object' &&
      !Array.isArray(manifest.volumes),
    'invalid pilot volume seal',
  );
  assert.deepEqual(
    Object.keys(manifest.volumes).sort(),
    [...roles].sort(),
    'incomplete pilot volume seal',
  );
  for (const role of roles)
    assert(
      typeof manifest.volumes[role] === 'string' &&
        /^[a-f0-9]{64}$/u.test(manifest.volumes[role]),
      'invalid pilot volume digest',
    );
}

export function assertMatchingVolumeSeal(expected, actual) {
  assertVolumeSeal(expected);
  assertVolumeSeal(actual);
  for (const role of roles)
    assert(
      timingSafeEqual(
        Buffer.from(expected.volumes[role], 'hex'),
        Buffer.from(actual.volumes[role], 'hex'),
      ),
      'pilot volume seal mismatch; preserve all volumes for forensic recovery',
    );
}

export function volumeIdentity(volume) {
  assert(
    typeof volume.CreatedAt === 'string' && volume.CreatedAt.length > 0,
    'missing volume creation identity',
  );
  assert(
    typeof volume.Mountpoint === 'string' && volume.Mountpoint.length > 0,
    'missing volume mount identity',
  );
  assert(
    typeof volume.Scope === 'string' && volume.Scope.length > 0,
    'missing volume scope',
  );
  return JSON.stringify([
    volume.Name,
    volume.CreatedAt,
    volume.Driver,
    volume.Scope,
    volume.Options ?? null,
    Object.entries(volume.Labels ?? {}).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    ),
    volume.Mountpoint,
  ]);
}

function removeScanner({
  name,
  role,
  scannerName,
  scannerToken,
  owner,
  guard,
  attachedTo,
  runDocker,
}) {
  const options = { encoding: 'utf8', windowsHide: true, timeout: 10000 };
  const inspected = runDocker(
    'docker',
    ['container', 'inspect', scannerName],
    options,
  );
  assert.equal(
    inspected.status,
    0,
    'scanner creation or identity cannot be proven',
  );
  const containers = JSON.parse(inspected.stdout);
  assert(
    Array.isArray(containers) && containers.length === 1,
    'invalid scanner inspection',
  );
  const container = containers[0];
  assert(/^[a-f0-9]{64}$/u.test(container.Id), 'invalid scanner ID');
  assert.equal(container.Name, '/' + scannerName);
  assert.equal(container.Config?.Labels?.['com.mec.pilot-owner'], owner);
  assert.equal(
    container.Config?.Labels?.['com.mec.pilot-scanner'],
    scannerToken,
  );
  assert(
    container.Mounts?.some(
      (mount) =>
        mount.Type === 'volume' &&
        mount.Name === name &&
        mount.Destination === '/data' &&
        mount.RW === false,
    ),
    'scanner volume mount cannot be proven',
  );
  const removed = runDocker(
    'docker',
    ['container', 'rm', '--force', container.Id],
    options,
  );
  assert.equal(removed.status, 0, 'scanner daemon removal failed');
  assert.deepEqual(
    attachedTo(name),
    [guard],
    `pilot ${role} volume remains attached`,
  );
}

export function hashPilotVolume(
  name,
  role,
  identity,
  key,
  {
    owner,
    guard,
    attachedTo,
    onScannerUncertain,
    spawnProcess = spawn,
    runDocker = spawnSync,
    timeoutMs = 30 * 60 * 1000,
    killGraceMs = 5000,
  } = {},
) {
  assert(/^[a-f0-9]{32}$/u.test(owner), 'invalid pilot scanner owner');
  assert(
    typeof guard === 'string' && guard.length > 0,
    'missing pilot scanner guard',
  );
  assert(
    typeof attachedTo === 'function' &&
      typeof onScannerUncertain === 'function',
    'missing scanner cleanup contract',
  );
  const scannerName = 'mec-pilot-scanner-' + randomBytes(16).toString('hex');
  const scannerToken = randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    const digest = createHmac('sha256', Buffer.from(key, 'hex'));
    digest.update('mec-pilot-volume-seal-v1\0' + role + '\0' + identity + '\0');
    const child = spawnProcess(
      'docker',
      [
        'run',
        '--rm',
        '--pull=never',
        '--network=none',
        '--read-only',
        '--name',
        scannerName,
        '--label',
        'com.mec.pilot-owner=' + owner,
        '--label',
        'com.mec.pilot-scanner=' + scannerToken,
        '--log-driver=none',
        '--cap-add=SYS_ADMIN',
        '--security-opt=no-new-privileges',
        '--mount',
        `type=volume,src=${name},dst=/data,volume-nocopy,readonly`,
        '--entrypoint',
        'python',
        pilotSealImage,
        '-I',
        '-c',
        program,
        '/data',
      ],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
    let failed = false;
    let timedOut = false;
    let settled = false;
    let killTimer;
    const fail = (clientClosed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      const reason = timedOut
        ? 'pilot volume scanner timed out'
        : 'pilot volume read-only seal failed';
      try {
        assert(
          clientClosed,
          'scanner client did not terminate; daemon creation may still be pending',
        );
        removeScanner({
          name,
          role,
          scannerName,
          scannerToken,
          owner,
          guard,
          attachedTo,
          runDocker,
        });
      } catch (cause) {
        const error = new Error(
          reason +
            '; scanner cleanup cannot be proven; preserve all volumes, guard and locks for forensic recovery',
          { cause },
        );
        try {
          onScannerUncertain(error);
        } catch (callbackError) {
          reject(
            new AggregateError(
              [error, callbackError],
              'scanner uncertainty could not be recorded; preserve all volumes, guard and locks',
            ),
          );
          return;
        }
        reject(error);
        return;
      }
      reject(
        new Error(
          reason +
            '; scanner removed and volume detached; preserve all volumes for forensic recovery',
        ),
      );
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTimer = setTimeout(() => fail(false), killGraceMs);
      try {
        child.kill('SIGKILL');
      } catch {
        /* The grace timer retains the guard and locks. */
      }
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (!timedOut) digest.update(chunk);
    });
    child.stdout.on('error', () => {
      failed = true;
    });
    child.on('error', () => {
      failed = true;
    });
    child.on('close', (code) => {
      if (settled) return;
      if (timedOut || failed || code !== 0) {
        fail(true);
        return;
      }
      try {
        assert.deepEqual(attachedTo(name), [guard], 'scanner remains attached');
      } catch {
        fail(true);
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(digest.digest('hex'));
    });
  });
}

export async function captureVolumeSeal({
  volumes,
  verifyIdentity,
  attachedTo,
  guard,
  key,
  owner,
  onScannerUncertain,
  hashVolume = hashPilotVolume,
}) {
  assert(
    typeof key === 'string' && /^[a-f0-9]{64}$/u.test(key),
    'invalid pilot seal key',
  );
  assert.deepEqual(
    Object.keys(volumes).sort(),
    [...roles].sort(),
    'invalid pilot volume set',
  );
  const identities = {};
  for (const role of roles) {
    identities[role] = volumeIdentity(verifyIdentity(volumes[role], role));
    assert.deepEqual(
      attachedTo(volumes[role]),
      [guard],
      'pilot volume attached to another container',
    );
  }
  const values = {};
  for (const role of roles) {
    values[role] = await hashVolume(
      volumes[role],
      role,
      identities[role],
      key,
      { owner, guard, attachedTo, onScannerUncertain },
    );
    assert.deepEqual(
      attachedTo(volumes[role]),
      [guard],
      'pilot volume attached to another container',
    );
  }
  for (const role of roles) {
    assert(
      volumeIdentity(verifyIdentity(volumes[role], role)) === identities[role],
      'pilot volume identity changed',
    );
    assert.deepEqual(
      attachedTo(volumes[role]),
      [guard],
      'pilot volume attached to another container',
    );
  }
  const manifest = { version: 1, volumes: values };
  assertVolumeSeal(manifest);
  return manifest;
}
