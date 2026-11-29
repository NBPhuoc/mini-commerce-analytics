import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, open, rm } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { makeDeliveryDue } from '../../integration/aspire-recovery/business.mjs';
import { createRun } from '../../integration/aspire-recovery/runtime.mjs';

const lockPath = new URL(
  '../../../infra/apphost/.aspire/mec-recovery.lock',
  import.meta.url,
);
assert(
  (await lstat(new URL('../../../.git', import.meta.url))).isFile(),
  'Run from a dedicated Git worktree',
);
const lock = await open(lockPath, 'wx');
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

function checked(result, status, label) {
  assert.equal(result.status, status, label + ': ' + result.data?.code);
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
          'eventId', e.id,
          'orderStatus', o.status,
          'paymentStatus', p.status,
          'settlingReceiptId', p.settling_receipt_id,
          'ingressCount', (SELECT count(*) FROM merchant.payment_ingress i WHERE i.obligation_id=p.id),
          'ingressSources', coalesce((SELECT array_agg(i.source::text ORDER BY i.source::text) FROM merchant.payment_ingress i WHERE i.obligation_id=p.id), ARRAY[]::text[]),
          'receiptCount', (SELECT count(*) FROM merchant.receipts mr WHERE mr.obligation_id=p.id),
          'settlementCount', (SELECT count(*) FROM merchant.receipts mr WHERE mr.obligation_id=p.id AND mr.provider_receipt_ref=r.id AND mr.disposition='SETTLEMENT'),
          'reservations', (SELECT jsonb_agg(to_jsonb(rs) ORDER BY rs.id)
             FROM merchant.reservations rs JOIN merchant.order_lines l ON l.id=rs.order_line_id WHERE l.order_id=o.id),
          'stockMovements', (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id)
             FROM merchant.stock_movements m JOIN merchant.reservations rs ON m.effect_ref=rs.id
             JOIN merchant.order_lines l ON l.id=rs.order_line_id WHERE l.order_id=o.id),
          'notifications', (SELECT count(*) FROM merchant.notifications n
             JOIN merchant.business_events b ON b.id=n.event_id
             WHERE b.order_id=o.id AND b.event_type='PaymentSettled'),
          'notificationAttempts', (SELECT count(*) FROM merchant.notification_attempts a
             JOIN merchant.notifications n ON n.id=a.notification_id
             JOIN merchant.business_events b ON b.id=n.event_id
             WHERE b.order_id=o.id AND b.event_type='PaymentSettled'),
          'notificationSent', (SELECT count(*) FROM merchant.notification_attempts a
             JOIN merchant.notifications n ON n.id=a.notification_id
             JOIN merchant.business_events b ON b.id=n.event_id
             WHERE b.order_id=o.id AND b.event_type='PaymentSettled' AND a.status='SENT'),
          'deliveryState', d.state,
          'deliveryAttempts', d.attempts,
          'lastStatus', d.last_status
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

async function makeSecondOrder(fixture) {
  const auth = { token: fixture.customer.accessToken };
  const own = (method, path, body) =>
    fixture.call(fixture.shop, method, path, { ...auth, body });
  const cart = checked(await own('GET', '/cart'), 200, 'second cart');
  const line = checked(
    await own('PUT', '/cart/lines/' + fixture.sku.id, {
      quantity: 1,
      expectedVersion: cart.version,
    }),
    200,
    'second cart line',
  );
  const address = checked(
    await own('POST', '/me/addresses', {
      recipientName: 'Khách checkout',
      phone: '0900000000',
      locality: 'TP.HCM',
      detail: 'Địa chỉ tổng hợp',
    }),
    201,
    'second address',
  );
  const quote = checked(
    await own('POST', '/checkout/quotes', {
      cartVersion: line.version,
      addressId: address.id,
      addressVersion: address.version,
      orderNote: 'PG ordering fixture',
    }),
    201,
    'second quote',
  );
  assert.equal(quote.paymentMethod, 'ONLINE_MOCK');
  assert(Number(quote.total) > 0);
  return checked(
    await fixture.call(fixture.shop, 'POST', '/orders', {
      token: fixture.customer.accessToken,
      key: randomUUID(),
      body: {
        quoteId: quote.id,
        quoteVersion: quote.version,
        confirmFingerprint: quote.fingerprint,
      },
    }),
    201,
    'second order',
  );
}

async function storefrontPage(browser, ctx, fixture, order) {
  const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
  const landing = new URL('/', ctx.urls.storefront);
  landing.searchParams.set('returnTo', '/orders');
  await page.goto(landing.href);
  await page.getByLabel('Email').fill(fixture.credentials.email);
  await page.getByLabel('Mật khẩu').fill(fixture.credentials.password);
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await page.waitForURL(new URL('/orders', ctx.urls.storefront).href);
  const orderUrl = new URL('/orders/' + order.id, ctx.urls.storefront);
  await page.getByRole('link', { name: order.orderCode, exact: true }).click();
  await page.waitForURL(orderUrl.href);
  await page
    .getByRole('heading', { name: order.orderCode, exact: true })
    .waitFor();
  return { page, orderUrl };
}

let run;
let browser;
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
  const fixture = await import('../../integration/m3-live/cart-quote.mjs');
  assert.equal(fixture.placed.total, '20000');
  const second = await makeSecondOrder(fixture);
  assert.notEqual(second.id, fixture.placed.id);
  assert.equal(second.status, 'AWAITING_PAYMENT');
  assert.equal(second.paymentStatus, 'UNPAID');
  browser = await chromium.launch({ headless: true });
  const own = (method, path, body) =>
    fixture.call(fixture.shop, method, path, {
      token: fixture.customer.accessToken,
      body,
    });

  // PG-01: capture returns HTTP 303; do not follow its Location until the
  // provider's real dispatcher has delivered the signed webhook and settled.
  const current01 = checked(
    await own('GET', '/orders/' + fixture.placed.id),
    200,
    'PG-01 order',
  );
  const attempt01 = checked(
    await own('POST', '/orders/' + fixture.placed.id + '/payment-attempts', {
      expectedVersion: current01.version,
    }),
    201,
    'PG-01 payment attempt',
  );
  ctx.gate.allow({ webhook: true, jobs: false });
  const response01 = await fetch(attempt01.attempt.checkoutUrl, {
    method: 'POST',
    body: new URLSearchParams({ action: 'PAY' }),
    redirect: 'manual',
    signal: AbortSignal.timeout(12_000),
  });
  assert.equal(response01.status, 303, 'hosted action returns HTTP 303');
  const return01 = response01.headers.get('location');
  assert.equal(
    return01,
    new URL('/orders/' + fixture.placed.id, fixture.shop).href,
  );
  const beforeFollow = await eventually(
    'PG-01 signed webhook settlement before Storefront return navigation',
    () => persisted(ctx, fixture.placed.id),
    (state) => state.paymentStatus === 'SETTLED' && state.ingressCount === 1,
  );
  assert.deepEqual(
    [
      beforeFollow.orderStatus,
      beforeFollow.ingressSources,
      beforeFollow.receiptCount,
      beforeFollow.settlementCount,
    ],
    ['AWAITING_CONFIRMATION', ['WEBHOOK'], 1, 1],
  );
  assert(beforeFollow.settlingReceiptId);
  const firstBrowser = await storefrontPage(
    browser,
    ctx,
    fixture,
    fixture.placed,
  );
  await firstBrowser.page.goto(return01);
  await firstBrowser.page
    .locator('p[aria-live="polite"]')
    .getByText('Đã xác nhận thanh toán', { exact: true })
    .waitFor();
  const detail01 = checked(
    await own('GET', '/orders/' + fixture.placed.id),
    200,
    'PG-01 customer history',
  );
  assert.equal(
    detail01.timeline.filter((event) => event.type === 'PaymentSettled').length,
    1,
  );
  const admin01 = checked(
    await fixture.call(
      fixture.admin,
      'GET',
      '/admin/orders/' + fixture.placed.id,
      {
        token: fixture.staff.accessToken,
      },
    ),
    200,
    'PG-01 Admin history',
  );
  assert.equal(
    admin01.timeline.filter((event) => event.type === 'PaymentSettled').length,
    1,
  );
  const final01 = await persisted(ctx, fixture.placed.id);
  assert.deepEqual(
    [
      final01.transactionId,
      final01.attemptRef,
      final01.receiptId,
      final01.eventId,
    ],
    [
      beforeFollow.transactionId,
      beforeFollow.attemptRef,
      beforeFollow.receiptId,
      beforeFollow.eventId,
    ],
  );
  assert.deepEqual(
    [
      final01.orderStatus,
      final01.paymentStatus,
      final01.ingressSources,
      final01.ingressCount,
      final01.receiptCount,
      final01.settlementCount,
    ],
    ['AWAITING_CONFIRMATION', 'SETTLED', ['WEBHOOK'], 1, 1, 1],
  );
  assert.equal(final01.settlingReceiptId, beforeFollow.settlingReceiptId);
  assert.deepEqual(
    checked(
      await own('GET', '/orders/' + fixture.placed.id),
      200,
      'PG-01 repeat history',
    ),
    detail01,
  );
  await firstBrowser.page.close();
  console.log(
    'PASS PG-01: signed webhook settled once before explicit Storefront follow of HTTP 303 Location',
  );

  // PG-02: actual Storefront navigation follows the hosted action's HTTP 303
  // while the real signed callback relay is closed; only webhook opens settlement.
  await ctx.gate.hold();
  const secondBrowser = await storefrontPage(browser, ctx, fixture, second);
  const attempt02 = checked(
    await own('POST', '/orders/' + second.id + '/payment-attempts', {
      expectedVersion: second.version,
    }),
    201,
    'PG-02 payment attempt',
  );
  const hosted02 = new URL(attempt02.attempt.checkoutUrl);
  assert.equal(hosted02.origin, ctx.urls.api);
  await secondBrowser.page.goto(hosted02.href);
  await secondBrowser.page.waitForURL(
    (url) =>
      url.origin === ctx.urls.api &&
      url.pathname.startsWith('/api/v1/mock-payment/checkout/'),
  );
  await secondBrowser.page
    .getByRole('heading', { name: 'MOCK PAYMENT — DEMO ONLY' })
    .waitFor();
  const hostedSubmit = secondBrowser.page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).origin === ctx.urls.api,
  );
  await secondBrowser.page
    .getByRole('button', { name: 'Pay', exact: true })
    .click();
  const response02 = await hostedSubmit;
  assert.equal(response02.status(), 303, 'hosted action returns HTTP 303');
  assert.equal(response02.headers().location, secondBrowser.orderUrl.href);
  await secondBrowser.page.waitForURL(secondBrowser.orderUrl.href);
  await secondBrowser.page
    .getByText(
      'Đang xác minh thanh toán. Trạng thái sẽ tự cập nhật khi hệ thống xác nhận.',
      { exact: true },
    )
    .waitFor();
  const unpaid02 = checked(
    await own('GET', '/orders/' + second.id + '/payment-status'),
    200,
    'PG-02 before webhook',
  );
  assert.deepEqual(
    [unpaid02.orderStatus, unpaid02.paymentStatus],
    ['AWAITING_PAYMENT', 'UNPAID'],
  );
  const pending02 = await eventually(
    'PG-02 captured provider transaction with blocked webhook',
    () => persisted(ctx, second.id),
    (state) =>
      state.transactionState === 'SUCCEEDED' &&
      state.deliveryState === 'PENDING' &&
      state.deliveryAttempts > 0 &&
      state.lastStatus === 503,
  );
  assert.deepEqual(
    [
      pending02.orderStatus,
      pending02.paymentStatus,
      pending02.ingressCount,
      pending02.receiptCount,
      pending02.settlementCount,
    ],
    ['AWAITING_PAYMENT', 'UNPAID', 0, 0, 0],
  );
  assert.equal(pending02.reservations.length, 1);
  assert.equal(pending02.stockMovements.length, 1);
  assert.equal(pending02.notifications, 0);
  ctx.gate.allow({ webhook: true, jobs: false, duplicate: pending02.eventId });
  await makeDeliveryDue(ctx, pending02.eventId);
  await eventually(
    'PG-02 authentic webhook settlement',
    () => persisted(ctx, second.id),
    (state) => state.paymentStatus === 'SETTLED' && state.ingressCount === 1,
  );
  await secondBrowser.page
    .locator('p[aria-live="polite"]')
    .getByText('Đã xác nhận thanh toán', { exact: true })
    .waitFor();
  const detail02 = checked(
    await own('GET', '/orders/' + second.id),
    200,
    'PG-02 customer history',
  );
  const admin02 = checked(
    await fixture.call(fixture.admin, 'GET', '/admin/orders/' + second.id, {
      token: fixture.staff.accessToken,
    }),
    200,
    'PG-02 Admin history',
  );
  for (const history of [detail02, admin02]) {
    assert.equal(history.paymentStatus, 'SETTLED');
    assert.equal(
      history.timeline.filter((event) => event.type === 'PaymentSettled')
        .length,
      1,
    );
  }
  const final02 = await persisted(ctx, second.id);
  assert.deepEqual(
    [
      final02.transactionId,
      final02.attemptRef,
      final02.receiptId,
      final02.eventId,
    ],
    [
      pending02.transactionId,
      pending02.attemptRef,
      pending02.receiptId,
      pending02.eventId,
    ],
  );
  assert.deepEqual(
    [
      final02.orderStatus,
      final02.paymentStatus,
      final02.ingressSources,
      final02.ingressCount,
      final02.receiptCount,
      final02.settlementCount,
    ],
    ['AWAITING_CONFIRMATION', 'SETTLED', ['WEBHOOK'], 1, 1, 1],
  );
  assert(final02.settlingReceiptId);
  assert.deepEqual(
    checked(
      await own('GET', '/orders/' + second.id),
      200,
      'repeat customer history',
    ),
    detail02,
  );
  const status02 = checked(
    await own('GET', '/orders/' + second.id + '/payment-status'),
    200,
    'PG-02 settled status',
  );
  assert.deepEqual(
    checked(
      await own('GET', '/orders/' + second.id + '/payment-status'),
      200,
      'PG-02 repeat status',
    ),
    status02,
  );
  await secondBrowser.page.close();
  console.log(
    'PASS PG-02: Storefront followed HTTP 303 while unpaid/verifying; signed webhook settled once with stable history',
  );
  const afterDuplicate = await eventually(
    'PG-08 identical signed callbacks and one notification',
    () => persisted(ctx, second.id),
    (state) =>
      ctx.gate.duplicateStatuses.length === 2 && state.notificationSent === 1,
  );
  assert.deepEqual(ctx.gate.duplicateStatuses, [204, 204]);
  assert.deepEqual(afterDuplicate.reservations, pending02.reservations);
  assert.deepEqual(afterDuplicate.stockMovements, pending02.stockMovements);
  assert.deepEqual(
    [
      afterDuplicate.ingressCount,
      afterDuplicate.receiptCount,
      afterDuplicate.settlementCount,
      afterDuplicate.notifications,
      afterDuplicate.notificationAttempts,
    ],
    [1, 1, 1, 1, 1],
  );
  console.log(
    'PASS PG-08: concurrent signed callback copies preserved one receipt, hold and sent notification',
  );
} finally {
  await browser?.close();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await run?.cleanup();
  } finally {
    await lock.close();
    await rm(lockPath, { force: true });
  }
}
