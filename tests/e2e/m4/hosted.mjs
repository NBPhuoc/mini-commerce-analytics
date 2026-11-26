import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import {
  shop,
  placed,
  credentials,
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
  console.log(
    'PASS M4 Chromium 360px hosted mock checkout and merchant-authoritative return',
  );
} finally {
  await browser.close();
}
