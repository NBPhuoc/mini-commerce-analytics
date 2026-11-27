import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { containsSignal, countSignals, inspectLogs } from './signals.mjs';
import {
  freshSensorFailure,
  freshSensorStale,
  releaseAfterCleanup,
  verifyOwnedSession,
} from './ownership.mjs';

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

test('rejects canaries hidden by JSON escaping at every nesting level', () => {
  const escapedSecret = `\\u${secret.charCodeAt(0).toString(16).padStart(4, '0')}${secret.slice(1)}`;
  const nestedMessage = `{"payload":[{"credential":"${escapedSecret}"}]}`;
  const quotedSecret = `${secret.slice(0, 18)}"\\${secret.slice(18)}`;
  const logs = [
    JSON.stringify([{ message: nestedMessage }]),
    JSON.stringify([{ message: JSON.stringify({ inner: nestedMessage }) }]),
    JSON.stringify([{ message: `{"${escapedSecret}":"value"}` }]),
    JSON.stringify([{ message: quotedSecret }]),
  ];
  for (const raw of logs) {
    assert.throws(
      () => inspectLogs(raw, { event: 'x' }, [secret, quotedSecret]),
      (error) =>
        /leaked/.test(error.message) &&
        !error.message.includes(secret) &&
        !error.message.includes(quotedSecret),
    );
  }
});

test('does not confuse partial canaries or ordinary escaped log strings with leaks', () => {
  const signal = { event: 'safe' };
  const raw = JSON.stringify([
    {
      message: JSON.stringify({
        ...signal,
        parts: [secret.slice(0, 18), secret.slice(18)],
        note: 'escaped "quotes" and \\ paths',
        nested: JSON.stringify({ unrelated: 'no secret here' }),
      }),
    },
  ]);
  assert.equal(inspectLogs(raw, signal, [secret]), true);
});

test('requires the original session identity for every owner-only operation', () => {
  const owned = { appHostPid: 10, cliPid: 20 };
  assert.doesNotThrow(() => verifyOwnedSession([owned], owned));
  assert.throws(
    () => verifyOwnedSession([{ appHostPid: 11, cliPid: 20 }], owned),
    /replacement AppHost session/,
  );
  assert.throws(
    () => verifyOwnedSession([], owned),
    /replacement AppHost session/,
  );
});

test('only accepts a fresh skipped tick that records the publisher check failure', () => {
  const injectedAt = 100_000;
  assert.equal(
    freshSensorFailure(
      {
        cursor: 'check_failed',
        tick: { status: 'SKIPPED', timestamp: 101 },
      },
      injectedAt,
    ),
    true,
  );
  assert.equal(
    freshSensorFailure(
      {
        cursor: 'check_failed',
        tick: { status: 'SKIPPED', timestamp: 99 },
      },
      injectedAt,
    ),
    false,
  );
  assert.equal(
    freshSensorFailure(
      {
        cursor: 'current',
        tick: { status: 'SKIPPED', timestamp: 101 },
      },
      injectedAt,
    ),
    false,
  );
  assert.equal(
    freshSensorFailure(
      {
        cursor: 'check_failed',
        tick: { status: 'SUCCESS', timestamp: 101 },
      },
      injectedAt,
    ),
    false,
  );
});

test('releases the fixture lock only after safe startup or owned cleanup', async () => {
  const calls = [];
  await releaseAfterCleanup({
    cleanup: async () => calls.push('cleanup'),
    close: async () => calls.push('close'),
    remove: async () => calls.push('remove'),
    launchAttempted: false,
    launchCompleted: false,
  });
  assert.deepEqual(calls, ['cleanup', 'remove', 'close']);

  calls.length = 0;
  await releaseAfterCleanup({
    cleanup: async () => calls.push('cleanup'),
    close: async () => calls.push('close'),
    remove: async () => calls.push('remove'),
    launchAttempted: true,
    launchCompleted: false,
  });
  assert.deepEqual(calls, ['cleanup', 'close']);

  calls.length = 0;
  await releaseAfterCleanup({
    cleanup: async () => calls.push('cleanup'),
    close: async () => calls.push('close'),
    remove: async () => calls.push('remove'),
    launchAttempted: true,
    launchCompleted: true,
  });
  assert.deepEqual(calls, ['cleanup', 'remove', 'close']);

  calls.length = 0;
  await assert.rejects(
    releaseAfterCleanup({
      cleanup: async () => {
        calls.push('cleanup');
        throw new Error('cleanup failed');
      },
      close: async () => calls.push('close'),
      remove: async () => calls.push('remove'),
      launchAttempted: true,
      launchCompleted: true,
    }),
    /cleanup failed/,
  );
  assert.deepEqual(calls, ['cleanup', 'close']);
});

test('requires a new skipped stale-publication tick for the injected stale state', () => {
  assert.equal(
    freshSensorStale(
      {
        cursor: 'publication_stale',
        tick: { status: 'SKIPPED', timestamp: 101 },
      },
      100_000,
    ),
    true,
  );
  assert.equal(
    freshSensorStale(
      {
        cursor: 'current',
        tick: { status: 'SKIPPED', timestamp: 101 },
      },
      100_000,
    ),
    false,
  );
  assert.equal(
    freshSensorStale(
      {
        cursor: 'publication_stale',
        tick: { status: 'SKIPPED', timestamp: 99 },
      },
      100_000,
    ),
    false,
  );
});
