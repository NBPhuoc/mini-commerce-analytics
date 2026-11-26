import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withQuiescedSource } from './quiescence.mjs';

function fixture() {
  const running = new Set(['worker', 'api', 'analytics']);
  const events = [];
  return {
    running,
    events,
    control: {
      resources: ['worker', 'api', 'analytics'],
      async verifyReady() {
        events.push('ready');
      },
      async stop(name) {
        running.delete(name);
        events.push('stop:' + name);
      },
      async verifyStopped() {
        assert.equal(running.size, 0);
        events.push('stopped');
      },
      async verifyNoClients() {
        events.push('drained');
      },
      async start(name) {
        running.add(name);
        events.push('start:' + name);
      },
      async verifyResumed() {
        assert.equal(running.size, 3);
        events.push('resumed');
      },
    },
  };
}

test('captures only after writers stop and drains, verifies again and resumes', async () => {
  const f = fixture();
  const value = await withQuiescedSource(f.control, async () => {
    assert.equal(f.running.size, 0);
    f.events.push('capture');
    return 'archive';
  });
  assert.equal(value, 'archive');
  assert.deepEqual(f.events, [
    'ready',
    'stop:worker',
    'stop:api',
    'stop:analytics',
    'stopped',
    'drained',
    'capture',
    'stopped',
    'drained',
    'start:analytics',
    'start:api',
    'start:worker',
    'resumed',
  ]);
});

test('failed stop or capture never yields an archive and resumes attempted resources', async () => {
  for (const failure of ['stop', 'capture', 'verify']) {
    const f = fixture();
    if (failure === 'stop')
      f.control.stop = async (name) => {
        f.running.delete(name);
        if (name === 'api') throw new Error('stop failed');
      };
    if (failure === 'verify')
      f.control.verifyNoClients = async () => {
        throw new Error('unknown client');
      };
    let captured = false;
    await assert.rejects(
      withQuiescedSource(f.control, async () => {
        captured = true;
        if (failure === 'capture') throw new Error('capture failed');
      }),
    );
    assert.equal(captured, failure === 'capture');
    assert.deepEqual(f.running, new Set(['worker', 'api', 'analytics']));
  }
});

test('failed resume rejects even after successful archive capture', async () => {
  const f = fixture();
  f.control.start = async (name) => {
    if (name === 'api') throw new Error('start failed');
    f.running.add(name);
  };
  await assert.rejects(
    withQuiescedSource(f.control, async () => 'archive'),
    /resume failed/,
  );
  assert(f.running.has('worker'));
});

test('writer or unknown database client appearing during capture rejects archive', async () => {
  for (const failure of ['writer', 'client']) {
    const f = fixture();
    if (failure === 'client') {
      f.control.verifyNoClients = async ({ immediate = false } = {}) => {
        if (immediate) throw new Error('unknown client');
      };
    }
    await assert.rejects(
      withQuiescedSource(f.control, async () => {
        if (failure === 'writer') f.running.add('api');
        return 'archive';
      }),
    );
    assert.deepEqual(f.running, new Set(['worker', 'api', 'analytics']));
  }
});
