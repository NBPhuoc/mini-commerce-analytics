import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failureDiagnostic } from './diagnostics.mjs';

test('classifies failures using bounded fields and never emits error data', () => {
  const secret = 'private-' + Math.random();
  const cases = [
    [new Error('docker exec failed (ETIMEDOUT)'), 'docker exec failed'],
    [new Error('docker psql failed (123456789)'), 'docker psql failed'],
    [
      new Error('docker psql failed (1): permission denied'),
      'docker psql failed',
    ],
    [
      new Error('docker psql failed (1): secret-canary'),
      'error details withheld',
    ],
    [
      Object.assign(new Error(secret), { code: 'ERR_ASSERTION' }),
      'assertion failed',
    ],
    [new DOMException(secret, 'TimeoutError'), 'operation timed out'],
    [new DOMException(secret, 'AbortError'), 'operation cancelled'],
    [new SyntaxError(secret), 'syntax error'],
    [
      new TypeError(secret, { cause: { code: 'ECONNRESET', message: secret } }),
      'transport connection reset',
    ],
    [new TypeError(secret, { cause: { code: secret } }), 'type error'],
    [new Error(secret), 'error details withheld'],
  ];
  for (const [error, category] of cases) {
    const event = failureDiagnostic('payment attempt request', error);
    assert.deepEqual(event, {
      type: 'failure',
      stage: 'payment attempt request',
      category,
    });
    assert(!JSON.stringify(event).includes(secret));
  }
  assert.equal(failureDiagnostic(secret, new Error(secret)).stage, 'unknown');
});

test('unauthorized fixture sends only structured failure and safe cleanup events', async () => {
  const { fork } = await import('node:child_process');
  const child = fork('tests/integration/m6-alerts/run.mjs', [], {
    env: { ...process.env, MEC_M6_ALERT_FULL: '0' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const events = [];
  let output = '';
  child.on('message', (event) => events.push(event));
  child.stdout.on('data', (data) => {
    output += data;
  });
  child.stderr.on('data', (data) => {
    output += data;
  });
  const status = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(status, 1);
  assert.deepEqual(events, [
    { type: 'failure', stage: 'authorization', category: 'assertion failed' },
    { type: 'cleanup', safe: true },
  ]);
  assert.equal(output, '');
});
