import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { createRun } from '../aspire-recovery/runtime.mjs';
import { setCommerceCancellation } from '../m3-live/cancellation.mjs';
import { createCancellation, releaseAfterCleanup } from './ownership.mjs';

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
