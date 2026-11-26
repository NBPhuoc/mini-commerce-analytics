import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { config, expect, hash, request, signedUrl } from './s3.mjs';

export async function smoke(env = process.env) {
  const source = config(env);
  const target = config({ ...env, S3_ENDPOINT: env.RESTORE_S3_ENDPOINT });
  if (source.endpoint.origin === target.endpoint.origin)
    throw new Error('restore target must be independent');
  if (!/^sp06-outside-[a-f0-9]{16}$/.test(env.OUTSIDE_BUCKET || ''))
    throw new Error('OUTSIDE_BUCKET must name a disposable fixture bucket');
  const prefix = `sp06-${randomBytes(12).toString('hex')}`;
  const objects = [
    { key: `${prefix}/object.bin`, bytes: randomBytes(3073) },
    { key: `${prefix}/empty.bin`, bytes: Buffer.alloc(0) },
  ];
  const manifest = objects.map(({ key, bytes }) => ({
    key,
    size: bytes.length,
    sha256: hash(bytes),
  }));
  const path = (key) => `/${source.bucket}/${key}`;
  try {
    for (const object of objects)
      await expect(
        await request(source, 'PUT', path(object.key), { body: object.bytes }),
        [200],
        'put',
      );
    const head = await expect(
      await request(source, 'HEAD', path(objects[0].key)),
      [200],
      'head',
    );
    if (Number(head.headers.get('content-length')) !== objects[0].bytes.length)
      throw new Error('head length mismatch');
    const list = await expect(
      await request(source, 'GET', `/${source.bucket}`, {
        query: { 'list-type': '2', prefix },
      }),
      [200],
      'list',
    );
    const listing = await list.text();
    for (const { key } of objects)
      if (!listing.includes(key)) throw new Error('missing listed object');
    await expect(
      await request(source, 'GET', path(objects[0].key), { anonymous: true }),
      [403],
      'anonymous denial',
    );
    await expect(
      await request(source, 'PUT', `/${env.OUTSIDE_BUCKET}/object`, {
        body: 'x',
      }),
      [403],
      'outside bucket denial',
    );
    await expect(
      await request(source, 'GET', '/' + env.OUTSIDE_BUCKET + '/private'),
      [403],
      'outside bucket read denial',
    );
    await expect(
      await request(source, 'GET', '/rustfs/admin/v3/list-users'),
      [403],
      'admin denial',
    );
    const presigned = signedUrl(
      source,
      'GET',
      path(objects[0].key),
      {},
      '',
      2,
    ).url;
    await expect(
      await fetch(presigned, { redirect: 'error' }),
      [200],
      'signed get',
    );
    await new Promise((resolve) => setTimeout(resolve, 3500));
    await expect(
      await fetch(presigned, { redirect: 'error' }),
      [403],
      'expired get',
    );
    const backup = [];
    for (const entry of manifest) {
      const read = await expect(
        await request(source, 'GET', path(entry.key)),
        [200],
        'backup get',
      );
      const bytes = Buffer.from(await read.arrayBuffer());
      if (bytes.length !== entry.size || hash(bytes) !== entry.sha256)
        throw new Error('backup checksum mismatch');
      backup.push({ entry, bytes });
    }
    for (const { entry, bytes } of backup) {
      await expect(
        await request(target, 'PUT', path(entry.key), { body: bytes }),
        [200],
        'restore put',
      );
      const restored = await expect(
        await request(target, 'GET', path(entry.key)),
        [200],
        'restore get',
      );
      const actual = Buffer.from(await restored.arrayBuffer());
      if (
        actual.length !== entry.size ||
        hash(actual) !== entry.sha256 ||
        !actual.equals(bytes)
      )
        throw new Error('restore mismatch');
    }
    console.log(
      `Scoped S3 operations, denials, expiry and independent restore passed (${manifest.length} synthetic objects; SHA-256 and bytes verified)`,
    );
  } finally {
    for (const object of objects) {
      await expect(
        await request(source, 'DELETE', path(object.key)),
        [204],
        'source delete',
      );
      await expect(
        await request(target, 'DELETE', path(object.key)),
        [204],
        'target delete',
      );
    }
    await expect(
      await request(source, 'HEAD', path(objects[0].key)),
      [404],
      'deleted object',
    );
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  smoke().catch((error) => {
    console.error(`S3 smoke failed: ${error.message}`);
    process.exitCode = 1;
  });
