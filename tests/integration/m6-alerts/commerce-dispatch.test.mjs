import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
  commerceCall,
  setCommerceCancellation,
  trackedCommerceFetch,
} from '../m3-live/cancellation.mjs';
import { createCancellation, releaseAfterCleanup } from './ownership.mjs';

const origin = new URL('http://127.0.0.1:1234');

async function withCancellation(run) {
  const source = new EventEmitter();
  const cancellation = createCancellation(source);
  const fetch = globalThis.fetch;
  setCommerceCancellation(cancellation);
  try {
    await run({ source, cancellation });
  } finally {
    globalThis.fetch = fetch;
    setCommerceCancellation(undefined);
    cancellation.dispose();
  }
}

async function assertLockRetained(cancellation) {
  let removed = false;
  const safe = await releaseAfterCleanup({
    cleanup: async () => {},
    close: async () => {},
    remove: async () => {
      removed = true;
    },
    launchAttempted: true,
    launchCompleted: true,
    retainLock: () => cancellation.uncertain,
  });
  assert.equal(safe, false);
  assert.equal(removed, false);
}

test('ambiguous GET cart creation retains the lock without cancellation', async () => {
  await withCancellation(async ({ cancellation }) => {
    globalThis.fetch = async (url, options) => {
      assert.equal(url.pathname, '/api/v1/cart');
      assert.equal(options.method, 'GET');
      throw new TypeError('connection lost');
    };
    await assert.rejects(
      commerceCall(origin, 'GET', '/cart'),
      /connection lost/u,
    );
    await assertLockRetained(cancellation);
  });
});

test('cancelled GET cart creation retains the lock', async () => {
  await withCancellation(async ({ source, cancellation }) => {
    globalThis.fetch = async (url, options) => {
      source.emit('message', { type: 'cancel', signal: 'SIGTERM' });
      options.signal.throwIfAborted();
    };
    await assert.rejects(commerceCall(origin, 'GET', '/cart'), {
      name: 'AbortError',
    });
    await assertLockRetained(cancellation);
  });
});

test('raw inventory POST failures and in-flight cancellation retain the lock', async () => {
  for (const mode of ['network', 'abort']) {
    await withCancellation(async ({ source, cancellation }) => {
      globalThis.fetch = async (url, options) => {
        assert.equal(url.pathname, '/api/v1/admin/inventory/sku/adjustments');
        assert.equal(options.method, 'POST');
        if (mode === 'abort') {
          source.emit('message', { type: 'cancel', signal: 'SIGINT' });
          options.signal.throwIfAborted();
        }
        throw new TypeError('connection lost');
      };
      await assert.rejects(
        trackedCommerceFetch(
          new URL('/api/v1/admin/inventory/sku/adjustments', origin),
          { method: 'POST', signal: AbortSignal.timeout(12000) },
          { mutating: true },
        ),
      );
      await assertLockRetained(cancellation);
    });
  }
});

test('pre-cancelled raw inventory POST is not dispatched and does not retain the lock', async () => {
  await withCancellation(async ({ source, cancellation }) => {
    let dispatched = false;
    globalThis.fetch = async () => {
      dispatched = true;
    };
    source.emit('message', { type: 'cancel', signal: 'SIGTERM' });
    await assert.rejects(
      trackedCommerceFetch(origin, { method: 'POST' }, { mutating: true }),
      { name: 'AbortError' },
    );
    assert.equal(dispatched, false);
    assert.equal(cancellation.uncertain, false);
  });
});

test('queued cancellation prevents a subsequent raw inventory mutation', async () => {
  await withCancellation(async ({ source, cancellation }) => {
    let dispatched = false;
    globalThis.fetch = async () => {
      dispatched = true;
    };
    setImmediate(() =>
      source.emit('message', { type: 'cancel', signal: 'SIGTERM' }),
    );
    await assert.rejects(
      trackedCommerceFetch(origin, { method: 'POST' }, { mutating: true }),
      { name: 'AbortError' },
    );
    assert.equal(dispatched, false);
    assert.equal(cancellation.uncertain, false);
  });
});

test('a read-only GET failure does not retain the lock', async () => {
  await withCancellation(async ({ cancellation }) => {
    globalThis.fetch = async () => {
      throw new TypeError('connection lost');
    };
    await assert.rejects(
      commerceCall(origin, 'GET', '/admin/inventory'),
      /connection lost/u,
    );
    assert.equal(cancellation.uncertain, false);
  });
});

test('successful raw inventory POST preserves its response and releases the lock', async () => {
  await withCancellation(async ({ cancellation }) => {
    const response = new Response('rejected', { status: 409 });
    globalThis.fetch = async () => response;
    assert.equal(
      await trackedCommerceFetch(
        origin,
        { method: 'POST' },
        { mutating: true },
      ),
      response,
    );
    let removed = false;
    assert.equal(
      await releaseAfterCleanup({
        cleanup: async () => {},
        close: async () => {},
        remove: async () => {
          removed = true;
        },
        launchAttempted: true,
        launchCompleted: true,
        retainLock: () => cancellation.uncertain,
      }),
      true,
    );
    assert.equal(removed, true);
  });
});

test('ambiguous cart response body failure retains the lock', async () => {
  await withCancellation(async ({ cancellation }) => {
    globalThis.fetch = async () => ({
      status: 200,
      headers: new Headers(),
      json: async () => {
        throw new TypeError('response interrupted');
      },
    });
    await assert.rejects(
      commerceCall(origin, 'GET', '/cart'),
      /response interrupted/u,
    );
    await assertLockRetained(cancellation);
  });
});
