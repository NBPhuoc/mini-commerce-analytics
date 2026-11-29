import {
  expect,
  request,
  signedUrl,
} from '../../../infra/object-storage/s3.mjs';

const bucket = 'mec-media';
const markerPattern = /^[a-f0-9]{32}$/u;
const MAX_PRODUCT_MEDIA_BYTES = 5 * 1024 * 1024;

function objectPath(ctx, marker) {
  if (!markerPattern.test(marker))
    throw new Error(
      'storage marker must be 32 lowercase hexadecimal characters',
    );
  const endpoint = ctx.s3?.endpoint;
  const storageUrl = ctx.urls?.storage;
  if (!(endpoint instanceof URL) || typeof storageUrl !== 'string')
    throw new Error('verified storage context is required');
  const verifiedOrigin = new URL(storageUrl);
  const host = endpoint.hostname.replace(/^\[|\]$/gu, '');
  if (
    endpoint.origin !== verifiedOrigin.origin ||
    !['localhost', '127.0.0.1', '::1'].includes(host) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.pathname !== '/' ||
    endpoint.search ||
    endpoint.hash ||
    ctx.s3.bucket !== bucket ||
    !ctx.s3.access ||
    !ctx.s3.secret
  )
    throw new Error(
      'storage context must use verified loopback RustFS credentials',
    );
  return `/${bucket}/aspire-recovery/${marker}.bin`;
}

function markerBytes(marker) {
  return Buffer.concat([
    Buffer.from('mec-aspire-recovery\0', 'ascii'),
    Buffer.from(marker, 'hex'),
    Buffer.from([0, 255, 17, 128, 65, 0, 254]),
  ]);
}

async function assertAnonymousDenied(ctx, path, label) {
  await expect(
    await request(ctx.s3, 'GET', path, { anonymous: true }),
    [403],
    `${label} anonymous read`,
  );
}

export async function seedStorage(ctx, marker) {
  const path = objectPath(ctx, marker);
  const bytes = markerBytes(marker);
  await expect(
    await request(ctx.s3, 'PUT', path, { body: bytes }),
    [200],
    'storage seed put',
  );
  await assertAnonymousDenied(ctx, path, 'storage seed');
}

export async function backupStorage(ctx, marker) {
  const path = objectPath(ctx, marker);
  const response = await expect(
    await request(ctx.s3, 'GET', path),
    [200],
    'storage backup get',
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.equals(markerBytes(marker)))
    throw new Error('storage source bytes do not match marker fixture');
  return bytes;
}

export async function verifyFreshStorage(ctx, marker) {
  const path = objectPath(ctx, marker);
  await expect(
    await request(ctx.s3, 'HEAD', path),
    [404],
    'storage object absent after reset',
  );
  await assertAnonymousDenied(ctx, path, 'fresh storage');
}

export async function restoreStorage(ctx, marker, buffer) {
  const path = objectPath(ctx, marker);
  if (!Buffer.isBuffer(buffer) || !buffer.equals(markerBytes(marker)))
    throw new Error('storage backup bytes do not match marker fixture');
  await expect(
    await request(ctx.s3, 'PUT', path, { body: buffer }),
    [200],
    'storage restore put',
  );
}

export async function verifyStorage(ctx, marker, buffer) {
  const path = objectPath(ctx, marker);
  if (!Buffer.isBuffer(buffer) || !buffer.equals(markerBytes(marker)))
    throw new Error('storage backup bytes do not match marker fixture');
  const response = await expect(
    await request(ctx.s3, 'GET', path),
    [200],
    'storage restored get',
  );
  const actual = Buffer.from(await response.arrayBuffer());
  if (!actual.equals(buffer))
    throw new Error('restored storage bytes differ from backup');
  await assertAnonymousDenied(ctx, path, 'restored storage');
}
function productMediaPath(ctx, media) {
  if (
    !media ||
    typeof media.objectKey !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      media.productId,
    ) ||
    !media.objectKey.startsWith(media.productId + '/') ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      media.objectKey.slice(media.productId.length + 1),
    ) ||
    !['image/jpeg', 'image/png', 'image/webp'].includes(media.contentType) ||
    !Number.isSafeInteger(media.sizeBytes) ||
    media.sizeBytes <= 0 ||
    media.sizeBytes > 5 * 1024 * 1024
  )
    throw new Error('invalid fixture product media metadata');
  objectPath(ctx, '0'.repeat(32));
  return `/${bucket}/${media.objectKey}`;
}
async function readProductMedia(response) {
  const declared = response.headers.get('content-length');
  if (
    declared !== null &&
    (!/^\d+$/u.test(declared) || Number(declared) > MAX_PRODUCT_MEDIA_BYTES)
  ) {
    await response.body?.cancel();
    throw new Error('product media exceeds the fixture size limit');
  }
  if (!response.body) throw new Error('product media response has no body');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PRODUCT_MEDIA_BYTES) {
        await reader.cancel();
        throw new Error('product media exceeds the fixture size limit');
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
}

export async function backupProductMedia(ctx, media) {
  const path = productMediaPath(ctx, media);
  const response = await expect(
    await request(ctx.s3, 'GET', path),
    [200],
    'product media backup get',
  );
  const bytes = await readProductMedia(response);
  if (bytes.length !== media.sizeBytes)
    throw new Error('product media source size differs from catalog metadata');
  return { ...media, bytes };
}

export async function verifyFreshProductMedia(ctx, media) {
  const path = productMediaPath(ctx, media);
  await expect(
    await request(ctx.s3, 'HEAD', path),
    [404],
    'product media absent after reset',
  );
  await assertAnonymousDenied(ctx, path, 'fresh product media');
}

export async function restoreProductMedia(ctx, media) {
  const path = productMediaPath(ctx, media);
  if (
    !Buffer.isBuffer(media.bytes) ||
    media.bytes.length !== media.sizeBytes ||
    media.bytes.length > 5 * 1024 * 1024
  )
    throw new Error('product media archive bytes do not match metadata');
  const signed = signedUrl(ctx.s3, 'PUT', path, {}, media.bytes);
  const response = await fetch(signed.url, {
    method: 'PUT',
    headers: { ...signed.headers, 'content-type': media.contentType },
    body: media.bytes,
    redirect: 'error',
  });
  await expect(response, [200], 'product media restore put');
}

export async function verifyProductMediaStorage(ctx, media) {
  const path = productMediaPath(ctx, media);
  const response = await expect(
    await request(ctx.s3, 'GET', path),
    [200],
    'restored product media get',
  );
  const bytes = await readProductMedia(response);
  if (!bytes.equals(media.bytes))
    throw new Error('restored product media bytes differ from archive');
  await assertAnonymousDenied(ctx, path, 'restored product media');
}

export async function verifyOldStorageSecretDenied(ctx, marker, secret) {
  await expect(
    await request({ ...ctx.s3, secret }, 'GET', objectPath(ctx, marker)),
    [403],
    'previous fixture credential denied',
  );
}
