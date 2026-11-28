import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const label = 'com.mec.diagnostics-run';
const commandTimeoutMs = 90000;
const exitTimeoutMs = 5000;
const maxStdoutBytes = 1024 * 1024;

class DockerCommandError extends Error {}
class DiagnosticsInspectionError extends Error {}

function commandDetail(error) {
  return error instanceof DockerCommandError ||
    error instanceof DiagnosticsInspectionError
    ? `; ${error.message}`
    : '';
}

function executeDocker(args, { password, spawnDocker, timeoutMs, killWaitMs }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnDocker('docker', args, {
        windowsHide: true,
        env: { ...process.env, POSTGRES_PASSWORD: password },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      reject(new DockerCommandError(`docker ${args[0]} could not start`));
      return;
    }

    let stdout = '';
    let stdoutBytes = 0;
    let streamFailed = false;
    let termination;
    let settled = false;
    let timer;
    let killTimer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (termination) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }
      if (error) reject(error);
      else resolve(value);
    };
    const terminationError = (exited) =>
      new DockerCommandError(
        `docker ${args[0]} ${termination}; local CLI exit ${exited ? 'observed' : 'unconfirmed'}; daemon outcome uncertain`,
      );
    const terminate = (reason) => {
      if (termination || settled) return;
      termination = reason;
      clearTimeout(timer);
      killTimer = setTimeout(() => finish(terminationError(false)), killWaitMs);
      try {
        child.kill('SIGKILL');
      } catch {
        // An attempted kill is not proof of exit.
      }
      if (child.exitCode !== null || child.signalCode !== null)
        finish(terminationError(true));
    };
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      if (termination) return;
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes > maxStdoutBytes) terminate('exceeded stdout limit');
      else stdout += chunk;
    });
    child.stdout?.on('error', () => {
      streamFailed = true;
    });
    child.stderr?.on('data', () => {});
    child.stderr?.on('error', () => {
      streamFailed = true;
    });
    // Spawn and kill errors may contain command arguments or environment values.
    child.on('error', () => {
      streamFailed = true;
    });
    child.on('exit', () => {
      if (termination) finish(terminationError(true));
    });
    child.on('close', (code) => {
      if (termination) finish(terminationError(true));
      else if (code !== 0 || streamFailed) {
        const status =
          Number.isInteger(code) && code >= 0 && code <= 255
            ? ` with exit code ${code}`
            : '';
        finish(new DockerCommandError(`docker ${args[0]} failed${status}`));
      } else finish(null, stdout);
    });
    timer = setTimeout(() => terminate('timed out'), timeoutMs);
  });
}

export async function createDiagnosticsContainer({
  image,
  password,
  spawnDocker = spawn,
  timeoutMs = commandTimeoutMs,
  killWaitMs = exitTimeoutMs,
}) {
  const runId = randomBytes(16).toString('hex');
  const name = `mec-diagnostics-proof-${randomBytes(16).toString('hex')}`;
  const execute = (args) =>
    executeDocker(args, { password, spawnDocker, timeoutMs, killWaitMs });
  const inspect = async (id) => {
    const output = await execute(['container', 'inspect', id]);
    let containers;
    try {
      containers = JSON.parse(output);
    } catch {
      throw new DiagnosticsInspectionError(
        'container inspection returned invalid data',
      );
    }
    if (!Array.isArray(containers) || containers.length !== 1)
      throw new DiagnosticsInspectionError('invalid container inspection');
    const container = containers[0];
    if (container?.Id !== id)
      throw new DiagnosticsInspectionError('container ID changed');
    if (container?.Name !== `/${name}`)
      throw new DiagnosticsInspectionError('container name changed');
    if (container?.Config?.Labels?.[label] !== runId)
      throw new DiagnosticsInspectionError('container ownership changed');
  };
  const existing = (
    await execute([
      'container',
      'ls',
      '-a',
      '--no-trunc',
      '--filter',
      `name=^/${name}$`,
      '--format',
      '{{.ID}}',
    ])
  ).trim();
  if (existing !== '') throw new Error('diagnostics container name collision');

  let id;
  try {
    id = (
      await execute([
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
      ])
    ).trim();
    if (!/^[a-f0-9]{64}$/u.test(id))
      throw new DiagnosticsInspectionError('invalid container ID');
    await inspect(id);
  } catch (error) {
    throw new Error(
      `diagnostics launch uncertain; preserve resources and investigate name=${name} runId=${runId}${commandDetail(error)}`,
    );
  }

  let state = 'ready';
  const use = async (operation, action) => {
    if (state !== 'ready')
      throw new Error(
        `diagnostics container unavailable; preserve resources name=${name} id=${id} runId=${runId}`,
      );
    state = 'busy';
    try {
      const result = await action();
      state = operation === 'cleanup' ? 'removed' : 'ready';
      return result;
    } catch (error) {
      state = 'uncertain';
      throw new Error(
        `diagnostics ${operation} failed or is uncertain; preserve resources name=${name} id=${id} runId=${runId}${commandDetail(error)}`,
      );
    }
  };
  return {
    id,
    name,
    runId,
    port: () =>
      use('port', async () => {
        const output = await execute(['port', id, '5432/tcp']);
        const match =
          /^127\.0\.0\.1:([1-9][0-9]{0,4})(?:\r?\n)?(?![\s\S])/u.exec(output);
        if (!match || Number(match[1]) > 65535)
          throw new DiagnosticsInspectionError(
            'invalid container port mapping',
          );
        return match[1];
      }),
    cleanup: () =>
      use('cleanup', async () => {
        await inspect(id);
        await execute(['container', 'rm', '--force', id]);
      }),
  };
}
