import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import {
  commerceCall,
  setCommerceCancellation,
  trackedCommerceFetch,
} from '../m3-live/cancellation.mjs';
import {
  createCancellation,
  releaseAlertLock,
  releaseAfterCleanup,
} from './ownership.mjs';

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

test('a timed-out mutation retains the production lock without cancellation', async () => {
  await withCancellation(async ({ cancellation }) => {
    globalThis.fetch = async () => {
      throw new DOMException('timed out', 'TimeoutError');
    };
    await assert.rejects(commerceCall(origin, 'GET', '/cart'), {
      name: 'TimeoutError',
    });
    assert.equal(cancellation.signal.aborted, false);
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

test('gateway 502 retains the lock while effectful upstream requests remain pending', async () => {
  for (const kind of ['cart', 'inventory']) {
    await withCancellation(async ({ cancellation }) => {
      let upstreamResponse;
      let proxyResponse;
      let finishForward;
      const forwardFinished = new Promise((resolve) => {
        finishForward = resolve;
      });
      const upstream = createServer((req, res) => {
        req.resume();
        upstreamResponse = res;
        proxyResponse.writeHead(502, { 'content-type': 'application/json' });
        proxyResponse.end('{"error":"bad gateway"}');
      });
      await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      const proxy = createServer((req, res) => {
        proxyResponse = res;
        const forward = request(
          `http://127.0.0.1:${upstream.address().port}${req.url}`,
          { method: req.method },
          (response) => {
            response.resume();
            response.on('end', () => finishForward(undefined));
          },
        );
        forward.on('error', finishForward);
        req.pipe(forward);
      });
      await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
      const proxyOrigin = new URL(`http://127.0.0.1:${proxy.address().port}`);
      try {
        const result =
          kind === 'cart'
            ? await commerceCall(proxyOrigin, 'GET', '/cart?fresh=1')
            : await trackedCommerceFetch(
                new URL('/api/v1/admin/inventory/sku/adjustments', proxyOrigin),
                { method: 'POST' },
                { mutating: true },
              );
        assert.equal(result.status, 502);
        assert(upstreamResponse);
        assert.equal(upstreamResponse.writableEnded, false);
        await assertLockRetained(cancellation);
        // The upstream can still complete after the proxy's 502 and cleanup.
        upstreamResponse.end('completed');
        assert.equal(await forwardFinished, undefined);
      } finally {
        if (upstreamResponse && !upstreamResponse.writableEnded)
          upstreamResponse.end('completed');
        proxy.closeAllConnections();
        upstream.closeAllConnections();
        await Promise.all([
          new Promise((resolve) => proxy.close(resolve)),
          new Promise((resolve) => upstream.close(resolve)),
        ]);
      }
    });
  }
});

test('a gateway 502 on a read-only GET does not retain the lock', async () => {
  await withCancellation(async ({ cancellation }) => {
    globalThis.fetch = async () =>
      new Response('{"error":"bad gateway"}', { status: 502 });
    const result = await commerceCall(origin, 'GET', '/admin/inventory');
    assert.equal(result.status, 502);
    assert.equal(cancellation.uncertain, false);
  });
});

test('effectful requests wait for a permit and recheck abort before dispatch', async () => {
  for (const abort of [false, true]) {
    await withCancellation(async () => {
      const controller = new AbortController();
      let grant;
      let requested = false;
      let dispatched = false;
      let uncertain = false;
      const permit = new Promise((resolve) => {
        grant = resolve;
      });
      setCommerceCancellation({
        signal: controller.signal,
        permit: () => {
          requested = true;
          return permit;
        },
        markUncertain: () => {
          uncertain = true;
        },
      });
      globalThis.fetch = async () => {
        dispatched = true;
        return new Response('{}');
      };
      const call = commerceCall(origin, 'GET', '/cart');
      assert.equal(requested, true);
      assert.equal(dispatched, false);
      if (abort) controller.abort();
      grant();
      if (abort) {
        await assert.rejects(call, { name: 'AbortError' });
        assert.equal(dispatched, false);
      } else {
        assert.equal((await call).status, 200);
        assert.equal(dispatched, true);
      }
      assert.equal(uncertain, false);
    });
  }
});

test('read-only requests do not require a mutation permit', async () => {
  await withCancellation(async () => {
    const controller = new AbortController();
    setCommerceCancellation({
      signal: controller.signal,
      permit: () => {
        throw new Error('unexpected permit');
      },
      markUncertain: () => {
        throw new Error('unexpected uncertainty');
      },
    });
    globalThis.fetch = async () => new Response('{}');
    assert.equal(
      (await commerceCall(origin, 'GET', '/admin/inventory')).status,
      200,
    );
  });
});

test('a rejected permit does not dispatch or retain the lock', async () => {
  await withCancellation(async () => {
    const controller = new AbortController();
    let dispatched = false;
    let uncertain = false;
    setCommerceCancellation({
      signal: controller.signal,
      permit: async () => {
        throw new DOMException('Cancelled', 'AbortError');
      },
      markUncertain: () => {
        uncertain = true;
      },
    });
    globalThis.fetch = async () => {
      dispatched = true;
    };
    await assert.rejects(
      trackedCommerceFetch(origin, { method: 'POST' }, { mutating: true }),
      { name: 'AbortError' },
    );
    assert.equal(dispatched, false);
    assert.equal(uncertain, false);
  });
});

test('an upstream 500 response does not itself make an inventory POST uncertain', async () => {
  await withCancellation(async ({ cancellation }) => {
    globalThis.fetch = async () => new Response('failed', { status: 500 });
    const response = await trackedCommerceFetch(
      origin,
      { method: 'POST' },
      { mutating: true },
    );
    assert.equal(response.status, 500);
    assert.equal(cancellation.uncertain, false);
  });
});
