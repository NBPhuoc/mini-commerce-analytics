import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { redactDiagnosticsError } from './diagnostics-lifecycle.mjs';
import { createDiagnosticsCaller } from './diagnostics-lifecycle-caller.mjs';

const never = () => new Promise(() => {});
function fixture(options = {}) {
  let removed = 0;
  const container = {
    id: 'id',
    name: 'name',
    runId: 'run',
    async cleanup() {
      removed++;
    },
  };
  const caller = createDiagnosticsCaller({
    operationTimeout: 5,
    childTimeout: 5,
    ...options,
  });
  return {
    caller,
    lifecycle: caller.lifecycle,
    container,
    removed: () => removed,
    run: (body) => caller.lifecycle.run(async () => container, body),
  };
}
function fakeChild(mode) {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdout.destroy = () => {
    child.stdoutDestroyed = true;
  };
  child.stdin.destroy = () => {
    child.stdinDestroyed = true;
  };
  child.unref = () => {
    child.unreferenced = true;
  };
  child.stderr = new EventEmitter();
  child.stderr.destroy = () => {
    child.stderrDestroyed = true;
  };
  child.stdio = [child.stdin, child.stdout, child.stderr];
  child.connected = true;
  child.disconnect = () => {
    child.connected = false;
    child.disconnected = true;
  };
  child.stdin.end = () => {
    if (mode === 'hang' || mode === 'unkillable') return;
    queueMicrotask(() => {
      if (mode === 'error') {
        child.emit('error', new Error('sensitive'));
        return;
      }
      child.exitCode = mode === 'nonzero' ? 1 : 0;
      child.stdout.emit('data', Buffer.from('archive'));
      child.emit('exit', child.exitCode, null);
      child.emit('close', child.exitCode, null);
    });
  };
  child.kill = (signal) => {
    assert.equal(signal, 'SIGKILL');
    if (mode === 'unkillable' || mode === 'error') return false;
    child.signalCode = signal;
    queueMicrotask(() => {
      child.emit('exit', null, signal);
      child.emit('close', null, signal);
    });
    return true;
  };
  return child;
}
function messages(error) {
  return [
    error.message,
    ...(error.errors ?? []).flatMap(messages),
    ...(error.cause ? messages(error.cause) : []),
  ];
}

test('successful lifecycle closes clients before removing the owned container', async () => {
  const f = fixture();
  let closed = false;
  await f.run(async () => {
    await f.caller.connectClient(() => ({
      async connect() {},
      async end() {
        closed = true;
      },
    }));
  });
  assert.equal(closed, true);
  assert.equal(f.removed(), 1);
});

test('client shutdown failure or timeout preserves identity and original assertion', async () => {
  for (const end of [
    async () => {
      throw new Error('end failure');
    },
    never,
  ]) {
    const f = fixture();
    await assert.rejects(
      f.run(async () => {
        await f.caller.connectClient(() => ({ async connect() {}, end }));
        throw new Error('original assertion');
      }),
      (error) => {
        const text = messages(error).join(' ');
        assert.match(text, /original assertion/);
        assert.match(text, /name \/ id \/ run/);
        return true;
      },
    );
    assert.equal(f.removed(), 0);
  }
});

test('nested worker and child cleanup retains assertion and preserves on unconfirmed shutdown', async () => {
  for (const kind of ['worker', 'child']) {
    const f = fixture();
    const child = fakeChild('unkillable');
    await assert.rejects(
      f.run(async () => {
        const body = async () => {
          throw new Error('inner assertion');
        };
        if (kind === 'worker')
          await f.caller.withWorker(
            () => ({ onApplicationShutdown: never }),
            body,
          );
        else await f.caller.withChild(child, body);
      }),
      (error) => {
        assert.match(messages(error).join(' '), /inner assertion/);
        assert.match(
          messages(error).join(' '),
          /preserve container name \/ id \/ run/,
        );
        return true;
      },
    );
    if (kind === 'child') {
      assert.equal(child.stdinDestroyed, true);
      assert.equal(child.stdoutDestroyed, true);
      assert.equal(child.stderrDestroyed, true);
      assert.equal(child.disconnected, true);
      assert.equal(child.unreferenced, true);
    }
    assert.equal(f.removed(), 0);
  }
});

test('unconfirmed fork termination detaches referenced process and IPC handles', async () => {
  const f = fixture();
  const child = fakeChild('unkillable');
  const processHandle = setInterval(() => {}, 1000);
  const ipcHandle = setInterval(() => {}, 1000);
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdio = [child.stdin, child.stdout, child.stderr];
  child.unref = () => processHandle.unref();
  child.disconnect = () => {
    child.connected = false;
    ipcHandle.unref();
  };
  try {
    await assert.rejects(
      f.run(() =>
        f.caller.withChild(child, async () => {
          throw new Error('assertion');
        }),
      ),
    );
    assert.equal(processHandle.hasRef(), false);
    assert.equal(ipcHandle.hasRef(), false);
    assert.equal(child.stdin.destroyed, true);
    assert.equal(child.stdout.destroyed, true);
    assert.equal(child.stderr.destroyed, true);
    assert.equal(f.removed(), 0);
  } finally {
    clearInterval(processHandle);
    clearInterval(ipcHandle);
  }
});

test('dump and restore CLI failures preserve container, including timeout after SIGKILL', async () => {
  for (const mode of ['nonzero', 'error', 'hang', 'unkillable']) {
    for (const name of ['database dump', 'restore listing', 'bootstrap']) {
      const child = fakeChild(mode);
      const f = fixture({ spawnProcess: () => child });
      await assert.rejects(
        f.run(() =>
          name === 'database dump'
            ? f.caller.dump(['exec', 'id', 'pg_dump'])
            : name === 'restore listing'
              ? f.caller.restoreList('id', Buffer.from('input'))
              : f.caller.bootstrap({}),
        ),
      );
      assert.equal(child.unreferenced, true);
      assert.equal(child.stdinDestroyed, true);
      assert.equal(child.stdoutDestroyed, true);
      assert.equal(f.removed(), 0, `${name}: ${mode}`);
    }
  }
});

test('successful CLI returns complete archive and permits cleanup', async () => {
  const f = fixture({ spawnProcess: () => fakeChild('success') });
  const result = await f.run(() => f.caller.dump(['exec', 'id', 'pg_dump']));
  assert.equal(result.toString(), 'archive');
  assert.equal(f.removed(), 1);
});

test('shutdown failure stays unsafe even if a later shutdown succeeds', async () => {
  const f = fixture();
  let calls = 0;
  const client = {
    async connect() {
      throw new Error('connect failure');
    },
    async end() {
      if (++calls === 1) throw new Error('first failure');
    },
  };
  await assert.rejects(
    f.run(async () => {
      await f.caller.connectAdmin(
        () => client,
        async () => {},
        2,
      );
    }),
  );
  assert.equal(f.removed(), 0);
});

test('cleanup failure includes identity and does not mask the test failure', async () => {
  const f = fixture();
  f.container.cleanup = async () => {
    throw new Error('remove failure');
  };
  await assert.rejects(
    f.run(async () => {
      throw new Error('original assertion');
    }),
    (error) => {
      const text = messages(error).join(' ');
      assert.match(text, /original assertion/);
      assert.match(text, /remove failure/);
      assert.match(text, /name \/ id \/ run/);
      return true;
    },
  );
});

test('recursive error redaction retains nested failure context', () => {
  const original = new AggregateError(
    [new Error('password abc123'), new Error('other')],
    'failed abc123',
  );
  const safe = redactDiagnosticsError(original, ['abc123']);
  assert.match(messages(safe).join(' '), /password \[REDACTED\]/);
  assert.doesNotMatch(
    JSON.stringify(safe, Object.getOwnPropertyNames(safe)),
    /abc123/,
  );
});
