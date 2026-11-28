import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
  boundedCleanup,
  closeProofCollector,
  finishWithCleanup,
} from './owned-aspire-cleanup.mjs';

class FakeChild extends EventEmitter {
  connected = true;
  exitCode = null;
  signalCode = null;
  messages = [];
  kills = 0;
  signals = [];
  detached = false;
  unreferenced = false;
  stdio = [
    {
      destroy: () => {
        this.detached = true;
      },
    },
  ];

  disconnect() {
    this.connected = false;
  }

  unref() {
    this.unreferenced = true;
  }

  send(message, callback) {
    this.messages.push(message);
    callback?.();
  }

  kill(signal = 'SIGTERM') {
    this.kills += 1;
    this.signals.push(signal);
    return true;
  }

  exit(code = 0) {
    this.exitCode = code;
    this.emit('exit', code, null);
  }
}
test('bounded cleanup returns results, propagates errors and times out', async () => {
  assert.equal(await boundedCleanup(() => 42, 'Cleanup', 20), 42);
  const error = new Error('action failed');
  await assert.rejects(
    boundedCleanup(
      () => {
        throw error;
      },
      'Cleanup',
      20,
    ),
    (actual) => actual === error,
  );
  await assert.rejects(
    boundedCleanup(() => new Promise(() => {}), 'Cleanup', 5),
    { message: 'Cleanup timed out' },
  );
});

test('requests graceful close and waits for exit', async () => {
  const child = new FakeChild();
  let finished = false;
  const closing = closeProofCollector(child, 50).then(() => {
    finished = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(child.messages, ['close']);
  assert.equal(finished, false);
  child.exit();
  await closing;
  assert.equal(child.kills, 0);
  assert.equal(child.listenerCount('exit'), 0);
});

test('disconnected collector is still awaited', async () => {
  const child = new FakeChild();
  child.connected = false;
  let finished = false;
  const closing = closeProofCollector(child, 50).then(() => {
    finished = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finished, false);
  assert.deepEqual(child.messages, []);
  child.exit();
  await closing;
  assert.equal(child.kills, 0);
});

test('IPC failure does not substitute for process exit', async () => {
  const child = new FakeChild();
  child.send = () => {
    throw new Error('secret');
  };
  child.kill = () => {
    child.exit();
    return true;
  };
  await closeProofCollector(child, 5);
  assert.equal(child.exitCode, 0);
});

test('terminates a hung collector and waits for its exit', async () => {
  const child = new FakeChild();
  child.kill = () => {
    child.kills += 1;
    child.exit();
    return true;
  };
  await closeProofCollector(child, 10);
  assert.equal(child.kills, 1);
  assert.equal(child.exitCode, 0);
});

test('escalates to SIGKILL and accepts only confirmed exit', async () => {
  const child = new FakeChild();
  child.kill = (signal = 'SIGTERM') => {
    child.signals.push(signal);
    if (signal === 'SIGKILL') setImmediate(() => child.exit());
    return true;
  };
  await closeProofCollector(child, 5);
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(child.exitCode, 0);
  assert.equal(child.unreferenced, false);
});

test('rejects uncertain termination with a fixed sanitized error', async () => {
  for (const kill of [
    () => false,
    () => {
      throw new Error('secret');
    },
    () => true,
  ]) {
    const child = new FakeChild();
    child.kill = kill;
    await assert.rejects(closeProofCollector(child, 5), {
      message: 'Proof collector exit could not be proven',
    });
    assert.equal(child.connected, false);
    assert.equal(child.detached, true);
    assert.equal(child.unreferenced, true);
    assert.equal(child.listenerCount('exit'), 0);
    child.emit('error', new Error('late IPC failure'));
  }
});

test('handles missing and already exited collectors without sending or killing', async () => {
  await closeProofCollector(undefined, 5);
  const child = new FakeChild();
  child.signalCode = 'SIGTERM';
  await closeProofCollector(child, 5);
  assert.deepEqual(child.messages, []);
  assert.equal(child.kills, 0);
});

test('preserves primary and cleanup failures together', async () => {
  const primary = new Error('journey failed');
  const cleanup = new Error('cleanup failed');
  const lock = {};
  const actions = [() => {}];
  const release = async (receivedLock, receivedActions) => {
    assert.equal(receivedLock, lock);
    assert.equal(receivedActions, actions);
    throw cleanup;
  };
  await assert.rejects(
    finishWithCleanup(lock, actions, primary, release),
    (error) => {
      assert(error instanceof AggregateError);
      assert.deepEqual(error.errors, [primary, cleanup]);
      return true;
    },
  );
  await assert.rejects(
    finishWithCleanup(lock, actions, undefined, release),
    (error) => error === cleanup,
  );
  await assert.rejects(
    finishWithCleanup(lock, actions, primary, async () => {}),
    (error) => error === primary,
  );
  await finishWithCleanup(lock, actions, undefined, async () => {});
});
