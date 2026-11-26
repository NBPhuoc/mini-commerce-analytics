import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const storefront =
  process.env.M3_STOREFRONT_BASE_URL ?? process.env.STOREFRONT_BASE_URL;
const email = process.env.M3_CUSTOMER_EMAIL;
const password = process.env.M3_CUSTOMER_PASSWORD;
assert(
  storefront && email && password,
  'Set M3_STOREFRONT_BASE_URL, M3_CUSTOMER_EMAIL, and M3_CUSTOMER_PASSWORD',
);
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
  await page.goto(`${storefront}/account`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Mật khẩu').fill(password);
  await page.getByRole('button', { name: 'Đăng nhập' }).click();
  await page.locator('input[name="displayName"]').waitFor();
  await page.goto(`${storefront}/checkout`);
  await page.getByRole('heading', { name: 'Thanh toán' }).waitFor();
  await page.getByLabel('Ghi chú giao hàng').waitFor();
  assert.equal(
    await page.getByRole('button', { name: 'Xác nhận đặt hàng' }).count(),
    0,
    'Placement requires an authoritative quote and explicit review',
  );
  await page.goto(`${storefront}/orders`);
  await page.getByRole('heading', { name: 'Đơn hàng của bạn' }).waitFor();
} finally {
  await browser.close();
}
