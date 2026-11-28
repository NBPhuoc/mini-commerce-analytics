import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createDiagnosticsCaller } from './diagnostics-lifecycle-caller.mjs';
import {
  childEnvironment,
  waitWorkerMessage,
} from './diagnostics-worker-probe.mjs';

const monitor = fileURLToPath(
  new URL('./diagnostics-monitor.mjs', import.meta.url),
);
const worker = fileURLToPath(
  new URL('./diagnostics-worker-child.mjs', import.meta.url),
);

test('independent monitor reaches a real disabled child worker and sees shutdown', async () => {
  const env = childEnvironment(
    'postgresql://merchant_runtime:synthetic@127.0.0.1:45678/postgres',
  );
  delete env.MERCHANT_DATABASE_URL;
  env.MEC_PILOT_DIAGNOSTICS_PURGE = '0';
  const caller = createDiagnosticsCaller({
    operationTimeout: 15_000,
    childTimeout: 5_000,
  });
  const child = fork(worker, [], {
    env,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  await caller.withChild(child, async (exit) => {
    const ready = await waitWorkerMessage(
      child,
      caller.lifecycle,
      (value) => value?.type === 'ready',
      'worker ready',
    );
    const probe = async () =>
      (
        await caller.lifecycle.cli(
          process.execPath,
          [monitor, String(ready.port)],
          { name: 'independent monitor' },
        )
      )
        .toString('utf8')
        .trim();
    assert.equal(await probe(), 'unhealthy');
    const stopped = waitWorkerMessage(
      child,
      caller.lifecycle,
      (value) => value?.id === 1,
      'worker stop',
    );
    child.send({ id: 1, command: 'stop' });
    assert.equal((await stopped).type, 'stopped');
    await caller.waitForChild(exit, 5_000);
    assert.equal(await probe(), 'unreachable');
  });
});
