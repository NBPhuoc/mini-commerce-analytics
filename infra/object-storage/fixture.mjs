import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { init } from './init.mjs';
import { smoke } from './smoke.mjs';
import { expect, request } from './s3.mjs';

const image = 'rustfs/rustfs:1.0.7@sha256:69bd3c4d8d79b74723bfd68c9fbd9085155d4d4b44a5a136d87502f3075cc68c';
const secret = () => randomBytes(24).toString('hex');
const env = { ...process.env, RUSTFS_ACCESS_KEY: secret(), RUSTFS_SECRET_KEY: secret(), S3_ACCESS_KEY: secret(), S3_SECRET_KEY: secret(), S3_BUCKET: 'mec-media', RUSTFS_CONSOLE_ENABLE: 'false' };
const ids = [];
function docker(args) {
  const result = spawnSync('docker', args, { env, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`docker ${args[0]} failed`);
  return result.stdout.trim();
}
async function start() {
  const id = docker(['run', '--detach', '--rm', '--platform', 'linux/amd64', '-p', '127.0.0.1::9000', '-e', 'RUSTFS_ACCESS_KEY', '-e', 'RUSTFS_SECRET_KEY', '-e', 'RUSTFS_CONSOLE_ENABLE', image]);
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('unexpected container id');
  ids.push(id);
  const port = docker(['port', id, '9000/tcp']).match(/127\.0\.0\.1:(\d+)/)?.[1];
  if (!port) throw new Error('no loopback port');
  const endpoint = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${endpoint}/health`)).status < 500) return endpoint; } catch { /* still starting */ }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('RustFS startup timed out');
}
try {
  env.S3_ENDPOINT = await start();
  env.RESTORE_S3_ENDPOINT = await start();
  await init(env);
  await init(env);
  await init({ ...env, S3_ENDPOINT: env.RESTORE_S3_ENDPOINT });
  env.OUTSIDE_BUCKET = `sp06-outside-${randomBytes(8).toString('hex')}`;
  await expect(await request({ endpoint: new URL(env.S3_ENDPOINT), access: env.RUSTFS_ACCESS_KEY, secret: env.RUSTFS_SECRET_KEY }, 'PUT', `/${env.OUTSIDE_BUCKET}`), [200], 'create outside fixture bucket');
  await smoke(env);
  console.log('Disposable pinned source and independent new Docker volume target passed; bootstrap repeated');
} catch (error) {
  console.error(`Fixture failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  for (const id of ids) {
    try { docker(['rm', '--force', id]); } catch { console.error('Failed to remove disposable container'); process.exitCode = 1; }
  }
}
