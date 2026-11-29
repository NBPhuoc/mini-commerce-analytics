import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { pilotVolumeMarkerCommand } from './runtime.mjs';

const postgres =
  'postgres@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73';
const rustfs =
  'rustfs/rustfs:1.0.7@sha256:69bd3c4d8d79b74723bfd68c9fbd9085155d4d4b44a5a136d87502f3075cc68c';

function docker(args, env = process.env) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    env,
    timeout: 30000,
  });
  assert.equal(result.status, 0, `docker ${args.slice(0, 2).join(' ')} failed`);
  return result.stdout.trim();
}

test(
  'fresh marked pilot storage starts pinned RustFS and becomes ready',
  { timeout: 30000 },
  async () => {
    const owner = randomBytes(16).toString('hex');
    const volume = `mec-rustfs-pilot-${owner}`;
    let created = false;
    let container;
    try {
      docker([
        'volume',
        'create',
        '--label',
        `com.mec.pilot-owner=${owner}`,
        '--label',
        'com.mec.pilot-role=storage',
        volume,
      ]);
      created = true;
      docker(
        pilotVolumeMarkerCommand({ storage: volume }, owner, postgres, true),
      );
      const env = {
        ...process.env,
        RUSTFS_ACCESS_KEY: `mec-${randomBytes(12).toString('hex')}`,
        RUSTFS_SECRET_KEY: randomBytes(32).toString('hex'),
      };
      container = docker(
        [
          'create',
          '--pull=never',
          '--label',
          `com.mec.recovery-run=${owner}`,
          '--mount',
          `type=volume,src=${volume},dst=/data`,
          '-p',
          '127.0.0.1::9000',
          '-e',
          'RUSTFS_ACCESS_KEY',
          '-e',
          'RUSTFS_SECRET_KEY',
          '-e',
          'RUSTFS_CONSOLE_ENABLE=false',
          '-e',
          'RUSTFS_ADDRESS=:9000',
          '-e',
          'RUSTFS_REGION=us-east-1',
          rustfs,
          '/data',
        ],
        env,
      );
      docker(['start', container]);
      const address = docker(['port', container, '9000/tcp']);
      const port = Number(address.slice(address.lastIndexOf(':') + 1));
      assert(port > 0);
      let ready = false;
      for (let attempt = 0; attempt < 40; attempt++) {
        const state = docker([
          'inspect',
          '--format',
          '{{.State.Status}}',
          container,
        ]);
        assert.notEqual(state, 'exited', 'RustFS exited during startup');
        try {
          const response = await fetch(
            `http://127.0.0.1:${port}/health/ready`,
            { signal: AbortSignal.timeout(500) },
          );
          if (response.ok) {
            ready = true;
            break;
          }
        } catch {
          /* RustFS may not be listening yet. */
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      assert(ready, 'RustFS did not become ready');
      docker(
        pilotVolumeMarkerCommand({ storage: volume }, owner, postgres, false),
      );
    } finally {
      if (container) docker(['rm', '-f', container]);
      if (created) docker(['volume', 'rm', volume]);
    }
  },
);
