import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  assertNoSecretsInOutput,
  containsSignal,
  hasNewSignal,
  inspectLogs,
  signalIdentities,
} from './signals.mjs';
import {
  freshSensorFailure,
  freshSensorStale,
  releaseAfterCleanup,
  verifyOwnedSession,
} from './ownership.mjs';

const secret = randomUUID();

test('detects a bare guest-cart token independently of its cookie name', () => {
  const cookie = `guestCart=${secret}`;
  const logs = JSON.stringify([{ event: 'x', message: secret }]);
  assert.equal(inspectLogs(logs, { event: 'x' }, [cookie]), true);
  assert.throws(
    () => inspectLogs(logs, { event: 'x' }, [cookie, secret]),
    /leaked/,
  );
});

test('checks stdout and stderr without exposing a leaked canary', () => {
  for (const output of [
    { stdout: `RuntimeError: ${secret}`, stderr: 'safe error output' },
    { stdout: 'safe output', stderr: `RuntimeError: ${secret}` },
  ]) {
    assert.throws(
      () => assertNoSecretsInOutput(output, [secret]),
      (error) =>
        /leaked/.test(error.message) && !error.message.includes(secret),
    );
  }
  assert.doesNotThrow(() =>
    assertNoSecretsInOutput(
      { stdout: 'safe output', stderr: 'safe error output' },
      [secret],
    ),
  );
});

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

test('matches named Dagster sensor messages without accepting malformed or unrelated lines', () => {
  const signal = { event: 'pipeline_failure', run_id: 'run-a' };
  const line = `2026-11-28 12:00:00 +0000 - dagster - ERROR - repo - operational_pipeline_failure_delivery - ${JSON.stringify(signal)}`;
  const logs = JSON.stringify([{ content: line }]);
  assert(inspectLogs(logs, signal, [secret]));
  assert(!inspectLogs(logs, { ...signal, run_id: 'run-b' }, [secret]));
  assert(!containsSignal(line.replace('failure_delivery', 'other'), signal));
  assert(!containsSignal(`unrelated - ${line}`, signal));
  assert(!containsSignal(line.replace(' - dagster - ', ' - other - '), signal));
  assert(!containsSignal(`${line} trailing`, signal));
  assert.throws(
    () =>
      inspectLogs(JSON.stringify([{ content: `${line} ${secret}` }]), signal, [
        secret,
      ]),
    /secret leaked/,
  );
});

test('identifies new matching records when a bounded log tail rolls over', () => {
  const signal = { event: 'pipeline_freshness_check_failed' };
  const record = (timestamp, payload = signal) => ({
    resourceName: 'dagster-code',
    timestamp,
    content: JSON.stringify(payload),
    isError: true,
  });
  const old = record('2026-01-01T00:00:00.000Z');
  const recent = record('2026-01-01T00:00:01.000Z');
  const unrelated = record('2026-01-01T00:00:02.000Z', { event: 'other' });
  const baseline = signalIdentities(JSON.stringify([old, unrelated]), signal);
  assert.equal(
    hasNewSignal(JSON.stringify([unrelated, old]), signal, baseline),
    false,
  );
  assert.equal(
    hasNewSignal(JSON.stringify([unrelated, recent]), signal, baseline),
    true,
  );
  assert.equal(
    hasNewSignal(
      JSON.stringify({ logs: [unrelated, recent] }),
      signal,
      baseline,
    ),
    true,
  );
  assert.throws(() => signalIdentities('{}', signal), /must be an array/);
  assert.throws(
    () =>
      signalIdentities(
        JSON.stringify([{ content: JSON.stringify(signal) }]),
        signal,
      ),
    /requires timestamp/,
  );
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

test('rejects escaped canaries embedded in mixed text and nested escaped payloads', () => {
  const escaped = `\\u${secret.charCodeAt(0).toString(16).padStart(4, '0')}${secret.slice(1)}`;
  const mixed = `prefix credential=${escaped} suffix`;
  const nested = `prefix ${JSON.stringify({ payload: mixed })} suffix`;
  for (const message of [
    mixed,
    nested,
    `prefix ${JSON.stringify(nested)} suffix`,
  ]) {
    assert.throws(
      () =>
        inspectLogs(JSON.stringify([{ message }]), { event: 'x' }, [secret]),
      (error) =>
        /leaked/.test(error.message) && !error.message.includes(secret),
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
  assert.deepEqual(calls, ['cleanup', 'close', 'remove']);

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
  assert.deepEqual(calls, ['cleanup', 'close', 'remove']);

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
