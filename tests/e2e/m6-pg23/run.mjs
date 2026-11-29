import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, open, rm } from 'node:fs/promises';
import {
  seedPendingPayment,
  verifyPendingPayment,
  verifyScheduledPaymentDelivery,
} from '../../integration/aspire-recovery/business.mjs';
import { createRun } from '../../integration/aspire-recovery/runtime.mjs';

const lockPath = new URL(
  '../../../infra/apphost/.aspire/mec-recovery.lock',
  import.meta.url,
);
assert(
  (await lstat(new URL('../../../.git', import.meta.url))).isFile(),
  'dedicated worktree required',
);
const lock = await open(lockPath, 'wx');
let run;
try {
  run = createRun({
    customerHmacKey: randomBytes(32).toString('hex'),
    pendingReplay: true,
  });
  const ctx = await run.start();
  process.env.STOREFRONT_BASE_URL = ctx.urls.storefront;
  process.env.ADMIN_BASE_URL = ctx.urls.admin;
  process.env.MEC_DEMO_ADMIN_PASSWORD = ctx.adminPassword;
  const fixture = await import('../../integration/m3-live/cart-quote.mjs');
  const pending = await seedPendingPayment(ctx);
  await verifyPendingPayment(ctx, pending);

  // Webhook and reconciliation remain unavailable; unrelated checkout and reads still work.
  const path = '/orders/' + fixture.placed.id;
  const key = randomUUID();
  const options = {
    token: fixture.customer.accessToken,
    key,
    body: { expectedVersion: fixture.placed.version },
  };
  const first = await fixture.call(
    fixture.shop,
    'POST',
    path + '/payment-attempts',
    options,
  );
  const retry = await fixture.call(
    fixture.shop,
    'POST',
    path + '/payment-attempts',
    options,
  );
  assert.equal(first.status, 201);
  assert.equal(retry.status, 201);
  assert.equal(retry.data.attempt.id, first.data.attempt.id);
  assert.equal(retry.data.attempt.checkoutUrl, first.data.attempt.checkoutUrl);
  const status = await fixture.call(
    fixture.shop,
    'GET',
    path + '/payment-status',
    { token: fixture.customer.accessToken },
  );
  assert.equal(status.status, 200);
  assert.equal(status.data.paymentStatus, 'UNPAID');
  const product = await fixture.call(
    fixture.shop,
    'GET',
    '/products/' + fixture.productId,
  );
  assert.equal(product.status, 200);
  assert.equal(product.data.id, fixture.productId);
  assert.match(
    fixture.placed.id,
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u,
  );
  const counts = ctx.docker(
    [
      'exec',
      '-i',
      ctx.containers.oltp,
      'psql',
      '-X',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'postgres',
      '-d',
      'mec',
      '-qAt',
    ],
    {
      input: `SELECT json_build_array(
      (SELECT count(*) FROM merchant.payment_attempts a JOIN merchant.payment_obligations p ON p.id=a.obligation_id WHERE p.order_id='${fixture.placed.id}'),
      (SELECT count(*) FROM mock_payment.transactions WHERE order_ref='${fixture.placed.id}')
    );`,
    },
  );
  assert.deepEqual(JSON.parse(counts), [1, 1]);

  await ctx.restartApi();
  await verifyPendingPayment(ctx, pending);
  ctx.gate.allow({ webhook: true, jobs: false });
  await verifyScheduledPaymentDelivery(ctx, pending);
  console.log(
    'PASS PG-23 webhook-only 503, same-key checkout retry, unrelated commerce and persisted outbox after shared API restart',
  );
} finally {
  try {
    await run?.cleanup();
  } finally {
    await lock.close();
    await rm(lockPath, { force: true });
  }
}
