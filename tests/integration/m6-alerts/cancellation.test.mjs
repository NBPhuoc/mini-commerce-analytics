import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  cancellationCheckpoint,
  createCancellation,
  releaseAlertLock,
  releaseAfterCleanup,
  trackForwardMutation,
} from './ownership.mjs';
import { withProviderRestore } from './provider-restore.mjs';

test('IPC cancellation interrupts a pending wait and restores before cleanup', async () => {
  const source = new EventEmitter();
  const cancellation = createCancellation(source);
  const calls = [];
  const result = withProviderRestore({
    run: async () => {
      calls.push('run');
      await delay(60_000, undefined, { signal: cancellation.signal });
      calls.push('mutation');
    },
    restore: () => calls.push('restore'),
    diagnose: () => calls.push('diagnose'),
    reportRestoreFailure: () => assert.fail('unexpected restore failure'),
  });
  source.emit('message', { type: 'cancel', signal: 'SIGTERM' });
  await assert.rejects(result, { name: 'AbortError' });
  assert.deepEqual(calls, ['run', 'restore', 'diagnose']);
  assert.equal(cancellation.uncertain, false);
  cancellation.dispose();
});

test('a cancellation arriving during an uninterruptible operation stops the next mutation', async () => {
  const source = new EventEmitter();
  const cancellation = createCancellation(source);
  let finish;
  const operation = new Promise((resolve) => {
    finish = resolve;
  });
  const calls = [];
  const result = withProviderRestore({
    run: async () => {
      await operation;
      cancellation.signal.throwIfAborted();
      calls.push('mutation');
    },
    restore: () => calls.push('restore'),
    diagnose: () => {},
    reportRestoreFailure: () => assert.fail('unexpected restore failure'),
  });
  source.emit('message', { type: 'cancel', signal: 'SIGINT' });
  finish();
  await assert.rejects(result, { name: 'AbortError' });
  assert.deepEqual(calls, ['restore']);
  cancellation.dispose();
});

test('queued cancellation after synchronous authorization blocks the next mutation', async () => {
  const source = new EventEmitter();
  const cancellation = createCancellation(source);
  const calls = [];
  try {
    function authorize() {
      calls.push('authorize');
      setImmediate(() =>
        source.emit('message', { type: 'cancel', signal: 'SIGTERM' }),
      );
    }
    async function forward() {
      authorize();
      await cancellationCheckpoint(cancellation);
      calls.push('mutation');
    }
    await assert.rejects(forward(), { name: 'AbortError' });
    assert.deepEqual(calls, ['authorize']);
  } finally {
    cancellation.dispose();
  }
});

test('IPC permits require matching grants and support concurrent requests', async () => {
  const source = new EventEmitter();
  source.connected = true;
  const sent = [];
  source.send = (message, callback) => {
    sent.push(message);
    callback();
  };
  const cancellation = createCancellation(source);
  try {
    let firstGranted = false;
    const first = cancellation.permit().then(() => {
      firstGranted = true;
    });
    const second = cancellation.permit();
    assert.deepEqual(sent, [
      { type: 'permit-request', id: 1 },
      { type: 'permit-request', id: 2 },
    ]);
    source.emit('message', { type: 'permit', id: 1, extra: true });
    source.emit('message', { type: 'permit', id: 2 });
    await second;
    assert.equal(firstGranted, false);
    source.emit('message', { type: 'permit', id: 1 });
    await first;
    assert.equal(firstGranted, true);
  } finally {
    cancellation.dispose();
  }
});

test('IPC cancellation rejects a pending permit without marking a dispatch uncertain', async () => {
  const source = new EventEmitter();
  source.connected = true;
  source.send = (_message, callback) => callback();
  const cancellation = createCancellation(source);
  try {
    const permit = cancellation.permit();
    source.emit('message', { type: 'cancel', signal: 'SIGTERM' });
    await assert.rejects(permit, { name: 'AbortError' });
    assert.equal(cancellation.uncertain, false);
  } finally {
    cancellation.dispose();
  }
});

test('IPC disconnect rejects pending permits and requires lock retention', async () => {
  const source = new EventEmitter();
  source.connected = true;
  source.send = (_message, callback) => callback();
  const cancellation = createCancellation(source);
  try {
    const permit = cancellation.permit();
    source.emit('disconnect');
    await assert.rejects(permit, { name: 'AbortError' });
    assert.equal(cancellation.uncertain, true);
  } finally {
    cancellation.dispose();
  }
});

test('failed dispatched SQL retains the lock without racing restoration', async () => {
  const cancellation = createCancellation(new EventEmitter());
  let finishServer;
  const server = new Promise((resolve) => {
    finishServer = resolve;
  });
  let restored = false;
  let removed = false;
  try {
    await assert.rejects(
      trackForwardMutation(cancellation, async (markDispatched) => {
        markDispatched();
        void server;
        throw new Error('SQL client timed out');
      }),
      /timed out/u,
    );
    if (!cancellation.uncertain) restored = true;
    const safe = await releaseAlertLock({
      cleanup: async () => {},
      close: async () => {},
      remove: async () => {
        removed = true;
      },
      launchAttempted: true,
      launchCompleted: true,
      cancellation,
      restorationSafe: () => true,
    });
    assert.equal(restored, false);
    assert.equal(safe, false);
    assert.equal(removed, false);
    finishServer();
    await server;
  } finally {
    cancellation.dispose();
  }
});

test('ignores malformed cancellation messages', () => {
  const source = new EventEmitter();
  const cancellation = createCancellation(source);
  for (const message of [
    null,
    { type: 'cancel', signal: 'SIGKILL' },
    { type: 'cancel', signal: 'SIGTERM', extra: true },
    { type: 'other', signal: 'SIGTERM' },
  ])
    source.emit('message', message);
  assert.equal(cancellation.signal.aborted, false);
  cancellation.dispose();
});
test('direct signals and disconnected parent retain lock after cleanup', async () => {
  for (const event of ['SIGINT', 'SIGTERM', 'disconnect']) {
    const source = new EventEmitter();
    const cancellation = createCancellation(source);
    const calls = [];
    source.emit(event);
    assert.equal(cancellation.signal.aborted, true);
    const safe = await releaseAfterCleanup({
      cleanup: () => calls.push('cleanup'),
      close: () => calls.push('close'),
      remove: () => calls.push('remove'),
      launchAttempted: true,
      launchCompleted: true,
      retainLock: () => cancellation.uncertain,
    });
    assert.equal(safe, false);
    assert.deepEqual(calls, ['cleanup', 'close']);
    cancellation.dispose();
  }
});

test('restore failure retains lock even if graph cleanup succeeds', async () => {
  let unsafe = false;
  const original = new Error('payment failed');
  const calls = [];
  await assert.rejects(
    withProviderRestore({
      run: () => {
        throw original;
      },
      restore: () => {
        throw new Error('restore failed');
      },
      reportRestoreFailure: () => {
        unsafe = true;
      },
      diagnose: () => {},
    }),
    (error) => error === original,
  );
  const safe = await releaseAfterCleanup({
    cleanup: () => calls.push('cleanup'),
    close: () => calls.push('close'),
    remove: () => calls.push('remove'),
    launchAttempted: true,
    launchCompleted: true,
    retainLock: () => unsafe,
  });
  assert.equal(safe, false);
  assert.deepEqual(calls, ['cleanup', 'close']);
});

test('partial startup and cleanup or close failures never remove lock', async () => {
  for (const mode of ['partial', 'cleanup', 'close']) {
    const calls = [];
    const action = releaseAfterCleanup({
      cleanup: () => {
        calls.push('cleanup');
        if (mode === 'cleanup') throw new Error(mode);
      },
      close: () => {
        calls.push('close');
        if (mode === 'close') throw new Error(mode);
      },
      remove: () => calls.push('remove'),
      launchAttempted: true,
      launchCompleted: mode !== 'partial',
    });
    if (mode === 'partial') assert.equal(await action, false);
    else await assert.rejects(action);
    assert.deepEqual(calls, ['cleanup', 'close']);
  }
});
test('cancellation during lock removal restores the lock after completed graph cleanup', async () => {
  const source = new EventEmitter();
  const cancellation = createCancellation(source);
  const calls = [];
  let finishRemoval;
  let removalStarted;
  const started = new Promise((resolve) => {
    removalStarted = resolve;
  });
  const removal = new Promise((resolve) => {
    finishRemoval = resolve;
  });
  try {
    const release = releaseAfterCleanup({
      cleanup: () => calls.push('cleanup'),
      close: () => calls.push('close'),
      remove: () => {
        calls.push('remove');
        removalStarted();
        return removal;
      },
      restore: () => calls.push('restore'),
      launchAttempted: true,
      launchCompleted: true,
      retainLock: () => cancellation.signal.aborted,
    });
    await started;
    source.emit('message', { type: 'cancel', signal: 'SIGTERM' });
    finishRemoval();
    assert.equal(await release, false);
    assert.deepEqual(calls, ['cleanup', 'close', 'remove', 'restore']);
    assert.equal(cancellation.signal.aborted, true);
    assert.equal(cancellation.uncertain, false);
  } finally {
    cancellation.dispose();
  }
});
