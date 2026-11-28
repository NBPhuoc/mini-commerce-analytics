import assert from 'node:assert/strict';
import test from 'node:test';
import { startupDiagnostics } from './startup-diagnostics.mjs';

test('startup diagnostics expose only fixed classifications, not resource data or logs', () => {
  const secret = 'private-token-and-path';
  const snapshot = JSON.stringify({
    resources: [
      { displayName: 'oltp-init', state: 'Finished', exitCode: 0 },
      { displayName: 'merchant-migrate', state: 'Exited', exitCode: 17 },
      {
        displayName: 'merchant-api',
        state: 'FailedToStart',
        healthStatus: secret,
        exitCode: secret,
      },
      { displayName: secret, state: secret },
    ],
  });
  const result = startupDiagnostics(
    () => snapshot,
    (name) =>
      name === 'merchant-api'
        ? `ERR_MODULE_NOT_FOUND ${secret}`
        : `ECONNREFUSED ${secret}`,
  ).join('\n');
  assert.match(result, /oltp-init state=Finished health=unknown exit=zero/);
  assert.match(
    result,
    /merchant-migrate state=Exited health=unknown exit=nonzero errors=connection-refused/,
  );
  assert.match(
    result,
    /merchant-api state=FailedToStart health=unknown exit=unavailable errors=module-not-found/,
  );
  assert.doesNotMatch(result, new RegExp(secret));
});

test('unavailable or malformed diagnostic commands fail closed', () => {
  assert.deepEqual(
    startupDiagnostics(
      () => '{secret',
      () => '',
    ),
    ['Aspire startup diagnostics: resource-snapshot-unavailable'],
  );
  const lines = startupDiagnostics(
    () => JSON.stringify({ resources: [{ displayName: 'merchant-api' }] }),
    () => {
      throw new Error('private output');
    },
  );
  assert.match(
    lines.find((line) => line.includes('merchant-api')),
    /errors=logs-unavailable/,
  );
  assert.doesNotMatch(lines.join('\n'), /private output/);
});
