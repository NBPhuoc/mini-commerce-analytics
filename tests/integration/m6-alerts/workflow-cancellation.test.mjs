import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { createRun } from '../aspire-recovery/runtime.mjs';
import { setCommerceCancellation } from '../m3-live/cancellation.mjs';
import {
  createCancellation,
  releaseAlertLock,
  releaseAfterCleanup,
} from './ownership.mjs';

test('real commerce import stops at a completed request or an ambiguous in-flight mutation', async () => {
  const previousFetch = globalThis.fetch;
  const previousEnv = { ...process.env };
  Object.assign(process.env, {
    STOREFRONT_BASE_URL: 'http://127.0.0.1:1234',
    ADMIN_BASE_URL: 'http://127.0.0.1:1234',
    MEC_DEMO_ADMIN_PASSWORD: 'a'.repeat(64),
  });
  try {
    for (const mode of ['between', 'inflight']) {
      const source = new EventEmitter();
      const cancellation = createCancellation(source);
      setCommerceCancellation(cancellation);
      const requests = [];
      globalThis.fetch = async (url, options) => {
        requests.push(url.pathname);
        if (requests.length === 1) {
          return {
            status: 200,
            headers: new Headers(),
            async json() {
              if (mode === 'between')
                return {
                  get accessToken() {
                    source.emit('message', {
                      type: 'cancel',
                      signal: 'SIGTERM',
                    });
                    return 'test';
                  },
                };
              return { accessToken: 'test' };
            },
          };
        }
        assert.equal(url.pathname, '/api/v1/admin/categories');
        return new Promise((resolveResponse, reject) => {
          options.signal.addEventListener(
            'abort',
            () => reject(options.signal.reason),
            { once: true },
          );
          source.emit('message', { type: 'cancel', signal: 'SIGTERM' });
        });
      };
      await assert.rejects(import(`../m3-live/cart-quote.mjs?cancel=${mode}`), {
        name: 'AbortError',
      });
      assert.deepEqual(
        requests,
        mode === 'between'
          ? ['/api/v1/auth/login']
          : ['/api/v1/auth/login', '/api/v1/admin/categories'],
      );
      assert.equal(cancellation.uncertain, mode === 'inflight');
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
      assert.equal(safe, mode === 'between');
      assert.equal(removed, safe);
      cancellation.dispose();
    }
  } finally {
    globalThis.fetch = previousFetch;
    process.env = previousEnv;
    setCommerceCancellation(undefined);
  }
});

test('real cart race stops and settles siblings after timeout or proxy failure', async () => {
  const previousFetch = globalThis.fetch;
  const previousEnv = { ...process.env };
  Object.assign(process.env, {
    STOREFRONT_BASE_URL: 'http://127.0.0.1:1234',
    ADMIN_BASE_URL: 'http://127.0.0.1:1234',
    MEC_DEMO_ADMIN_PASSWORD: 'a'.repeat(64),
  });
  try {
    for (const mode of ['timeout-permit', '502-permit', 'timeout-inflight']) {
      const source = new EventEmitter();
      source.connected = true;
      let permits = 0;
      let failFirst;
      let siblingWaiting = false;
      let siblingSettled = false;
      const failure = new DOMException('request timed out', 'TimeoutError');
      source.send = (message, callback) => {
        permits++;
        if (permits === 12 && mode !== 'timeout-inflight') {
          siblingWaiting = true;
          if (failFirst) queueMicrotask(failFirst);
        } else {
          queueMicrotask(() =>
            source.emit('message', { type: 'permit', id: message.id }),
          );
        }
        callback();
      };
      const cancellation = createCancellation(source);
      setCommerceCancellation(cancellation);
      const requests = [];
      const response = (status, data, headers = {}) => ({
        status,
        headers: {
          get: (key) => headers[key],
          getSetCookie: () => headers.cookies ?? [],
        },
        json: async () => data,
      });
      globalThis.fetch = async (url, options) => {
        const path = url.pathname;
        requests.push(`${options.method} ${path}`);
        if (path.endsWith('/auth/login'))
          return response(200, { accessToken: 'staff' });
        if (path.endsWith('/categories'))
          return response(201, { id: 'category' });
        if (path.endsWith('/products')) return response(201, { id: 'product' });
        if (path.endsWith('/skus')) return response(201, { id: 'sku' });
        if (path.endsWith('/images')) return response(201, {});
        if (path.endsWith('/products/product') && options.method === 'GET')
          return response(200, {});
        if (path.endsWith('/activation')) return response(200, {});
        if (path.endsWith('/inventory'))
          return response(200, { items: [{ skuId: 'sku' }] });
        if (path.endsWith('/adjustments')) return response(200, {});
        if (path.endsWith('/cart'))
          return response(
            200,
            { ownership: 'GUEST', version: 1 },
            {
              'cache-control': 'no-store',
              cookies: [
                `guestCart=${'a'.repeat(43)}; Path=/api/v1/cart; HttpOnly; SameSite=Lax`,
              ],
            },
          );
        if (path.endsWith('/cart/lines/sku')) {
          const { quantity } = JSON.parse(options.body);
          if (quantity === 1) return response(200, { version: 2 });
          if (quantity === 2)
            return response(200, { version: 3, lines: [{ quantity: 2 }] });
          if (quantity === 3)
            return new Promise((resolve, reject) => {
              failFirst = () =>
                mode === '502-permit'
                  ? resolve(response(502, {}))
                  : reject(failure);
              if (siblingWaiting) queueMicrotask(failFirst);
            });
          assert.equal(mode, 'timeout-inflight');
          return new Promise((resolve, reject) => {
            options.signal.addEventListener(
              'abort',
              () =>
                setImmediate(() => {
                  siblingSettled = true;
                  reject(options.signal.reason);
                }),
              { once: true },
            );
            failFirst();
          });
        }
        throw new Error(`Unexpected request: ${path}`);
      };
      try {
        await assert.rejects(
          import(`../m3-live/cart-quote.mjs?race=${mode}`),
          (error) =>
            mode === '502-permit'
              ? /Unexpected cart status: 502/u.test(error.message)
              : error === failure,
        );
        assert.equal(permits, 12);
        assert.equal(
          requests.filter((entry) => entry === 'PUT /api/v1/cart/lines/sku')
            .length,
          mode === 'timeout-inflight' ? 4 : 3,
        );
        if (mode === 'timeout-inflight') assert.equal(siblingSettled, true);
        assert.equal(cancellation.uncertain, true);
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
      } finally {
        cancellation.dispose();
      }
    }
  } finally {
    globalThis.fetch = previousFetch;
    process.env = previousEnv;
    setCommerceCancellation(undefined);
  }
});

test('real graph startup stops before launch or during readiness and retains partial-launch lock', async () => {
  for (const phase of ['preflight', 'readiness']) {
    const controller = new AbortController();
    const calls = [];
    const run = createRun({
      commandDocker: () => '',
      commandExecute: () => {
        if (phase === 'preflight') controller.abort();
        return { stdout: 'No AppHost is currently running', stderr: '' };
      },
      commandResult: () => '[]',
      commandAspire: (args) => {
        calls.push(args[0]);
        if (args[0] === 'run')
          return JSON.stringify({
            appHostPath: resolve('infra/apphost/apphost.mts'),
            appHostPid: 10,
            cliPid: 11,
          });
        controller.abort();
        return JSON.stringify({ resources: [] });
      },
    });
    await assert.rejects(run.start({ signal: controller.signal }), {
      name: 'AbortError',
    });
    assert.deepEqual(calls, phase === 'preflight' ? [] : ['run', 'describe']);
    let removed = false;
    const safe = await releaseAfterCleanup({
      cleanup: async () => {},
      close: async () => {},
      remove: async () => {
        removed = true;
      },
      launchAttempted: run.launchAttempted,
      launchCompleted: false,
    });
    assert.equal(safe, phase === 'preflight');
    assert.equal(removed, safe);
  }
});
