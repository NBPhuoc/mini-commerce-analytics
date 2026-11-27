import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };

const FILE_KEYS = ['oltp', 'analytics', 'dagster', 'metabase', 'object'];
const SCHEMA = 'aspire-recovery-v1';
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 384 * 1024 * 1024;
const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const EVIDENCE_KEYS = ['marker', 'metabaseId', 'runId'];
const PRODUCT_MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const PRODUCT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const RUN_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const IMAGE_PINS = Object.fromEntries(
  Object.entries(pins.images).map(([name, image]) => [name, { ...image }]),
);

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const SOURCE_KEY_DOMAIN = 'mec-pilot-recovery-source-key-v1\n';
const validSourceKey = (key) =>
  typeof key === 'string' && /^[a-f0-9]{64}$/u.test(key);
const sourceKeyAuthentication = (key, manifest) =>
  createHmac('sha256', Buffer.from(key, 'hex'))
    .update(SOURCE_KEY_DOMAIN)
    .update(JSON.stringify(manifest))
    .digest('hex');
class SourceKeyError extends Error {}
const failInput = () => {
  throw new Error('Invalid archive input');
};
const failArchive = () => {
  throw new Error('Invalid or corrupt archive');
};

function validateProductMedia(media) {
  if (
    !media ||
    typeof media !== 'object' ||
    Array.isArray(media) ||
    !isDeepStrictEqual(Object.keys(media).sort(), [
      'bytes',
      'contentType',
      'objectKey',
      'productId',
      'sizeBytes',
    ]) ||
    typeof media.productId !== 'string' ||
    !PRODUCT_ID.test(media.productId) ||
    typeof media.objectKey !== 'string' ||
    !media.objectKey.startsWith(media.productId + '/') ||
    !PRODUCT_ID.test(media.objectKey.slice(media.productId.length + 1)) ||
    !PRODUCT_MEDIA_TYPES.includes(media.contentType) ||
    !Number.isSafeInteger(media.sizeBytes) ||
    media.sizeBytes <= 0 ||
    media.sizeBytes > MAX_MEDIA_BYTES ||
    !Buffer.isBuffer(media.bytes) ||
    media.bytes.length !== media.sizeBytes
  )
    failInput();
  const bytes = media.bytes;
  const validType =
    (media.contentType === 'image/jpeg' &&
      bytes.length >= 3 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff) ||
    (media.contentType === 'image/png' &&
      bytes.length >= 8 &&
      bytes
        .subarray(0, 8)
        .equals(
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        )) ||
    (media.contentType === 'image/webp' &&
      bytes.length >= 12 &&
      bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP');
  if (!validType) failInput();
}

function productMediaManifest(media) {
  return {
    productId: media.productId,
    objectKey: media.objectKey,
    contentType: media.contentType,
    sizeBytes: media.bytes.length,
  };
}

function validateArchivedProductMedia(metadata, bytes) {
  if (
    !metadata ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata) ||
    !isDeepStrictEqual(Object.keys(metadata).sort(), [
      'contentType',
      'objectKey',
      'productId',
      'sizeBytes',
    ])
  )
    failArchive();
  try {
    validateProductMedia({ ...metadata, bytes });
  } catch {
    failArchive();
  }
}

function mediaEntries(media) {
  if (media === undefined) return undefined;
  const legacy = !Array.isArray(media);
  const entries = legacy ? [media] : media;
  const objectKeys = new Set();
  for (const entry of entries) {
    validateProductMedia(entry);
    if (objectKeys.has(entry.objectKey)) failInput();
    objectKeys.add(entry.objectKey);
  }
  return { entries, legacy };
}

function mediaPayloadKey(index) {
  return `productMedia-${index}`;
}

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

function encodeArchive({
  marker,
  files,
  serviceEvidence,
  productMedia,
  customerHmacKey,
}) {
  if (typeof marker !== 'string' || !/^[a-f0-9]{32}$/u.test(marker))
    failInput();
  if (customerHmacKey !== undefined && !validSourceKey(customerHmacKey))
    failInput();
  validateFiles(files);
  validateEvidence(serviceEvidence, marker);
  const catalog = mediaEntries(productMedia);

  const payloads = Object.fromEntries(
    FILE_KEYS.map((key) => [key, files[key].toString('base64')]),
  );
  const digests = Object.fromEntries(
    FILE_KEYS.map((key) => [key, sha256(files[key])]),
  );
  const manifest = {
    schema: SCHEMA,
    marker,
    timestamp: new Date().toISOString(),
    sourceCommit: currentCommit(),
    images: IMAGE_PINS,
    serviceEvidence: { ...serviceEvidence },
  };
  if (catalog) {
    if (catalog.legacy) {
      const [media] = catalog.entries;
      manifest.productMedia = productMediaManifest(media);
      payloads.productMedia = media.bytes.toString('base64');
      digests.productMedia = sha256(media.bytes);
    } else {
      manifest.productMedia = catalog.entries.map(productMediaManifest);
      catalog.entries.forEach((media, index) => {
        const key = mediaPayloadKey(index);
        payloads[key] = media.bytes.toString('base64');
        digests[key] = sha256(media.bytes);
      });
    }
  }
  manifest.digests = digests;
  if (customerHmacKey !== undefined)
    manifest.sourceKeyAuthentication = sourceKeyAuthentication(
      customerHmacKey,
      manifest,
    );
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

function decodeArchive(raw, customerHmacKey) {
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
    const hasProductMedia = Object.hasOwn(manifest, 'productMedia');
    if (hasProductMedia) manifestKeys.push('productMedia');
    const hasSourceKeyAuthentication = Object.hasOwn(
      manifest,
      'sourceKeyAuthentication',
    );
    if (hasSourceKeyAuthentication)
      manifestKeys.push('sourceKeyAuthentication');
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
    if (
      hasSourceKeyAuthentication &&
      (typeof manifest.sourceKeyAuthentication !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(manifest.sourceKeyAuthentication))
    )
      failArchive();
    try {
      validateEvidence(manifest.serviceEvidence, manifest.marker);
    } catch {
      failArchive();
    }
    const mediaIsArray = Array.isArray(manifest.productMedia);
    if (
      hasProductMedia &&
      !mediaIsArray &&
      (!manifest.productMedia ||
        typeof manifest.productMedia !== 'object' ||
        Array.isArray(manifest.productMedia))
    )
      failArchive();
    const mediaMetadata = mediaIsArray
      ? manifest.productMedia
      : hasProductMedia
        ? [manifest.productMedia]
        : [];
    const mediaKeys = mediaIsArray
      ? mediaMetadata.map((_, index) => mediaPayloadKey(index))
      : hasProductMedia
        ? ['productMedia']
        : [];
    const payloadKeys = [...FILE_KEYS, ...mediaKeys];
    if (
      !payloads ||
      typeof payloads !== 'object' ||
      Array.isArray(payloads) ||
      !isDeepStrictEqual(
        Object.keys(payloads).sort(),
        [...payloadKeys].sort(),
      ) ||
      !manifest.digests ||
      typeof manifest.digests !== 'object' ||
      Array.isArray(manifest.digests) ||
      !isDeepStrictEqual(
        Object.keys(manifest.digests).sort(),
        [...payloadKeys].sort(),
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
    let restoredProductMedia;
    if (hasProductMedia) {
      const seenObjectKeys = new Set();
      const restored = [];
      for (let index = 0; index < mediaMetadata.length; index += 1) {
        const key = mediaKeys[index];
        const encoded = payloads[key];
        if (
          typeof encoded !== 'string' ||
          encoded.length > Math.ceil(MAX_MEDIA_BYTES / 3) * 4
        )
          failArchive();
        const bytes = Buffer.from(encoded, 'base64');
        const metadata = mediaMetadata[index];
        validateArchivedProductMedia(metadata, bytes);
        if (
          bytes.toString('base64') !== encoded ||
          manifest.digests[key] !== sha256(bytes) ||
          seenObjectKeys.has(metadata.objectKey)
        )
          failArchive();
        seenObjectKeys.add(metadata.objectKey);
        total += bytes.length;
        if (total > MAX_ARCHIVE_BYTES) failArchive();
        restored.push({ ...metadata, bytes });
      }
      restoredProductMedia = mediaIsArray ? restored : restored[0];
    }
    if (customerHmacKey !== undefined) {
      if (!hasSourceKeyAuthentication)
        throw new SourceKeyError(
          'Legacy archive lacks source customer HMAC key authentication; recapture from the source pilot',
        );
      const { sourceKeyAuthentication: actual, ...authenticatedManifest } =
        manifest;
      const expected = sourceKeyAuthentication(
        customerHmacKey,
        authenticatedManifest,
      );
      if (
        !timingSafeEqual(
          Buffer.from(actual, 'hex'),
          Buffer.from(expected, 'hex'),
        )
      )
        throw new SourceKeyError(
          'The source customer HMAC key does not authenticate this archive',
        );
    }
    return {
      marker: manifest.marker,
      serviceEvidence: manifest.serviceEvidence,
      files: buffers,
      ...(restoredProductMedia ? { productMedia: restoredProductMedia } : {}),
    };
  } catch (error) {
    if (error instanceof SourceKeyError) throw error;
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

export async function readArchive(path, { customerHmacKey } = {}) {
  if (customerHmacKey !== undefined && !validSourceKey(customerHmacKey))
    throw new SourceKeyError('Invalid source customer HMAC key');
  let handle;
  try {
    handle = await open(path, 'r');
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > MAX_ARCHIVE_BYTES) failArchive();
    return decodeArchive(await readBounded(handle), customerHmacKey);
  } catch (error) {
    if (error instanceof SourceKeyError) throw error;
    failArchive();
  } finally {
    await handle?.close().catch(() => {});
  }
}
