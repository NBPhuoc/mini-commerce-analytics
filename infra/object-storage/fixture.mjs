import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { init } from './init.mjs';
import { smoke } from './smoke.mjs';
import { expect, request } from './s3.mjs';
import lock from '../versions.lock.json' with { type: 'json' };

const pin = lock.images.rustfs;
const image = `${pin.repository}:${pin.tag}@${pin.digest}`;
const secret = () => randomBytes(24).toString('hex');
const env = {
  ...process.env,
  RUSTFS_ACCESS_KEY: secret(),
  RUSTFS_SECRET_KEY: secret(),
  S3_ACCESS_KEY: secret(),
  S3_SECRET_KEY: secret(),
  S3_BUCKET: 'mec-media',
  RUSTFS_CONSOLE_ENABLE: 'false',
};
const ids = [];
const existing = process.env.S3_ENDPOINT;
const sourceRoot = existing
  ? {
      access: process.env.RUSTFS_ACCESS_KEY,
      secret: process.env.RUSTFS_SECRET_KEY,
    }
  : { access: env.RUSTFS_ACCESS_KEY, secret: env.RUSTFS_SECRET_KEY };
if (
  existing &&
  (!sourceRoot.access ||
    !sourceRoot.secret ||
    !process.env.S3_ACCESS_KEY ||
    !process.env.S3_SECRET_KEY)
)
  throw new Error('Aspire fixture credentials are required');
function docker(args) {
  const result = spawnSync('docker', args, {
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`docker ${args[0]} failed`);
  return result.stdout.trim();
}
async function start() {
  const id = docker([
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
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('unexpected container id');
  ids.push(id);
  const port = docker(['port', id, '9000/tcp']).match(
    /127\.0\.0\.1:(\d+)/,
  )?.[1];
  if (!port) throw new Error('no loopback port');
  const endpoint = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${endpoint}/health/ready`)).ok) return endpoint;
    } catch {
      /* still starting */
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('RustFS startup timed out');
}
try {
  env.S3_ENDPOINT = existing || (await start());
  if (existing) {
    env.S3_ACCESS_KEY = process.env.S3_ACCESS_KEY;
    env.S3_SECRET_KEY = process.env.S3_SECRET_KEY;
  }
  env.RESTORE_S3_ENDPOINT = await start();
  if (!existing) {
    await init(env);
    await init(env);
  }
  await init({ ...env, S3_ENDPOINT: env.RESTORE_S3_ENDPOINT });
  env.OUTSIDE_BUCKET = `sp06-outside-${randomBytes(8).toString('hex')}`;
  const admin = { endpoint: new URL(env.S3_ENDPOINT), ...sourceRoot };
  const outside = '/' + env.OUTSIDE_BUCKET;
  await expect(
    await request(admin, 'PUT', outside),
    [200],
    'create outside fixture bucket',
  );
  try {
    await expect(
      await request(admin, 'PUT', outside + '/private', { body: 'fixture' }),
      [200],
      'create outside fixture object',
    );
    await smoke(env);
    console.log('Independent new Docker volume target passed');
  } finally {
    await expect(
      await request(admin, 'DELETE', outside + '/private'),
      [204],
      'delete outside fixture object',
    );
    await expect(
      await request(admin, 'DELETE', outside),
      [204],
      'delete outside fixture bucket',
    );
  }
} catch (error) {
  console.error(`Fixture failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  for (const id of ids) {
    try {
      docker(['rm', '--force', id]);
    } catch {
      console.error('Failed to remove disposable container');
      process.exitCode = 1;
    }
  }
}
