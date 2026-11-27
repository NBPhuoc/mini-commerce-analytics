import assert from 'node:assert/strict';
import { lstat } from 'node:fs/promises';
import { createRun } from '../aspire-recovery/runtime.mjs';
import {
  acquireRecoveryLock,
  releaseRecoveryLock,
} from '../aspire-recovery/recovery-lock.mjs';

const lockPath = new URL(
  '../../../infra/apphost/.aspire/mec-recovery.lock',
  import.meta.url,
);
assert(
  (await lstat(new URL('../../../.git', import.meta.url))).isFile(),
  'Dedicated worktree required',
);
const lock = await acquireRecoveryLock(lockPath);
let run;
try {
  run = createRun();
  const ctx = await run.start();
  process.env.STOREFRONT_BASE_URL = ctx.urls.storefront;
  process.env.ADMIN_BASE_URL = ctx.urls.admin;
  process.env.MERCHANT_API_BASE_URL = ctx.urls.api;
  process.env.MEC_DEMO_ADMIN_PASSWORD = ctx.adminPassword;

  const login = await fetch(new URL('/api/v1/auth/login', ctx.urls.admin), {
    method: 'POST',
    headers: { Origin: ctx.urls.admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'admin@example.test',
      password: ctx.adminPassword,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(login.status, 200);
  const { accessToken } = await login.json();
  const read = (path = 'status') =>
    fetch(new URL('/api/v1/analytics/' + path, ctx.urls.admin), {
      headers: { Authorization: 'Bearer ' + accessToken },
      signal: AbortSignal.timeout(12_000),
    });
  const empty = await read();
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { state: 'no-data', publication: null });
  const emptyOrders = await read('orders?from=2026-01-01&to=2026-01-02');
  assert.equal(emptyOrders.status, 200);
  assert.deepEqual(await emptyOrders.json(), {
    state: 'no-data',
    publication: null,
    dataState: 'no-data',
    items: [],
  });

  await ctx.withAnalyticsPaused(async () => {
    assert.equal((await read()).status, 503);
    const { call, productId, shop } = await import('../m3-live/cart-quote.mjs');
    assert.equal(
      (await call(shop, 'GET', '/products/' + productId)).status,
      200,
    );
    const { observed } = await import('../m4-commerce/run.mjs');
    assert.equal(observed.status, 'COMPLETED');
    assert.equal((await read()).status, 503);
  });
  ctx.docker(
    [
      'exec',
      ctx.containers.dagsterCode,
      'dagster',
      'job',
      'execute',
      '-m',
      'mec_elt.definitions',
      '-j',
      'operational_pipeline_job',
    ],
    { timeout: 100_000 },
  );
  const current = await read();
  assert.equal(current.status, 200);
  const publication = await current.json();
  assert.equal(publication.state, 'current');
  assert(BigInt(publication.publication.cutoffRevision) > 0n);
  console.log(
    'PASS T46 real BI database outage left catalog, checkout, verified payment and paid fulfillment available',
  );
} finally {
  await releaseRecoveryLock(lock, [() => run?.cleanup()]);
}
