import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { safeOutput } from './safe-output.mjs';

test('retains known failure stage even with frames and untrusted fields', () => {
  const secret = 'secret-canary-123';
  const record = `M6_ALERT_FAILURE ${JSON.stringify({ stage: 'graph startup', category: 'assertion failed', frames: [secret], extra: secret })}`;
  const output = safeOutput('', record, 1);
  assert.match(output, /"stage":"graph startup","category":"assertion failed"/u);
  assert(!output.includes(secret));
});

test('failed child without valid diagnostic emits unreported stage and hides raw output', () => {
  const output = safeOutput('', 'secret-canary-123\nM6_ALERT_FAILURE {"stage":"secret-canary-123"}', 1);
  assert.match(output, /"stage":"unreported"/u);
  assert.match(output, /Withheld nonempty lines: 2/u);
  assert(!output.includes('secret-canary-123'));
});

test('wrapper reports unauthorized execution safely without launching Full', () => {
  const result = spawnSync(process.execPath, ['tests/integration/m6-alerts/run-safe.mjs'], {
    encoding: 'utf8',
    env: { ...process.env, MEC_M6_ALERT_FULL: '0' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /"stage":"authorization"/u);
});
