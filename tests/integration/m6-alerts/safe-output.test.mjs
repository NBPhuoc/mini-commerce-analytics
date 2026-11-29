import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { safeOutput } from './safe-output.mjs';

const driver = fileURLToPath(
  new URL('./wrapper-test-driver.mjs', import.meta.url),
);
function run(mode) {
  return spawnSync(process.execPath, [driver], {
    encoding: 'utf8',
    env: { ...process.env, WRAPPER_TEST_MODE: mode },
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  });
}

test('accepts only exact schemas and fixed literal values', () => {
  assert.match(
    safeOutput({
      type: 'failure',
      stage: 'graph startup',
      category: 'docker exec failed',
    }),
    /graph startup/u,
  );
  assert.equal(
    safeOutput({
      type: 'failure',
      stage: 'graph startup',
      category: 'docker exec failed',
      secret: 'secret-canary',
    }),
    null,
  );
  assert.equal(safeOutput({ type: 'pass', name: 'secret-canary' }), null);
  assert.equal(safeOutput({ type: 'cleanup', safe: 'true' }), null);
  assert.equal(safeOutput(null), null);
});

test('discards forged logs and large streams while accepting fixture IPC', () => {
  const result = run('flood');
  assert.equal(result.status, 0);
  assert(!result.stdout.includes('secret-canary'));
  assert(!result.stderr.includes('secret-canary'));
  assert.equal((result.stdout.match(/PASS /gu) ?? []).length, 7);
  assert(!result.stdout.includes('M6_ALERT_FAILURE'));
  assert.match(result.stdout, /M6_ALERT_CLEANUP safe/u);
});

test('bounds output and fails closed for an IPC event flood', () => {
  const result = run('ipc-flood');
  assert.equal(result.status, 1);
  assert.equal((result.stdout.match(/PASS /gu) ?? []).length, 64);
  assert.match(result.stdout, /M6_ALERT_CLEANUP unsafe/u);
  assert.match(result.stderr, /invalid IPC/u);
});

test('preserves sanitized payment and failure categories', () => {
  const payment = run('payment');
  assert.equal(payment.status, 0);
  assert.match(
    payment.stdout,
    /"attempt":"not-observed","alert":"not-checked"/u,
  );
  const failure = run('failure');
  assert.equal(failure.status, 1);
  assert.match(
    failure.stdout,
    /"stage":"graph startup","category":"operation timed out"/u,
  );
});

test('requires all passes and proven safe cleanup even on zero exit', () => {
  for (const mode of ['missing', 'forged', 'no-cleanup', 'unsafe', 'invalid']) {
    const result = run(mode);
    assert.equal(result.status, 1, mode);
    if (!['missing', 'forged'].includes(mode))
      assert.match(result.stdout, /M6_ALERT_CLEANUP unsafe/u);
    assert(!result.stdout.includes('secret-canary'));
    assert(!result.stderr.includes('secret-canary'));
  }
});

test('propagates the child exit status', () => {
  const result = run('status');
  assert.equal(result.status, 23);
  assert.match(result.stderr, /child exit status 23/u);
});

test(
  'reports child signal and uncertain cleanup',
  { skip: process.platform === 'win32' },
  () => {
    const result = run('signal');
    assert.equal(result.status, 143);
    assert.match(result.stderr, /child terminated by signal 15/u);
    assert.match(result.stdout, /M6_ALERT_CLEANUP unsafe/u);
  },
);

test('cancellation reaches fixture over IPC and waits for cleanup', () => {
  const result = run('cancel');
  assert.equal(result.status, 130);
  assert.match(result.stdout, /"category":"operation cancelled"/u);
  assert.match(result.stdout, /M6_ALERT_CLEANUP safe/u);
  assert.match(result.stderr, /cancelled SIGINT/u);
});

test('parent grants forward work when no cancellation is pending', () => {
  const result = run('permit-grant');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /M6_ALERT_CLEANUP safe/u);
});

test('real IPC cancellation queued during blocking authorization denies the next mutation', () => {
  const result = run('permit-cancel');
  assert.equal(result.status, 130);
  assert.match(result.stdout, /"category":"operation cancelled"/u);
  assert.match(result.stdout, /M6_ALERT_CLEANUP safe/u);
  assert.doesNotMatch(result.stdout, /M3 order creation/u);
});

test('wrapper reports unauthorized execution without launching Full', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./run-safe.mjs', import.meta.url))],
    {
      encoding: 'utf8',
      env: { ...process.env, MEC_M6_ALERT_FULL: '0' },
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stdout, /"stage":"authorization"/u);
});
