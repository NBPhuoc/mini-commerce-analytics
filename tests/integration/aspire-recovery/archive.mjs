import { createHash } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };

const FILE_KEYS = ['oltp', 'analytics', 'dagster', 'metabase', 'object'];
const SCHEMA = 'aspire-recovery-v1';
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 384 * 1024 * 1024;
const EVIDENCE_KEYS = ['marker', 'metabaseId', 'runId'];
const RUN_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const IMAGE_PINS = Object.fromEntries(
  Object.entries(pins.images).map(([name, image]) => [name, { ...image }]),
);

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const failInput = () => {
  throw new Error('Invalid archive input');
};
const failArchive = () => {
  throw new Error('Invalid or corrupt archive');
};

function validateEvidence(evidence, marker) {
  if (
    !evidence ||
    typeof evidence !== 'object' ||
    !isDeepStrictEqual(Object.keys(evidence).sort(), EVIDENCE_KEYS) ||
    evidence.marker !== marker ||
    typeof evidence.runId !== 'string' ||
    !RUN_ID.test(evidence.runId) ||
    typeof evidence.metabaseId !== 'string' ||
    !/^[1-9][0-9]{0,9}$/u.test(evidence.metabaseId)
  )
    failInput();
}

function validateFiles(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files)) failInput();
  const keys = Object.keys(files);
  if (
    keys.length !== FILE_KEYS.length ||
    FILE_KEYS.some((key) => !Object.hasOwn(files, key))
  )
    failInput();
  let total = 0;
  for (const key of FILE_KEYS) {
    const value = files[key];
    if (!Buffer.isBuffer(value) || value.length > MAX_ENTRY_BYTES) failInput();
    total += value.length;
    if (total > MAX_ARCHIVE_BYTES) failInput();
  }
}

function currentCommit() {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)),
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  if (
    result.error ||
    result.status !== 0 ||
    !/^[a-f0-9]{40}\s*$/u.test(result.stdout ?? '')
  )
    throw new Error('Unable to record archive source commit');
  return result.stdout.trim();
}

function encodeArchive({ marker, files, serviceEvidence }) {
  if (typeof marker !== 'string' || !/^[a-f0-9]{32}$/u.test(marker))
    failInput();
  validateFiles(files);
  validateEvidence(serviceEvidence, marker);

  const payloads = Object.fromEntries(
    FILE_KEYS.map((key) => [key, files[key].toString('base64')]),
  );
  const manifest = {
    schema: SCHEMA,
    marker,
    timestamp: new Date().toISOString(),
    sourceCommit: currentCommit(),
    images: IMAGE_PINS,
    serviceEvidence: { ...serviceEvidence },
    digests: Object.fromEntries(
      FILE_KEYS.map((key) => [key, sha256(files[key])]),
    ),
  };
  const archive = Buffer.from(
    JSON.stringify({
      manifest,
      checksum: sha256(JSON.stringify(manifest)),
      payloads,
    }) + '\n',
  );
  if (archive.length > MAX_ARCHIVE_BYTES) failInput();
  return archive;
}

function decodeArchive(raw) {
  try {
    const archive = JSON.parse(raw.toString('utf8'));
    if (
      !archive ||
      typeof archive !== 'object' ||
      Array.isArray(archive) ||
      !isDeepStrictEqual(Object.keys(archive).sort(), [
        'checksum',
        'manifest',
        'payloads',
      ])
    )
      failArchive();
    const { manifest, checksum, payloads } = archive;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
      failArchive();
    const manifestKeys = [
      'schema',
      'marker',
      'timestamp',
      'sourceCommit',
      'images',
      'serviceEvidence',
      'digests',
    ];
    if (!isDeepStrictEqual(Object.keys(manifest).sort(), manifestKeys.sort()))
      failArchive();
    if (
      manifest.schema !== SCHEMA ||
      typeof manifest.marker !== 'string' ||
      !/^[a-f0-9]{32}$/u.test(manifest.marker) ||
      typeof manifest.sourceCommit !== 'string' ||
      !/^[a-f0-9]{40}$/u.test(manifest.sourceCommit) ||
      typeof manifest.timestamp !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(manifest.timestamp) ||
      Number.isNaN(Date.parse(manifest.timestamp)) ||
      !isDeepStrictEqual(manifest.images, IMAGE_PINS) ||
      typeof checksum !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(checksum) ||
      checksum !== sha256(JSON.stringify(manifest))
    )
      failArchive();
    try {
      validateEvidence(manifest.serviceEvidence, manifest.marker);
    } catch {
      failArchive();
    }
    if (
      !payloads ||
      typeof payloads !== 'object' ||
      Array.isArray(payloads) ||
      !isDeepStrictEqual(Object.keys(payloads).sort(), [...FILE_KEYS].sort()) ||
      !manifest.digests ||
      typeof manifest.digests !== 'object' ||
      Array.isArray(manifest.digests) ||
      !isDeepStrictEqual(
        Object.keys(manifest.digests).sort(),
        [...FILE_KEYS].sort(),
      )
    )
      failArchive();

    const buffers = {};
    let total = 0;
    for (const key of FILE_KEYS) {
      const encoded = payloads[key];
      if (
        typeof encoded !== 'string' ||
        encoded.length > Math.ceil(MAX_ENTRY_BYTES / 3) * 4
      )
        failArchive();
      const value = Buffer.from(encoded, 'base64');
      if (
        value.length > MAX_ENTRY_BYTES ||
        value.toString('base64') !== encoded ||
        manifest.digests[key] !== sha256(value)
      )
        failArchive();
      total += value.length;
      if (total > MAX_ARCHIVE_BYTES) failArchive();
      buffers[key] = value;
    }
    return {
      marker: manifest.marker,
      serviceEvidence: manifest.serviceEvidence,
      files: buffers,
    };
  } catch {
    failArchive();
  }
}

async function readBounded(handle) {
  const chunks = [];
  let total = 0;
  const chunk = Buffer.allocUnsafe(64 * 1024);
  while (true) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > MAX_ARCHIVE_BYTES) failArchive();
    chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, total);
}

export async function writeArchive(path, input) {
  const bytes = encodeArchive(input);
  let handle;
  try {
    handle = await open(path, 'wx', 0o600);
  } catch (error) {
    if (error?.code === 'EEXIST') {
      const exists = new Error('Archive already exists');
      exists.code = 'ERR_ARCHIVE_EXISTS';
      throw exists;
    }
    throw new Error('Unable to create archive');
  }
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
  } catch {
    await handle.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw new Error('Unable to write archive');
  }
}

export async function readArchive(path) {
  let handle;
  try {
    handle = await open(path, 'r');
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > MAX_ARCHIVE_BYTES) failArchive();
    return decodeArchive(await readBounded(handle));
  } catch {
    failArchive();
  } finally {
    await handle?.close().catch(() => {});
  }
}
