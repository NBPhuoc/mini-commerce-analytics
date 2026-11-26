import assert from 'node:assert/strict';
import { lstat, open, rm } from 'node:fs/promises';
import { createRun } from '../aspire-recovery/runtime.mjs';

const lockPath = new URL(
  '../../../infra/apphost/.aspire/mec-recovery.lock',
  import.meta.url,
);
assert(
  (await lstat(new URL('../../../.git', import.meta.url))).isFile(),
  'Dedicated worktree required',
);
const lock = await open(lockPath, 'wx');
let run;
try {
  run = createRun();
  const ctx = await run.start();
  process.env.STOREFRONT_BASE_URL = ctx.urls.storefront;
  process.env.ADMIN_BASE_URL = ctx.urls.admin;
  process.env.MERCHANT_API_BASE_URL = ctx.urls.api;
  process.env.MEC_DEMO_ADMIN_PASSWORD = ctx.adminPassword;

  const read = await ctx.withAnalyticsPaused(async () => {
    const { admin, call, productId, shop, staff } =
      await import('../m3-live/cart-quote.mjs');
    const bi = () =>
      call(admin, 'GET', '/analytics/status', { token: staff.accessToken });
    assert.equal((await bi()).status, 503);
    assert.equal(
      (await call(shop, 'GET', '/products/' + productId)).status,
      200,
    );
    const { observed } = await import('../m4-commerce/run.mjs');
    assert.equal(observed.status, 'COMPLETED');
    assert.equal((await bi()).status, 503);
    return bi;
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
  assert.equal(current.data.state, 'current');
  assert(BigInt(current.data.publication.cutoffRevision) > 0n);
  console.log(
    'PASS T46 real BI database outage left catalog, checkout, verified payment and paid fulfillment available',
  );
} finally {
  try {
    await run?.cleanup();
  } finally {
    await lock.close();
    await rm(lockPath, { force: true });
  }
}
