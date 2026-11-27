import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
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
  'Run from a dedicated Git worktree',
);
const lock = await acquireRecoveryLock(lockPath);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

function checked(result, status, path) {
  assert.equal(result.status, status, path + ': ' + result.data?.code);
  return result.data;
}

async function eventually(label, action, accept, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await action();
    if (accept(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 400));
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + label);
}

async function persisted(ctx, orderId) {
  assert.match(orderId, uuid);
  const output = ctx.docker(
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
      input: `
        SELECT json_build_object(
          'transactionId', t.id,
          'transactionState', t.state,
          'attemptRef', t.attempt_ref,
          'receiptId', r.id,
          'amount', r.amount_vnd::text,
          'currency', r.currency,
          'providerEventAt', r.provider_event_at,
          'eventId', e.id,
          'payloadHash', md5(e.payload),
          'deliveryState', d.state,
          'deliveryAttempts', d.attempts,
          'lastStatus', d.last_status,
          'orderStatus', o.status,
          'paymentStatus', p.status,
          'ingressCount', (SELECT count(*) FROM merchant.payment_ingress i WHERE i.obligation_id=p.id),
          'ingressSources', coalesce((SELECT array_agg(i.source::text ORDER BY i.source::text) FROM merchant.payment_ingress i WHERE i.obligation_id=p.id), ARRAY[]::text[]),
          'receiptCount', (SELECT count(*) FROM merchant.receipts mr WHERE mr.obligation_id=p.id),
          'settlementCount', (SELECT count(*) FROM merchant.receipts mr WHERE mr.obligation_id=p.id AND mr.provider_receipt_ref=r.id AND mr.disposition='SETTLEMENT')
        )
        FROM mock_payment.transactions t
        JOIN mock_payment.receipts r ON r.transaction_id=t.id
        JOIN mock_payment.events e ON e.transaction_id=t.id
        JOIN mock_payment.deliveries d ON d.event_id=e.id
        JOIN merchant.orders o ON o.id::text=t.order_ref
        JOIN merchant.payment_obligations p ON p.order_id=o.id
        WHERE t.order_ref='${orderId}';
      `,
    },
  );
  const rows = output.trim().split(/\r?\n/u).filter(Boolean);
  assert.equal(
    rows.length,
    1,
    'expected one provider transaction, receipt and event',
  );
  return JSON.parse(rows[0]);
}

let run;
const previous = Object.fromEntries(
  ['STOREFRONT_BASE_URL', 'ADMIN_BASE_URL', 'MEC_DEMO_ADMIN_PASSWORD'].map(
    (key) => [key, process.env[key]],
  ),
);
try {
  run = createRun({
    customerHmacKey: randomBytes(32).toString('hex'),
    pendingReplay: true,
  });
  const ctx = await run.start();
  process.env.STOREFRONT_BASE_URL = ctx.urls.storefront;
  process.env.ADMIN_BASE_URL = ctx.urls.admin;
  process.env.MEC_DEMO_ADMIN_PASSWORD = ctx.adminPassword;
  const { admin, shop, call, customer, staff, placed } =
    await import('../m3-live/cart-quote.mjs');
  assert.equal(placed.total, '20000');
  const own = (method, path, body) =>
    call(shop, method, path, { token: customer.accessToken, body });
  const orderPath = '/orders/' + placed.id;

  const current = checked(await own('GET', orderPath), 200, orderPath);
  const attempt = checked(
    await own('POST', orderPath + '/payment-attempts', {
      expectedVersion: current.version,
    }),
    201,
    orderPath + '/payment-attempts',
  );
  const hosted = new URL(attempt.attempt.checkoutUrl);
  assert.equal(hosted.origin, ctx.urls.api);
  const pay = await fetch(hosted, {
    method: 'POST',
    body: new URLSearchParams({ action: 'PAY' }),
    redirect: 'manual',
    signal: AbortSignal.timeout(12_000),
  });
  assert.equal(pay.status, 303);
  assert.equal(
    pay.headers.get('location'),
    new URL('/orders/' + placed.id, shop).href,
  );
  const redirectOnly = checked(
    await own('GET', orderPath + '/payment-status'),
    200,
    orderPath + '/payment-status',
  );
  assert.equal(redirectOnly.paymentStatus, 'UNPAID');

  const pending = await eventually(
    'provider capture with blocked signed webhook',
    () => persisted(ctx, placed.id),
    (state) =>
      state.transactionState === 'SUCCEEDED' &&
      state.receiptId &&
      state.deliveryState === 'PENDING' &&
      state.lastStatus === 503 &&
      state.deliveryAttempts > 0,
  );
  assert.deepEqual(
    [
      pending.amount,
      pending.currency,
      pending.orderStatus,
      pending.paymentStatus,
      pending.ingressCount,
      pending.receiptCount,
    ],
    ['20000', 'VND', 'AWAITING_PAYMENT', 'UNPAID', 0, 0],
  );
  assert.equal(
    checked(
      await own('GET', orderPath + '/payment-status'),
      200,
      'pre-reconcile status',
    ).paymentStatus,
    'UNPAID',
  );
  // The relay keeps signed callbacks closed and permits only its job allowlist.
  // The hosted-page redirect is never followed; the real worker's reconciliation
  // poll performs the provider query through the composed API.
  ctx.gate.allow({ webhook: false, jobs: true });
  const settled = await eventually(
    'real reconciliation worker settlement',
    async () => {
      const status = checked(
        await own('GET', orderPath + '/payment-status'),
        200,
        'payment-status',
      );
      return status.paymentStatus === 'SETTLED' ? status : null;
    },
    Boolean,
  );
  assert.equal(settled.orderStatus, 'AWAITING_CONFIRMATION');
  const detail = checked(
    await own('GET', orderPath),
    200,
    'customer order history',
  );
  const adminDetail = checked(
    await call(admin, 'GET', '/admin/orders/' + placed.id, {
      token: staff.accessToken,
    }),
    200,
    'admin order history',
  );
  for (const history of [detail, adminDetail]) {
    assert.equal(history.paymentStatus, 'SETTLED');
    assert.equal(
      history.timeline.filter((event) => event.type === 'PaymentSettled')
        .length,
      1,
    );
  }
  const final = await persisted(ctx, placed.id);
  assert.deepEqual(
    [
      final.transactionId,
      final.transactionState,
      final.receiptId,
      final.amount,
      final.currency,
      final.providerEventAt,
      final.eventId,
      final.payloadHash,
    ],
    [
      pending.transactionId,
      pending.transactionState,
      pending.receiptId,
      pending.amount,
      pending.currency,
      pending.providerEventAt,
      pending.eventId,
      pending.payloadHash,
    ],
  );
  assert.deepEqual(
    [
      final.orderStatus,
      final.paymentStatus,
      final.ingressCount,
      final.ingressSources,
      final.receiptCount,
      final.settlementCount,
    ],
    ['AWAITING_CONFIRMATION', 'SETTLED', 1, ['QUERY'], 1, 1],
  );
  assert.equal(final.deliveryState, 'PENDING');
  assert.equal(final.lastStatus, 503);
  assert(final.deliveryAttempts >= pending.deliveryAttempts);

  const stableStatus = checked(
    await own('GET', orderPath + '/payment-status'),
    200,
    'repeat payment-status read',
  );
  const stableHistory = checked(
    await own('GET', orderPath),
    200,
    'repeat order history',
  );
  assert.deepEqual(stableStatus, settled);
  assert.deepEqual(stableHistory, detail);
  assert.equal(
    stableHistory.timeline.filter((event) => event.type === 'PaymentSettled')
      .length,
    1,
  );
  console.log(
    'PASS PG-07: lost signed webhook and unfollowed redirect recovered by QUERY reconciliation once',
  );
} finally {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await releaseRecoveryLock(lock, [() => run?.cleanup()]);
}
