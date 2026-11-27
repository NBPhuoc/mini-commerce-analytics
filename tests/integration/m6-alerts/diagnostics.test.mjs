import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { failureDiagnostic } from './diagnostics.mjs';

test('reports command failure and repository stack locations without arbitrary error data', () => {
  const secret = 'sensitive-value-' + Math.random();
  const error = new Error('docker exec failed (ETIMEDOUT)');
  error.stack = `Error: ${secret}\n    at fn (file:///private/${secret}/tests/integration/m6-alerts/run.mjs:123:45)\n    at ${secret}`;
  error.cause = { payload: secret };
  const diagnostic = failureDiagnostic('initial pipeline publication', error);
  assert.match(diagnostic, /docker exec failed \(ETIMEDOUT\)/u);
  assert.match(diagnostic, /tests\/integration\/m6-alerts\/run\.mjs:123:45/u);
  assert(!diagnostic.includes(secret));
});

test('withholds assertion values, credentials, paths, and unrecognized messages', () => {
  const secret = 'private-' + Math.random();
  const error = new Error(`request failed ${secret}`);
  error.code = 'ERR_ASSERTION';
  error.stack = `AssertionError: ${secret}\n    at file:///other/${secret}:3:5`;
  const diagnostic = failureDiagnostic('cart and order', error);
  assert.match(diagnostic, /assertion failed/u);
  assert(!diagnostic.includes(secret));
  assert(!diagnostic.includes('/other/'));
});

test('unauthorized invocation exits nonzero with a safe diagnostic, without launching Full', () => {
  const result = spawnSync(
    process.execPath,
    ['tests/integration/m6-alerts/run.mjs'],
    {
      env: { ...process.env, MEC_M6_ALERT_FULL: '0' },
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /M6_ALERT_FAILURE.*authorization.*assertion failed/u,
  );
  assert.equal(result.stdout, '');
});
