import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  failureDiagnostic,
  freshnessBaselineDiagnostic,
} from './diagnostics.mjs';
import { safeOutput } from './safe-output.mjs';
import { assertNoSecretsInOutput, inspectLogs } from './signals.mjs';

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

test('pipeline failure stages survive the safe wrapper without assertion data', () => {
  const secret = 'synthetic-secret-canary';
  const checks = [
    [
      'pipeline command output redaction',
      () => assertNoSecretsInOutput({ stdout: '', stderr: secret }, [secret]),
    ],
    ['pipeline run identifier', () => assert(undefined, secret)],
    [
      'pipeline alert log inspection',
      () => inspectLogs(JSON.stringify([{ message: secret }]), {}, [secret]),
    ],
    ['pipeline alert deadline', () => assert(false, secret)],
  ];
  for (const [stage, check] of checks) {
    let error;
    try {
      check();
    } catch (caught) {
      error = caught;
    }
    assert.equal(error?.code, 'ERR_ASSERTION');
    const output = safeOutput(failureDiagnostic(stage, error));
    assert.equal(
      output,
      `M6_ALERT_FAILURE ${JSON.stringify({ stage, category: 'assertion failed' })}`,
    );
    assert(!output.includes(secret));
  }
  assert.equal(
    safeOutput({
      type: 'failure',
      stage: secret,
      category: 'assertion failed',
    }),
    null,
  );
});

test('inventory failure stages survive the safe wrapper without assertion data', () => {
  const secret = 'synthetic-inventory-secret';
  const checks = [
    ['inventory identifier', () => assert.match(secret, /^[0-9a-f-]+$/u)],
    ['inventory baseline', () => assert.equal(secret, 0)],
    ['inventory adjustment response', () => assert.equal(409, 500, secret)],
    [
      'inventory alert log inspection',
      () => inspectLogs(JSON.stringify([{ message: secret }]), {}, [secret]),
    ],
    ['inventory alert deadline', () => assert(false, secret)],
    ['inventory rollback', () => assert.equal(secret, '-1:1')],
  ];
  for (const [stage, check] of checks) {
    assert.throws(check, (error) => {
      const output = safeOutput(failureDiagnostic(stage, error));
      assert.equal(
        output,
        `M6_ALERT_FAILURE ${JSON.stringify({ stage, category: 'assertion failed' })}`,
      );
      assert(!output.includes(secret));
      return true;
    });
  }
});

test('freshness diagnostics identify failed predicates without exposing state', () => {
  const secret = 'synthetic-freshness-secret';
  const state = { cursor: secret, tick: { status: 'SKIPPED', timestamp: 9 } };
  const event = freshnessBaselineDiagnostic(state, 10000);
  assert.deepEqual(event, {
    type: 'freshness-baseline',
    current: false,
    skipped: true,
    timestampValid: true,
    afterPublication: false,
  });
  const output = safeOutput(event);
  assert.match(output, /^M6_ALERT_FRESHNESS_BASELINE_DIAGNOSTIC /u);
  assert(!output.includes(secret));
  assert.equal(safeOutput({ ...event, extra: secret }), null);
  assert.equal(safeOutput({ ...event, current: secret }), null);
  assert.deepEqual(freshnessBaselineDiagnostic({}, 10000), {
    type: 'freshness-baseline',
    current: false,
    skipped: false,
    timestampValid: false,
    afterPublication: false,
  });
  for (const stage of [
    'freshness database identifier',
    'freshness sensor query',
    'freshness sensor response',
    'freshness sensor state',
    'freshness sensor count',
    'freshness baseline deadline',
    'freshness publication run',
    'freshness signal baseline',
    'freshness stale flag',
  ]) {
    assert.equal(
      safeOutput(
        failureDiagnostic(
          stage,
          new assert.AssertionError({ message: secret }),
        ),
      ),
      `M6_ALERT_FAILURE ${JSON.stringify({ stage, category: 'assertion failed' })}`,
    );
  }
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
