import { spawnSync } from 'node:child_process';
import { createCancellation } from './ownership.mjs';

const passes = [
  'M3 carts, quantity race and quote with zero-price SKU and positive fee',
  'M3 order creation, original deadline, durable lookup/replay and one reservation',
  'mock-provider outage produced a correlated payment alert',
  'injected Dagster failure reached its correlated redacted alert',
  'correlated inventory invariant signal and synthetic redaction',
  'injected stale publication produced a fresh correlated alert',
  'publisher outage produced a fresh Dagster alert without stopping event storage',
];
const mode = process.env.WRAPPER_TEST_MODE;
const send = (event) => process.send(event);

if (mode === 'permit-cancel' || mode === 'permit-grant') {
  const cancellation = createCancellation();
  try {
    await new Promise((resolve) =>
      process.send({ type: 'pass', name: passes[0] }, resolve),
    );
    if (mode === 'permit-cancel')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    await cancellation.permit();
    for (const name of passes.slice(1)) send({ type: 'pass', name });
    send({ type: 'cleanup', safe: true });
  } catch (error) {
    send({
      type: 'failure',
      stage: 'authorization',
      category:
        error.name === 'AbortError'
          ? 'operation cancelled'
          : 'error details withheld',
    });
    send({ type: 'cleanup', safe: !cancellation.uncertain });
    process.exitCode = 1;
  } finally {
    cancellation.dispose();
  }
} else if (mode === 'cancel') {
  process.on('message', (message) => {
    if (message.type === 'cancel' && message.signal === 'SIGINT') {
      send({
        type: 'failure',
        stage: 'cleanup',
        category: 'operation cancelled',
      });
      process.send({ type: 'cleanup', safe: true }, () => process.disconnect());
      process.exitCode = 1;
    }
  });
} else {
  if (mode === 'flood' || mode === 'forged') {
    process.stdout.write(
      'secret-canary\nPASS mock-provider outage produced a correlated payment alert\n',
    );
    process.stderr.write(
      'M6_ALERT_FAILURE {"stage":"authorization","category":"assertion failed"}\n',
    );
    if (mode === 'flood') {
      for (let i = 0; i < 80; i += 1)
        process.stdout.write('x'.repeat(1024 * 1024));
    }
    spawnSync(process.execPath, [
      '-e',
      'console.log("PASS injected Dagster failure reached its correlated redacted alert")',
    ]);
  }
  if (mode === 'signal' && process.platform !== 'win32')
    process.kill(process.pid, 'SIGTERM');
  if (mode === 'ipc-flood') {
    for (let i = 0; i < 100; i += 1) send({ type: 'pass', name: passes[0] });
  }
  if (mode !== 'missing' && mode !== 'forged')
    for (const name of passes) send({ type: 'pass', name });
  if (mode === 'invalid')
    send({
      type: 'failure',
      stage: 'authorization',
      category: 'assertion failed',
      secret: 'secret-canary',
    });
  if (mode === 'failure')
    send({
      type: 'failure',
      stage: 'graph startup',
      category: 'operation timed out',
    });
  if (mode === 'payment')
    send({
      type: 'payment',
      storefront: 'responded-2xx',
      merchantApi: 'unavailable',
      attempt: 'not-observed',
      alert: 'not-checked',
    });
  if (mode !== 'no-cleanup') send({ type: 'cleanup', safe: mode !== 'unsafe' });
  if (mode === 'status') process.exitCode = 23;
}
