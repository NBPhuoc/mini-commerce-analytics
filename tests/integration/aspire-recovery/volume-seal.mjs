import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const pilotSealImage = 'python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64';
const program = readFileSync(new URL('./volume-seal.py', import.meta.url), 'utf8');
const roles = ['storage', 'oltp', 'analytics'];

export function requirePilotScannerImage(inspect) {
  assert(inspect(pilotSealImage), 'Pinned Python 3.12.16 scanner image must be present locally; pilot startup cannot continue');
}

export function assertVolumeSeal(manifest) {
  assert(manifest && typeof manifest === 'object' && !Array.isArray(manifest), 'invalid pilot volume seal');
  assert.deepEqual(Object.keys(manifest).sort(), ['version', 'volumes']);
  assert.equal(manifest.version, 1, 'unsupported pilot volume seal');
  assert(manifest.volumes && typeof manifest.volumes === 'object' && !Array.isArray(manifest.volumes), 'invalid pilot volume seal');
  assert.deepEqual(Object.keys(manifest.volumes).sort(), [...roles].sort(), 'incomplete pilot volume seal');
  for (const role of roles)
    assert(typeof manifest.volumes[role] === 'string' && /^[a-f0-9]{64}$/u.test(manifest.volumes[role]), 'invalid pilot volume digest');
}

export function assertMatchingVolumeSeal(expected, actual) {
  assertVolumeSeal(expected);
  assertVolumeSeal(actual);
  for (const role of roles)
    assert(timingSafeEqual(Buffer.from(expected.volumes[role], 'hex'), Buffer.from(actual.volumes[role], 'hex')), 'pilot volume seal mismatch; preserve all volumes for forensic recovery');
}

export function volumeIdentity(volume) {
  assert(typeof volume.CreatedAt === 'string' && volume.CreatedAt.length > 0, 'missing volume creation identity');
  assert(typeof volume.Mountpoint === 'string' && volume.Mountpoint.length > 0, 'missing volume mount identity');
  assert(typeof volume.Scope === 'string' && volume.Scope.length > 0, 'missing volume scope');
  return JSON.stringify([volume.Name, volume.CreatedAt, volume.Driver, volume.Scope, volume.Options ?? null,
    Object.entries(volume.Labels ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0), volume.Mountpoint]);
}

export function hashPilotVolume(name, role, identity, key, {
  spawnProcess = spawn, timeoutMs = 30 * 60 * 1000, killGraceMs = 5000,
} = {}) {
  return new Promise((resolve, reject) => {
    const digest = createHmac('sha256', Buffer.from(key, 'hex'));
    digest.update('mec-pilot-volume-seal-v1\0' + role + '\0' + identity + '\0');
    const child = spawnProcess('docker', [
      'run', '--rm', '--pull=never', '--network=none', '--read-only',
      '--log-driver=none', '--cap-add=SYS_ADMIN', '--security-opt=no-new-privileges',
      '--mount', `type=volume,src=${name},dst=/data,volume-nocopy,readonly`,
      '--entrypoint', 'python', pilotSealImage, '-I', '-c', program, '/data',
    ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let failed = false;
    let timedOut = false;
    let killTimer;
    const terminate = (signal) => {
      try { child.kill(signal); } catch { /* Failure retains the pilot lock. */ }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate('SIGTERM');
      killTimer = setTimeout(() => terminate('SIGKILL'), killGraceMs);
      killTimer.unref();
      reject(new Error('pilot volume scanner timed out; preserve all volumes; scanner may remain attached'));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { if (!timedOut) digest.update(chunk); });
    child.stdout.on('error', () => { failed = true; });
    child.on('error', () => { failed = true; });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (timedOut) return;
      if (failed || code !== 0) reject(new Error('pilot volume read-only seal failed; preserve all volumes for forensic recovery'));
      else resolve(digest.digest('hex'));
    });
  });
}

export async function captureVolumeSeal({ volumes, verifyIdentity, attachedTo, guard, key, hashVolume = hashPilotVolume }) {
  assert(typeof key === 'string' && /^[a-f0-9]{64}$/u.test(key), 'invalid pilot seal key');
  assert.deepEqual(Object.keys(volumes).sort(), [...roles].sort(), 'invalid pilot volume set');
  const identities = {};
  for (const role of roles) {
    identities[role] = volumeIdentity(verifyIdentity(volumes[role], role));
    assert.deepEqual(attachedTo(volumes[role]), [guard], 'pilot volume attached to another container');
  }
  const values = {};
  for (const role of roles) {
    values[role] = await hashVolume(volumes[role], role, identities[role], key);
    assert.deepEqual(attachedTo(volumes[role]), [guard], 'pilot volume attached to another container');
  }
  for (const role of roles) {
    assert(volumeIdentity(verifyIdentity(volumes[role], role)) === identities[role], 'pilot volume identity changed');
    assert.deepEqual(attachedTo(volumes[role]), [guard], 'pilot volume attached to another container');
  }
  const manifest = { version: 1, volumes: values };
  assertVolumeSeal(manifest);
  return manifest;
}
