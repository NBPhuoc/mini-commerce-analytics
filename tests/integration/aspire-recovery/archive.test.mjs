import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { readArchive, writeArchive } from './archive.mjs';

const names = ['oltp', 'analytics', 'dagster', 'metabase', 'object'];
let folder;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'aspire-recovery-archive-'));
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

function source() {
  return {
    marker: '0123456789abcdef0123456789abcdef',
    files: Object.fromEntries(
      names.map((name) => [name, Buffer.from([0, 255, name.length])]),
    ),
    serviceEvidence: {
      runId: 'deaddead-0000-4000-8000-000000000001',
      marker: '0123456789abcdef0123456789abcdef',
      metabaseId: '42',
    },
  };
}
function media(productId, objectId, contentType = 'image/png') {
  const signature =
    contentType === 'image/png'
      ? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      : contentType === 'image/jpeg'
        ? Buffer.from([0xff, 0xd8, 0xff])
        : Buffer.from('RIFF0000WEBP');
  const bytes = Buffer.concat([signature, Buffer.from(objectId)]);
  return {
    productId,
    objectKey: `${productId}/${objectId}`,
    contentType,
    sizeBytes: bytes.length,
    bytes,
  };
}

const productA = '10000000-0000-4000-8000-000000000001';
const productB = '10000000-0000-4000-8000-000000000002';

test('archives all catalog media, including an empty catalog, independently', async () => {
  const images = [
    media(productA, '20000000-0000-4000-8000-000000000001'),
    media(productA, '20000000-0000-4000-8000-000000000002', 'image/jpeg'),
    media(productB, '20000000-0000-4000-8000-000000000003', 'image/webp'),
  ];
  const path = join(folder, 'catalog-media.json');
  await writeArchive(path, { ...source(), productMedia: images });
  assert.deepEqual((await readArchive(path)).productMedia, images);

  const emptyPath = join(folder, 'empty-catalog.json');
  await writeArchive(emptyPath, { ...source(), productMedia: [] });
  assert.deepEqual((await readArchive(emptyPath)).productMedia, []);
});

test('retains the legacy single-media archive shape and refuses duplicate or corrupt media', async () => {
  const image = media(productA, '20000000-0000-4000-8000-000000000001');
  const legacyPath = join(folder, 'legacy-single-media.json');
  await writeArchive(legacyPath, { ...source(), productMedia: image });
  assert.deepEqual((await readArchive(legacyPath)).productMedia, image);

  await assert.rejects(
    writeArchive(join(folder, 'duplicate-media.json'), {
      ...source(),
      productMedia: [image, { ...image, bytes: Buffer.from(image.bytes) }],
    }),
    /Invalid archive input/,
  );
  await assert.rejects(
    writeArchive(join(folder, 'corrupt-media.json'), {
      ...source(),
      productMedia: [{ ...image, bytes: Buffer.from('not-png') }],
    }),
    /Invalid archive input/,
  );

  const corruptPath = join(folder, 'corrupt-payload.json');
  await writeArchive(corruptPath, {
    ...source(),
    productMedia: [image],
  });
  const archive = JSON.parse(await readFile(corruptPath, 'utf8'));
  const payloadKey = Object.keys(archive.payloads).find((key) =>
    key.startsWith('productMedia'),
  );
  archive.payloads[payloadKey] = Buffer.from('changed').toString('base64');
  await writeFile(corruptPath, JSON.stringify(archive));
  await assert.rejects(readArchive(corruptPath), {
    message: 'Invalid or corrupt archive',
  });
});

test('writes exclusively and restores exactly the five verified binary payloads', async () => {
  const path = join(folder, 'backup.json');
  const original = source();
  await writeArchive(path, original);

  const restored = await readArchive(path);
  assert.deepEqual(restored, original);
  assert.deepEqual(Object.keys(restored.files), names);
  for (const name of names) {
    assert.ok(Buffer.isBuffer(restored.files[name]));
    assert.deepEqual(restored.files[name], original.files[name]);
  }
  await assert.rejects(writeArchive(path, original), {
    code: 'ERR_ARCHIVE_EXISTS',
  });
});

test('authenticates the archive against the source customer HMAC key', async () => {
  const path = join(folder, 'authenticated.json');
  const customerHmacKey = 'ab'.repeat(32);
  const original = source();
  await writeArchive(path, { ...original, customerHmacKey });

  const raw = await readFile(path, 'utf8');
  assert.equal(raw.includes(customerHmacKey), false);
  assert.deepEqual(await readArchive(path, { customerHmacKey }), original);
  await assert.rejects(
    readArchive(path, { customerHmacKey: 'cd'.repeat(32) }),
    /source customer HMAC key does not authenticate this archive/u,
  );

  const archive = JSON.parse(raw);
  archive.manifest.sourceCommit = '1'.repeat(40);
  archive.checksum = createHash('sha256')
    .update(JSON.stringify(archive.manifest))
    .digest('hex');
  await writeFile(path, JSON.stringify(archive));
  await assert.rejects(
    readArchive(path, { customerHmacKey }),
    /source customer HMAC key does not authenticate this archive/u,
  );

  const alteredPayload = JSON.parse(raw);
  const replacement = Buffer.from('replacement');
  alteredPayload.payloads.oltp = replacement.toString('base64');
  alteredPayload.manifest.digests.oltp = createHash('sha256')
    .update(replacement)
    .digest('hex');
  alteredPayload.checksum = createHash('sha256')
    .update(JSON.stringify(alteredPayload.manifest))
    .digest('hex');
  await writeFile(path, JSON.stringify(alteredPayload));
  await assert.rejects(
    readArchive(path, { customerHmacKey }),
    /source customer HMAC key does not authenticate this archive/u,
  );

  const stripped = JSON.parse(raw);
  delete stripped.manifest.sourceKeyAuthentication;
  stripped.checksum = createHash('sha256')
    .update(JSON.stringify(stripped.manifest))
    .digest('hex');
  await writeFile(path, JSON.stringify(stripped));
  await assert.rejects(
    readArchive(path, { customerHmacKey }),
    /archive lacks source customer HMAC key authentication/u,
  );
});

test('refuses keyed restore of legacy archives and malformed source keys', async () => {
  const path = join(folder, 'legacy.json');
  await writeArchive(path, source());
  assert.deepEqual(await readArchive(path), source());
  await assert.rejects(
    readArchive(path, { customerHmacKey: 'ab'.repeat(32) }),
    /archive lacks source customer HMAC key authentication/u,
  );
  await assert.rejects(
    readArchive(path, { customerHmacKey: 'invalid' }),
    /Invalid source customer HMAC key/u,
  );
  await assert.rejects(
    writeArchive(join(folder, 'invalid-key.json'), {
      ...source(),
      customerHmacKey: 'invalid',
    }),
    /Invalid archive input/u,
  );
});

test('archives one bounded fixture product image with legacy input shape', async () => {
  const path = join(folder, 'product-media.json');
  const image = media(productA, '20000000-0000-4000-8000-000000000002');
  const original = { ...source(), productMedia: image };
  await writeArchive(path, original);
  const restored = await readArchive(path);
  assert.deepEqual(restored, original);
  assert.deepEqual(Object.keys(restored.files), names);

  await assert.rejects(
    writeArchive(join(folder, 'bad-media-key.json'), {
      ...original,
      productMedia: { ...image, objectKey: 'other-product/image.png' },
    }),
    /Invalid archive input/,
  );
  await assert.rejects(
    writeArchive(join(folder, 'oversized-media.json'), {
      ...original,
      productMedia: {
        ...image,
        sizeBytes: 5 * 1024 * 1024 + 1,
        bytes: Buffer.alloc(5 * 1024 * 1024 + 1),
      },
    }),
    /Invalid archive input/,
  );
});

test('rejects malformed marker, file entries, and secret-shaped evidence', async () => {
  const path = join(folder, 'invalid.json');
  const valid = source();
  await assert.rejects(
    writeArchive(path, { ...valid, marker: 'bad' }),
    /Invalid archive input/,
  );
  await assert.rejects(
    writeArchive(path, {
      ...valid,
      files: { ...valid.files, extra: Buffer.from('x') },
    }),
    /Invalid archive input/,
  );
  await assert.rejects(
    writeArchive(path, {
      ...valid,
      serviceEvidence: {
        runId: 'deaddead-0000-4000-8000-000000000001',
        password: 'not-a-secret',
      },
    }),
    /Invalid archive input/,
  );
  await assert.rejects(
    writeArchive(path, {
      ...valid,
      serviceEvidence: { runId: 'https://example.invalid/private' },
    }),
    /Invalid archive input/,
  );
});

test('rejects corrupt and truncated archives with safe errors', async () => {
  const path = join(folder, 'damaged.json');
  await writeArchive(path, source());
  const archive = JSON.parse(await readFile(path, 'utf8'));
  archive.payloads.object = Buffer.from('tampered').toString('base64');
  await writeFile(path, JSON.stringify(archive));
  await assert.rejects(readArchive(path), (error) => {
    assert.equal(error.message, 'Invalid or corrupt archive');
    assert.equal(error.message.includes(path), false);
    return true;
  });

  await writeFile(path, '{"manifest":');
  await assert.rejects(readArchive(path), {
    message: 'Invalid or corrupt archive',
  });
});
