import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withProviderRestore } from './provider-restore.mjs';

test('restores before a slow diagnostic and preserves the original failure', async () => {
  const original = new Error('request failed');
  const calls = [];
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  const result = withProviderRestore({
    run: async () => {
      calls.push('payment');
      throw original;
    },
    restore: () => calls.push('restore'),
    diagnose: async () => {
      calls.push('diagnose');
      await blocked;
    },
    reportRestoreFailure: () => assert.fail('unexpected restore failure'),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['payment', 'restore', 'diagnose']);
  release();
  await assert.rejects(result, (error) => error === original);
});

test('reports restore failure separately without replacing the payment failure', async () => {
  const original = new Error('request failed');
  const restoreError = new Error('restore failed');
  const calls = [];
  await assert.rejects(
    withProviderRestore({
      run: async () => {
        throw original;
      },
      restore: () => {
        calls.push('restore');
        throw restoreError;
      },
      reportRestoreFailure: (error) => {
        assert.equal(error, restoreError);
        calls.push('report');
      },
      diagnose: (error) => {
        assert.equal(error, original);
        calls.push('diagnose');
      },
    }),
    (error) => error === original,
  );
  assert.deepEqual(calls, ['restore', 'report', 'diagnose']);
});

test('propagates restore failure after a successful operation without diagnostics', async () => {
  const restoreError = new Error('restore failed');
  await assert.rejects(
    withProviderRestore({
      run: async () => {},
      restore: () => {
        throw restoreError;
      },
      diagnose: () => assert.fail('unexpected diagnostic'),
      reportRestoreFailure: (error) => assert.equal(error, restoreError),
    }),
    (error) => error === restoreError,
  );
});

test('reports restore failure even when the operation succeeded', async () => {
  const restoreError = new Error('restore failed');
  const reported = [];
  await assert.rejects(
    withProviderRestore({
      run: async () => {},
      restore: () => {
        throw restoreError;
      },
      diagnose: () => assert.fail('unexpected diagnostic'),
      reportRestoreFailure: (error) => reported.push(error),
    }),
    (error) => error === restoreError,
  );
  assert.deepEqual(reported, [restoreError]);
});
