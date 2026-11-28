import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createDiagnosticsCaller } from './diagnostics-lifecycle-caller.mjs';
import {
  childEnvironment,
  waitWorkerMessage,
} from './diagnostics-worker-probe.mjs';

test('worker environment omits inherited secrets and rejects non-loopback targets', () => {
  process.env.TEST_INHERITED_SECRET = 'do-not-inherit';
  try {
    const env = childEnvironment(
      'postgresql://merchant_runtime:synthetic@127.0.0.1:45678/postgres',
    );
    assert.equal(env.TEST_INHERITED_SECRET, undefined);
    assert.equal(env.MEC_PILOT_DIAGNOSTICS_PURGE, '1');
    assert.throws(() =>
      childEnvironment(
        'postgresql://merchant_runtime:x@example.com:45678/postgres',
      ),
    );
    assert.throws(() =>
      childEnvironment('postgresql://postgres:x@127.0.0.1:45678/postgres'),
    );
    assert.throws(() =>
      childEnvironment(
        'postgresql://merchant_runtime:x@127.0.0.1:45678/postgres?host=example.com',
      ),
    );
  } finally {
    delete process.env.TEST_INHERITED_SECRET;
  }
});

test('bootstrap timeout kills the worker before a delayed outside request and preserves its container', async () => {
  let hits = 0;
  let cleaned = false;
  const server = createServer((_request, response) => {
    hits++;
    response.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const caller = createDiagnosticsCaller({
    operationTimeout: 50,
    childTimeout: 5000,
  });
  let child;
  try {
    await assert.rejects(
      caller.lifecycle.run(
        () => ({
          name: 'synthetic-container',
          cleanup: async () => {
            cleaned = true;
          },
        }),
        async () => {
          child = fork(
            fileURLToPath(
              new URL('./diagnostics-delayed-child.mjs', import.meta.url),
            ),
            [],
            {
              env: {
                ...childEnvironment(
                  'postgresql://merchant_runtime:synthetic@127.0.0.1:45678/postgres',
                ),
                TEST_CANARY_URL: `http://127.0.0.1:${port}/`,
              },
              stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            },
          );
          await caller.withChild(child, () =>
            waitWorkerMessage(
              child,
              caller.lifecycle,
              (value) => value?.type === 'ready',
              'worker bootstrap',
              50,
            ),
          );
        },
      ),
    );
    assert(child.exitCode !== null || child.signalCode !== null);
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(hits, 0);
    assert.equal(cleaned, false);
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

for (const mode of ['disconnect', 'deadline']) {
  test(`worker exits if ${mode} occurs during a hung shutdown`, async () => {
    const caller = createDiagnosticsCaller({
      operationTimeout: 5_000,
      childTimeout: 5_000,
    });
    const child = fork(
      fileURLToPath(
        new URL('./diagnostics-hanging-child.mjs', import.meta.url),
      ),
      [],
      {
        env: childEnvironment(
          'postgresql://merchant_runtime:synthetic@127.0.0.1:45678/postgres',
        ),
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      },
    );
    await caller.withChild(child, async (exit) => {
      await waitWorkerMessage(
        child,
        caller.lifecycle,
        (value) => value?.type === 'ready',
        'child ready',
      );
      const stopping = waitWorkerMessage(
        child,
        caller.lifecycle,
        (value) => value?.type === 'stopping',
        'child stopping',
      );
      child.send({ command: 'stop' });
      await stopping;
      if (mode === 'disconnect') child.disconnect();
      const result = await caller.lifecycle.bounded(exit, 'guarded child exit');
      assert.equal(result.code, 1);
    });
  });
}
