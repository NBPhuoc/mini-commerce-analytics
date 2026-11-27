import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { containsSignal, countSignals, inspectLogs } from './signals.mjs';

const secret = randomUUID();

test('matches structured nested application logs by event and exact correlation', () => {
  const logs = JSON.stringify([
    {
      message: JSON.stringify({
        event: 'inventory.invariant_violation',
        sku_id: 'sku-a',
        correlation_id: 'run-a',
      }),
    },
  ]);
  assert(
    inspectLogs(
      logs,
      {
        event: 'inventory.invariant_violation',
        sku_id: 'sku-a',
        correlation_id: 'run-a',
      },
      [secret],
    ),
  );
  assert(
    !inspectLogs(
      logs,
      {
        event: 'inventory.invariant_violation',
        sku_id: 'sku-a',
        correlation_id: 'run-b',
      },
      [secret],
    ),
  );
  assert(
    !containsSignal(
      { message: 'inventory.invariant_violation' },
      { event: 'inventory.invariant_violation' },
    ),
  );
});

test('counts only newly observed matching records', () => {
  const signal = { event: 'pipeline_freshness_check_failed' };
  const baseline = JSON.stringify([{ message: JSON.stringify(signal) }]);
  const after = JSON.stringify([
    { message: JSON.stringify(signal) },
    { message: JSON.stringify({ event: 'other' }) },
    { message: JSON.stringify(signal) },
  ]);
  assert.equal(countSignals(baseline, signal), 1);
  assert.equal(countSignals(after, signal), 2);
  assert.throws(() => countSignals('{}', signal), /must be an array/);
});

test('rejects invalid log format, missing canaries and secret leakage without exposing the secret', () => {
  assert.throws(
    () => inspectLogs('not json', { event: 'x' }, [secret]),
    /not JSON/,
  );
  assert.throws(
    () => inspectLogs('[]', { event: 'x' }, []),
    /canaries required/,
  );
  assert.throws(
    () =>
      inspectLogs(JSON.stringify([{ message: secret }]), { event: 'x' }, [
        secret,
      ]),
    (error) => !error.message.includes(secret) && /leaked/.test(error.message),
  );
});
