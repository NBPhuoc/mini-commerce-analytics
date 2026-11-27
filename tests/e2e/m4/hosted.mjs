import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import {
  admin,
  call,
  shop,
  placed,
  credentials,
  customer,
  staff,
  sku,
  stockRoute,
} from '../../integration/m3-live/cart-quote.mjs';

const api = new URL(process.env.MERCHANT_API_BASE_URL);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(api.hostname));
async function activateByKeyboard(page, control, key = 'Enter') {
  await control.focus();
  assert.equal(
    await control.evaluate((element) => element === document.activeElement),
    true,
    'keyboard control receives focus',
  );
  await page.keyboard.press(key);
}

const order = new URL('/orders/' + placed.id, shop);
const landing = new URL('/', shop);
landing.searchParams.set('returnTo', '/orders');
const browser = await chromium.launch({ headless: true });
try {
  const operator = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  operator.on('dialog', (dialog) => void dialog.accept());
  await operator.goto(admin.href);
  await operator.getByLabel('Email').fill('admin@example.test');
  await operator
    .getByLabel('Mật khẩu')
    .fill(process.env.MEC_DEMO_ADMIN_PASSWORD);
  await activateByKeyboard(
    operator,
    operator.getByRole('button', { name: 'Đăng nhập', exact: true }),
  );
  const orderRow = operator
    .getByRole('row')
    .filter({ hasText: placed.orderCode });
  await orderRow.getByRole('button', { name: 'Chi tiết' }).click();
  const detail = operator.getByRole('article').filter({
    has: operator.getByRole('heading', {
      name: `Đơn ${placed.orderCode}`,
      exact: true,
    }),
  });
  await detail.waitFor();
  const confirm = detail.getByRole('button', {
    name: 'Xác nhận đơn đã thanh toán',
  });
  assert(
    await confirm.isDisabled(),
    'Operator can only confirm after verified prepayment',
  );

  const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
  await page.goto(landing.href);
  await page.getByLabel('Email').fill(credentials.email);
  await page.getByLabel('Mật khẩu').fill(credentials.password);
  await activateByKeyboard(
    page,
    page.getByRole('button', { name: 'Đăng nhập', exact: true }),
  );
  await page.waitForURL(new URL('/orders', shop).href);
  await page.getByRole('link', { name: placed.orderCode, exact: true }).click();
  await page.waitForURL(order.href);
  await page.getByRole('heading', { name: placed.orderCode }).waitFor();

  const own = (suffix = '') =>
    call(shop, 'GET', order.pathname + suffix, { token: customer.accessToken });
  const ledger = () =>
    call(admin, 'GET', stockRoute + '/movements', { token: staff.accessToken });
  const snapshot = async () => {
    const responses = await Promise.all([
      own(),
      own('/payment-status'),
      ledger(),
    ]);
    for (const response of responses) assert.equal(response.status, 200);
    return responses.map(({ data }) => data);
  };
  const before = await snapshot();
  const fakeReturn = new URL(order);
  fakeReturn.searchParams.set('paymentStatus', 'SETTLED');
  fakeReturn.searchParams.set('status', 'success');
  const loadedStatus = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname ===
      '/api/v1' + order.pathname + '/payment-status',
  );
  await page.goto(fakeReturn.href);
  const reportedStatus = await loadedStatus;
  assert.equal((await reportedStatus.json()).paymentStatus, 'UNPAID');
  await page
    .getByRole('button', {
      name: 'Thanh toán trực tuyến (ONLINE_MOCK)',
      exact: true,
    })
    .waitFor();
  assert.equal(
    await page.getByText('Đã xác nhận thanh toán', { exact: true }).count(),
    0,
  );

  const rejected = await fetch(
    new URL('/api/v1/integrations/mock/webhooks', api),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Mock-Key-Id': 'mec-local-v1',
        'X-Mock-Timestamp': String(Math.floor(Date.now() / 1000)),
        'X-Mock-Signature': 'v1=' + randomBytes(32).toString('hex'),
      },
      body: JSON.stringify({
        eventId: randomUUID(),
        type: 'TRANSACTION_SUCCEEDED',
        orderRef: placed.id,
        fixtureMarker: 'pg10-do-not-log-body',
      }),
      signal: AbortSignal.timeout(10000),
    },
  );
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json()).code, 'INVALID_EVIDENCE');
  assert.deepEqual(await snapshot(), before);
  console.log(
    'PASS PG-10 simulated success return and invalid signed callback preserved payment, order and stock',
  );

  await activateByKeyboard(
    page,
    page.getByRole('button', {
      name: 'Thanh toán trực tuyến (ONLINE_MOCK)',
      exact: true,
    }),
  );
  await page.waitForURL(
    (url) =>
      url.origin === api.origin &&
      url.pathname.startsWith('/api/v1/mock-payment/checkout/'),
  );
  await page
    .getByRole('heading', { name: 'MOCK PAYMENT — DEMO ONLY' })
    .waitFor();
  assert.equal(await page.locator('input').count(), 0);
  const submitted = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).origin === api.origin,
  );
  await activateByKeyboard(
    page,
    page.getByRole('button', { name: 'Pay', exact: true }),
  );
  const redirect = await submitted;
  assert.equal(redirect.status(), 303);
  assert.equal(redirect.headers().location, order.href);
  await page.waitForURL(order.href);
  await page.getByText('Đã xác nhận thanh toán', { exact: true }).waitFor();
  assert.equal(
    await page
      .getByRole('button', {
        name: 'Thanh toán trực tuyến (ONLINE_MOCK)',
        exact: true,
      })
      .count(),
    0,
  );
  await operator.getByRole('button', { name: 'Tải lại danh sách' }).click();
  for (const [command, label, state] of [
    ['confirm', 'Xác nhận đơn đã thanh toán', 'CONFIRMED'],
    ['prepare', 'Bắt đầu chuẩn bị', 'PROCESSING'],
    ['pack', 'Xác nhận đóng gói', 'PROCESSING'],
    ['handover', 'Bàn giao vận chuyển', 'IN_FULFILLMENT'],
    ['deliver', 'Xác nhận giao thành công', 'COMPLETED'],
  ]) {
    const control = detail
      .getByRole('button', { name: label, exact: true })
      .and(operator.locator(':enabled'));
    await control.waitFor();
    const committed = operator.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname ===
          `/api/v1/admin/orders/${placed.id}/actions/${command}`,
    );
    await activateByKeyboard(operator, control);
    const response = await committed;
    assert.equal(response.status(), 200, command);
    assert.equal((await response.json()).status, state, command);
  }
  await detail.getByText(/· COMPLETED ·/u).waitFor();
  await page.reload();
  await page.getByText('Hoàn tất', { exact: true }).waitFor();
  const balance = await call(admin, 'GET', '/admin/inventory?pageSize=100', {
    token: staff.accessToken,
  });
  assert.equal(balance.status, 200);
  const { physical, reserved } = balance.data.items.find(
    (item) => item.skuId === sku.id,
  );
  assert.equal(physical, 10 - placed.lines[0].quantity);
  assert.equal(reserved, 0);
  console.log(
    'PASS M4 Chromium 360px prepaid checkout and desktop Admin fulfillment on the same order',
  );
} finally {
  await browser.close();
}

const response = await call(shop, 'GET', order.pathname, {
  token: customer.accessToken,
});
assert.equal(response.status, 200);
const observed = response.data;
assert.equal(observed.status, 'COMPLETED');
for (const type of ['PaymentSettled', 'OrderCompleted'])
  assert.equal(
    observed.timeline.filter((event) => event.type === type).length,
    1,
  );
export { observed };
