import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const monitor = fileURLToPath(
  new URL('./diagnostics-monitor.mjs', import.meta.url),
);
const worker = fileURLToPath(
  new URL('./diagnostics-worker-child.mjs', import.meta.url),
);

export function childEnvironment(databaseUrl) {
  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error('Invalid fixture database URL');
  }
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.username, 'merchant_runtime');
  assert.equal(url.pathname, '/postgres');
  assert(
    url.password && !url.search && !url.hash,
    'Invalid fixture database URL',
  );
  assert(
    /^\d+$/u.test(url.port) &&
      Number(url.port) >= 1 &&
      Number(url.port) <= 65535,
  );
  return {
    ...Object.fromEntries(
      ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']
        .filter((key) => process.env[key])
        .map((key) => [key, process.env[key]]),
    ),
    MERCHANT_DATABASE_URL: databaseUrl,
    MEC_PILOT_DIAGNOSTICS_PURGE: '1',
  };
}

export async function waitWorkerMessage(
  child,
  lifecycle,
  predicate,
  name,
  timeout,
) {
  let onMessage;
  let onExit;
  let onError;
  const message = new Promise((resolve, reject) => {
    onMessage = (value) => {
      if (predicate(value)) resolve(value);
    };
    onExit = () => reject(new Error('Worker exited before acknowledgement'));
    onError = () => reject(new Error('Worker process failed'));
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.once('error', onError);
  });
  try {
    return await lifecycle.bounded(message, name, timeout);
  } finally {
    child.off('message', onMessage);
    child.off('exit', onExit);
    child.off('error', onError);
  }
}

export async function verifyWorkerProbe({
  admin,
  caller,
  databaseUrl,
  protectedRows,
  expectedProtectedRows,
}) {
  const { lifecycle } = caller;
  const child = fork(worker, [], {
    env: childEnvironment(databaseUrl),
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  child.on('error', () => lifecycle.preserve());
  try {
    await caller.withChild(child, async (exit) => {
      const ready = await waitWorkerMessage(
        child,
        lifecycle,
        (value) => value?.type === 'ready',
        'worker bootstrap',
      );
      assert(
        Number.isInteger(ready.port) && ready.port >= 1 && ready.port <= 65535,
      );
      const port = ready.port;
      const probe = async () =>
        (
          await lifecycle.cli(process.execPath, [monitor, String(port)], {
            name: 'independent diagnostics monitor',
            env: Object.fromEntries(
              ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']
                .filter((key) => process.env[key])
                .map((key) => [key, process.env[key]]),
            ),
          })
        )
          .toString('utf8')
          .trim();
      let nextId = 0;
      const command = async (name) => {
        const id = ++nextId;
        const reply = waitWorkerMessage(
          child,
          lifecycle,
          (value) => value?.id === id,
          `worker ${name}`,
        );
        child.send({ id, command: name });
        return reply;
      };
      const runPurge = async () =>
        assert.equal((await command('purge')).type, 'done');
      assert.equal(await probe(), 'healthy');
      await admin.query(
        "INSERT INTO merchant.pilot_diagnostics (occurred_at,source,event,fields) VALUES (now() - interval '31 days','worker','worker.job.started','{}')",
      );
      await admin.query('BEGIN');
      await lifecycle.withCleanup(
        async () => {
          await admin.query(
            'SELECT id FROM merchant.pilot_diagnostics FOR UPDATE',
          );
          await runPurge();
          assert.equal(await probe(), 'unhealthy');
        },
        () => admin.query('ROLLBACK'),
      );
      await runPurge();
      assert.equal(await probe(), 'healthy');
      await admin.query(
        'REVOKE EXECUTE ON FUNCTION merchant.purge_pilot_diagnostics() FROM merchant_runtime',
      );
      await lifecycle.withCleanup(
        async () => {
          await runPurge();
          assert.equal(await probe(), 'unhealthy');
        },
        () =>
          admin.query(
            'GRANT EXECUTE ON FUNCTION merchant.purge_pilot_diagnostics() TO merchant_runtime',
          ),
      );
      await runPurge();
      assert.equal(await probe(), 'healthy');
      assert.deepEqual(await protectedRows(), expectedProtectedRows);
      const stopped = await command('stop');
      assert.equal(stopped.type, 'stopped');
      assert.equal(
        stopped.warningsSafe,
        true,
        'Worker emitted an unallowlisted warning',
      );
      await caller.waitForChild(exit, 5_000);
      assert.equal(await probe(), 'unreachable');
    });
  } catch (error) {
    lifecycle.preserve();
    throw error;
  }
}
