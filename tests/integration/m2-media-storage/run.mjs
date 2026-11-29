import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };
import { init } from '../../../infra/object-storage/init.mjs';
const productId = randomUUID();
const { repository, tag, digest } = pins.images.rustfs;
const image = `${repository}:${tag}@${digest}`;
const env = {
  S3_ENDPOINT: 'http://127.0.0.1:9000',
  S3_BUCKET: 'mec-media',
  S3_ACCESS_KEY: 'synthetic-access-key',
  S3_SECRET_KEY: 'synthetic-secret-key',
};
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
let server;
let origin;
let objects;
let MediaStorage;
let MediaStorageError;

before(async () => {
  ({ MediaStorage, MediaStorageError } =
    await import('../../../apps/merchant-api/dist/modules/catalog/media-storage.js'));
  objects = new Map();
  server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const key = new URL(request.url, 'http://127.0.0.1').pathname;
    if (!request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')) {
      response.writeHead(403).end();
      return;
    }
    if (request.method === 'PUT') {
      objects.set(key, body);
      response.writeHead(200).end();
    } else if (request.method === 'GET' && objects.has(key)) {
      const bytes = objects.get(key);
      response.writeHead(200, { 'content-length': bytes.length }).end(bytes);
    } else if (request.method === 'DELETE') {
      objects.delete(key);
      response.writeHead(204).end();
    } else response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    server.close();
    await once(server, 'close');
  }
});

test('stores, reads, and deletes only generated product-scoped image keys', async () => {
  const storage = new MediaStorage({ ...env, S3_ENDPOINT: origin });
  const stored = await storage.put(productId, 'image/png', png);
  assert.equal(stored.productId, productId);
  assert.match(stored.objectId, /^[0-9a-f-]{36}$/);
  assert.equal(stored.key, `${productId}/${stored.objectId}`);
  assert.deepEqual(await storage.read(productId, stored.objectId), png);
  await storage.delete(productId, stored.objectId);
  await assert.rejects(
    storage.read(productId, stored.objectId),
    (error) =>
      error instanceof MediaStorageError && error.code === 'UNAVAILABLE',
  );
});

test('rejects invalid UUIDs, mismatched magic bytes, unsupported MIME, and images over 5 MiB', async () => {
  const storage = new MediaStorage({ ...env, S3_ENDPOINT: origin });
  const invalid = (operation) =>
    assert.rejects(
      operation,
      (error) =>
        error instanceof MediaStorageError && error.code === 'INVALID_INPUT',
    );
  await invalid(() => storage.put('../bucket', 'image/png', png));
  await invalid(() => storage.put(productId, 'image/jpeg', png));
  await invalid(() => storage.put(productId, 'image/gif', png));
  await invalid(() =>
    storage.put(productId, 'image/png', Buffer.alloc(5 * 1024 * 1024 + 1)),
  );
  await invalid(() => storage.read(productId, '../object'));
  await invalid(() => storage.delete('https://attacker.invalid', randomUUID()));
  assert.equal(objects.size, 0);
});

test('fails closed when storage configuration is missing', async () => {
  const storage = new MediaStorage({});
  await assert.rejects(
    storage.put(productId, 'image/png', png),
    (error) =>
      error instanceof MediaStorageError && error.code === 'UNAVAILABLE',
  );
});

test('rejects a GET whose streamed body exceeds the cap', async () => {
  const storage = new MediaStorage({ ...env, S3_ENDPOINT: origin });
  const stored = await storage.put(productId, 'image/png', png);
  const original = objects.get(`/${env.S3_BUCKET}/${stored.key}`);
  objects.set(
    `/${env.S3_BUCKET}/${stored.key}`,
    Buffer.alloc(5 * 1024 * 1024 + 1),
  );
  await assert.rejects(
    storage.read(productId, stored.objectId),
    (error) =>
      error instanceof MediaStorageError && error.code === 'UNAVAILABLE',
  );
  objects.set(`/${env.S3_BUCKET}/${stored.key}`, original);
  await storage.delete(productId, stored.objectId);
});
test(
  'round trips synthetic image bytes against a fresh isolated RustFS container',
  { skip: process.env.M2_MEDIA_STORAGE_RUSTFS !== '1' },
  async () => {
    const secret = () => randomBytes(24).toString('hex');
    const credentials = {
      ...process.env,
      RUSTFS_ACCESS_KEY: secret(),
      RUSTFS_SECRET_KEY: secret(),
      S3_ACCESS_KEY: secret(),
      S3_SECRET_KEY: secret(),
      S3_BUCKET: 'mec-media',
      RUSTFS_CONSOLE_ENABLE: 'false',
    };
    const docker = (args) => {
      const result = spawnSync('docker', args, {
        env: credentials,
        encoding: 'utf8',
        windowsHide: true,
      });
      if (result.status !== 0)
        throw new Error(`isolated RustFS ${args[0]} failed`);
      return result.stdout.trim();
    };
    let container;
    try {
      container = docker([
        'run',
        '--detach',
        '--rm',
        '--platform',
        'linux/amd64',
        '-p',
        '127.0.0.1::9000',
        '-e',
        'RUSTFS_ACCESS_KEY',
        '-e',
        'RUSTFS_SECRET_KEY',
        '-e',
        'RUSTFS_CONSOLE_ENABLE',
        image,
      ]);
      if (!/^[a-f0-9]{64}$/.test(container))
        throw new Error('isolated RustFS did not start');
      const port = docker(['port', container, '9000/tcp']).match(
        /127\.0\.0\.1:(\d+)/,
      )?.[1];
      if (!port) throw new Error('isolated RustFS has no loopback port');
      credentials.S3_ENDPOINT = `http://127.0.0.1:${port}`;
      let ready = false;
      for (let attempt = 0; attempt < 60; attempt++) {
        try {
          const response = await fetch(credentials.S3_ENDPOINT);
          await response.body?.cancel();
          ready = true;
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
      if (!ready) throw new Error('isolated RustFS startup timed out');
      await init(credentials);
      const storage = new MediaStorage(credentials);
      const stored = await storage.put(productId, 'image/png', png);
      assert.deepEqual(await storage.read(productId, stored.objectId), png);
      await storage.delete(productId, stored.objectId);
    } finally {
      if (container) docker(['rm', '--force', container]);
    }
  },
);
