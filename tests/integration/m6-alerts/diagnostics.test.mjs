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

test('classifies timeout and parsing failures without exposing error details', () => {
  const secret = 'private-' + Math.random();
  for (const [error, category] of [
    [new DOMException(secret, 'TimeoutError'), 'operation timed out'],
    [new SyntaxError(secret), 'syntax error'],
    [new TypeError(secret), 'type error'],
    [new DOMException(secret, 'OtherError'), 'error details withheld'],
  ]) {
    error.stack = secret;
    const diagnostic = failureDiagnostic('payment attempt request', error);
    assert.equal(
      JSON.parse(diagnostic.slice('M6_ALERT_FAILURE '.length)).category,
      category,
    );
    assert(!diagnostic.includes(secret));
  }
});

test('reports only allowlisted transport causes and never their details', () => {
  const secret = 'private-' + Math.random();
  for (const [code, category] of [
    ['ECONNREFUSED', 'transport connection refused'],
    ['ECONNRESET', 'transport connection reset'],
    ['UND_ERR_SOCKET', 'transport socket error'],
    ['UND_ERR_CONNECT_TIMEOUT', 'transport connect timeout'],
    [secret, 'type error'],
    ['ECONNRESET ' + secret, 'type error'],
  ]) {
    const error = new TypeError(secret, {
      cause: { code, message: secret, address: secret, payload: secret },
    });
    error.stack = secret;
    const diagnostic = failureDiagnostic('payment attempt request', error);
    assert.equal(
      JSON.parse(diagnostic.slice('M6_ALERT_FAILURE '.length)).category,
      category,
    );
    assert.equal(
      JSON.parse(diagnostic.slice('M6_ALERT_FAILURE '.length)).causeCode,
      code === 'ECONNREFUSED' ||
        code === 'ECONNRESET' ||
        code === 'UND_ERR_SOCKET' ||
        code === 'UND_ERR_CONNECT_TIMEOUT'
        ? code
        : undefined,
    );
    assert(!diagnostic.includes(secret));
  }
  const unrelated = new Error(secret, { cause: { code: 'ECONNRESET' } });
  assert.equal(
    JSON.parse(
      failureDiagnostic('payment attempt request', unrelated).slice(17),
    ).category,
    'error details withheld',
  );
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
