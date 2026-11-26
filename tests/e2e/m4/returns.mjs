import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import {
  admin,
  call,
  shop,
  placed,
  customer,
  staff,
  sku,
  stockRoute,
} from '../../integration/m3-live/cart-quote.mjs';

const orderPath = '/orders/' + placed.id;
const opsPath = '/admin' + orderPath;
const api = new URL(process.env.MERCHANT_API_BASE_URL);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(api.hostname));
assert.equal(placed.lines[0].quantity, 2);
const own = (method, path, body) =>
  call(shop, method, path, {
    token: customer.accessToken,
    body,
  });
const ops = (path) => call(admin, 'GET', path, { token: staff.accessToken });
function checked(response, status = 200) {
  assert.equal(response.status, status, response.data?.code);
  return response.data;
}
async function until(read, good, label) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await read();
    if (good(result)) return result;
    await delay(350);
  }
  assert.fail('Timed out waiting for ' + label);
}
const attempt = checked(
  await own('POST', orderPath + '/payment-attempts', {
    expectedVersion: placed.version,
  }),
  201,
);
const hosted = new URL(attempt.attempt.checkoutUrl);
assert.equal(hosted.origin, api.origin);
const paid = await fetch(hosted, {
  method: 'POST',
  body: new URLSearchParams({ action: 'PAY' }),
  redirect: 'manual',
  signal: AbortSignal.timeout(10_000),
});
assert.equal(paid.status, 303);
await until(
  async () => checked(await own('GET', orderPath + '/payment-status')),
  (status) => status.paymentStatus === 'SETTLED',
  'signed payment',
);

async function balance(physical, reserved) {
  const rows = checked(await ops('/admin/inventory?pageSize=100')).items;
  const row = rows.find((item) => item.skuId === sku.id);
  assert(row);
  assert.deepEqual([row.physical, row.reserved], [physical, reserved]);
}
const refundRows = async () =>
  checked(await ops('/admin/refunds')).items.filter(
    (row) => row.orderId === placed.id,
  );

const operator = {
  email: 'return-operator-' + randomBytes(8).toString('hex') + '@example.test',
  password: randomBytes(24).toString('hex'),
};
const operatorAccount = checked(
  await call(shop, 'POST', '/auth/register', {
    body: { ...operator, displayName: 'Synthetic operator' },
  }),
  201,
);
checked(
  await call(
    admin,
    'POST',
    '/admin/accounts/' + operatorAccount.profile.id + '/roles',
    {
      token: staff.accessToken,
      body: {
        roles: ['Operator'],
        reason: 'Synthetic fulfillment permissions fixture',
      },
    },
  ),
);
const operatorSession = checked(
  await call(admin, 'POST', '/auth/login', { body: operator }),
);
const browser = await chromium.launch({ headless: true });
async function openOrder(email, password) {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  page.on('dialog', (dialog) => void dialog.accept());
  await page.goto(admin.href);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Mật khẩu').fill(password);
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await page
    .getByRole('row')
    .filter({ hasText: placed.orderCode })
    .getByRole('button', { name: 'Chi tiết' })
    .click();
  const detail = page.getByRole('article').filter({
    has: page.getByRole('heading', {
      name: `Đơn ${placed.orderCode}`,
      exact: true,
    }),
  });
  await detail.waitFor();
  return { page, detail, reason: page.getByLabel('Lý do thao tác') };
}
try {
  let { page, detail, reason } = await openOrder(
    operator.email,
    operator.password,
  );
  assert.equal(
    await page.getByRole('heading', { name: 'Nghĩa vụ hoàn tiền' }).count(),
    0,
  );
  assert.equal(
    await page.getByRole('heading', { name: 'Yêu cầu hủy đang chờ' }).count(),
    0,
  );
  const close = 'Đóng ngoại lệ và tạo nghĩa vụ hoàn toàn bộ';
  const retry = 'Thử giao lại';
  const fail = 'Ghi nhận giao thất bại';
  const control = (label) =>
    detail.getByRole('button', { name: label, exact: true });
  async function command(name, label, expected) {
    const receipt = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname ===
          '/api/v1' + opsPath + '/actions/' + name,
    );
    await control(label).click();
    const response = await receipt;
    assert.equal(response.status(), 200, name);
    assert.equal((await response.json()).status, expected, name);
  }

  await balance(10, 2);
  await command('confirm', 'Xác nhận đơn đã thanh toán', 'CONFIRMED');
  await command('prepare', 'Bắt đầu chuẩn bị', 'PROCESSING');
  await command('pack', 'Xác nhận đóng gói', 'PROCESSING');
  await command('handover', 'Bàn giao vận chuyển', 'IN_FULFILLMENT');
  await balance(8, 0);
  await reason.fill('Synthetic failed shipment');
  await command('fail', fail, 'DELIVERY_EXCEPTION');
  await balance(8, 0);
  await control(retry).waitFor();
  assert.equal(await control(close).count(), 0);
  await command('retry', retry, 'IN_FULFILLMENT');
  await balance(8, 0);
  await command('fail', fail, 'DELIVERY_EXCEPTION');
  await balance(8, 0);

  async function inspect(sellable, unsellable, note) {
    await detail.getByLabel(/^Số lượng bán lại/u).fill(String(sellable));
    await detail
      .getByLabel(/^Số lượng không bán lại/u)
      .fill(String(unsellable));
    await detail.getByLabel(/^Lý do kiểm nhận/u).fill(note);
    await command('inspect', 'Lưu kiểm nhận', 'DELIVERY_EXCEPTION');
  }
  await inspect(1, 0, 'Synthetic sellable');
  await detail
    .getByText(/đã kiểm nhận 1 bán lại \/ 0 không bán lại/u)
    .waitFor();
  await balance(9, 0);
  assert.equal(await control(retry).count(), 0);
  assert.equal(await control(close).count(), 0);
  await inspect(0, 1, 'Synthetic unsellable');
  await detail
    .getByText(/đã kiểm nhận 1 bán lại \/ 1 không bán lại/u)
    .waitFor();
  await balance(9, 0);
  assert.equal(await control(close).count(), 0);
  assert.deepEqual(await refundRows(), []);
  const current = checked(
    await call(admin, 'GET', opsPath + '/return', {
      token: operatorSession.accessToken,
    }),
  );
  const forbidden = await call(admin, 'POST', opsPath + '/actions/close', {
    token: operatorSession.accessToken,
    body: { expectedVersion: current.version, reason: 'Synthetic role guard' },
  });
  assert.equal(forbidden.status, 403);
  assert.deepEqual(await refundRows(), []);
  ({ page, detail, reason } = await openOrder(
    'admin@example.test',
    process.env.MEC_DEMO_ADMIN_PASSWORD,
  ));
  await reason.fill('Synthetic fully inspected return');
  await control('Tải thông tin kiểm nhận hàng trả').click();
  await command('close', close, 'CANCELLED');
  await detail.getByText(/· CANCELLED ·/u).waitFor();

  const [obligation, ...duplicateObligations] = await refundRows();
  assert(obligation);
  assert.equal(duplicateObligations.length, 0);
  assert.deepEqual(
    [obligation.status, obligation.reasonCode, obligation.amount],
    ['REQUIRED', 'FAILED_DELIVERY', placed.total],
  );
  const refund = page
    .getByRole('listitem')
    .filter({ hasText: `Đơn ${placed.id} ·` });
  const approval = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname ===
        '/api/v1/admin/refunds/' + obligation.id + '/actions/approve',
  );
  await refund
    .getByRole('button', { name: 'Duyệt hoàn tiền toàn bộ', exact: true })
    .click();
  assert.equal((await approval).status(), 200);
  await until(
    refundRows,
    (rows) =>
      rows.length === 1 &&
      rows[0].id === obligation.id &&
      rows[0].status === 'CONFIRMED' &&
      rows[0].amount === placed.total,
    'verified full refund',
  );
  await page.getByRole('button', { name: 'Tải lại danh sách' }).click();
  await refund.getByText(/CONFIRMED/u).waitFor();
  await balance(9, 0);
  const movements = checked(await ops(stockRoute + '/movements')).items;
  assert.deepEqual(
    movements
      .filter((row) => row.effectType === 'RETURN')
      .map((row) => [row.deltaPhysical, row.deltaReserved]),
    [[1, 0]],
  );
  console.log(
    'PASS E05 Operator browser split return and Admin-only closure with verified full refund',
  );
} finally {
  await browser.close();
}
