import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const label = 'com.mec.diagnostics-run';

export function createDiagnosticsContainer({
  image,
  password,
  runDocker = spawnSync,
}) {
  const runId = randomBytes(16).toString('hex');
  const name = `mec-diagnostics-proof-${randomBytes(16).toString('hex')}`;
  const options = {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 90000,
    env: { ...process.env, POSTGRES_PASSWORD: password },
  };
  const execute = (args) => {
    const result = runDocker('docker', args, options);
    assert.equal(result.status, 0, `docker ${args[0]} failed or timed out`);
    return result.stdout.trim();
  };
  const inspect = (id) => {
    const containers = JSON.parse(execute(['container', 'inspect', id]));
    assert(
      Array.isArray(containers) && containers.length === 1,
      'invalid container inspection',
    );
    const container = containers[0];
    assert.equal(container.Id, id, 'container ID changed');
    assert.equal(container.Name, `/${name}`, 'container name changed');
    assert.equal(
      container.Config?.Labels?.[label],
      runId,
      'container ownership changed',
    );
  };
  const existing = execute([
    'container',
    'ls',
    '-a',
    '--no-trunc',
    '--filter',
    `name=^/${name}$`,
    '--format',
    '{{.ID}}',
  ]);
  assert.equal(existing, '', 'diagnostics container name collision');
  let id;
  try {
    id = execute([
      'run',
      '--pull=never',
      '-d',
      '--name',
      name,
      '--label',
      `${label}=${runId}`,
      '--tmpfs',
      '/var/lib/postgresql/data',
      '-e',
      'POSTGRES_PASSWORD',
      '-p',
      '127.0.0.1::5432',
      image,
    ]);
    assert(/^[a-f0-9]{64}$/u.test(id), 'invalid container ID');
    inspect(id);
  } catch (cause) {
    throw new Error(
      `diagnostics launch uncertain; preserve resources and investigate ${name}`,
      { cause },
    );
  }
  return {
    id,
    port() {
      return execute(['port', id, '5432/tcp']).split(':').at(-1);
    },
    cleanup() {
      inspect(id);
      execute(['container', 'rm', '--force', id]);
    },
  };
}
