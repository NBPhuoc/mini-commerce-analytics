import assert from 'node:assert/strict';

export function parseM1Owner(output, runId) {
  assert.match(runId, /^[0-9a-f]{24}$/u);
  const match = /^([0-9a-f]{64}) true ([0-9a-f]{24})\s*$/u.exec(output);
  assert(match && match[2] === runId, 'M1 PostgreSQL ownership mismatch');
  return match[1];
}
