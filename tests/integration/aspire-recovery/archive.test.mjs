import assert from 'node:assert/strict';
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

test('archives one bounded fixture product image without breaking legacy archives', async () => {
  const path = join(folder, 'product-media.json');
  const bytes = Buffer.from('synthetic-png-fixture');
  const image = {
    productId: '10000000-0000-4000-8000-000000000001',
    objectKey:
      '10000000-0000-4000-8000-000000000001/20000000-0000-4000-8000-000000000002',
    contentType: 'image/png',
    sizeBytes: bytes.length,
    bytes,
  };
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
