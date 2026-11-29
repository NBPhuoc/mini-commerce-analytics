import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright-core';
import { completeCheckout } from './checkout.mjs';
async function activateByKeyboard(page, control, key = 'Enter') {
  await control.focus();
  assert.equal(
    await control.evaluate((element) => element === document.activeElement),
    true,
    'keyboard control receives focus',
  );
  await page.keyboard.press(key);
}

const shop = new URL(process.env.STOREFRONT_BASE_URL);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(shop.hostname));
const email = `m3-browser-${randomBytes(7).toString('hex')}@example.test`;
const password = randomBytes(20).toString('hex');
async function request(method, path, status, body, token) {
  const response = await fetch(new URL('/api/v1' + path, shop), {
    method,
    headers: {
      Origin: shop.origin,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json();
  assert.equal(
    response.status,
    status,
    `${method} ${path} ${result.code ?? ''}`,
  );
  return result;
}

const { items } = await request('GET', '/products', 200);
const product = items.find(({ name }) => name.startsWith('Sản phẩm cart '));
assert(product, 'Run the M3 synthetic catalog fixture first');
const sku = product.skus[0];
const customer = await request('POST', '/auth/register', 201, {
  email,
  password,
  displayName: 'Khách Chromium',
});
const cart = await request(
  'GET',
  '/cart',
  200,
  undefined,
  customer.accessToken,
);
await request(
  'PUT',
  '/cart/lines/' + sku.id,
  200,
  {
    expectedVersion: cart.version,
    quantity: 5,
  },
  customer.accessToken,
);

await request(
  'POST',
  '/me/addresses',
  201,
  {
    recipientName: 'Khách Chromium',
    phone: '0900000000',
    locality: 'TP.HCM',
    detail: 'Địa chỉ tổng hợp',
  },
  customer.accessToken,
);

const browser = await chromium.launch({ headless: true });
try {
  const width = Number(process.env.MEC_TEST_BROWSER_WIDTH ?? '360');
  assert([360, 1440].includes(width), 'Use a baseline mobile or desktop width');
  const page = await browser.newPage({
    viewport: { width, height: width === 360 ? 800 : 900 },
  });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(new URL(`/products/${product.id}`, shop).href);
  await page.getByRole('heading', { name: product.name }).waitFor();
  await page
    .getByRole('combobox', { name: 'Chọn biến thể' })
    .selectOption({ index: 0 });
  await page
    .getByRole('spinbutton', { name: 'Số lượng', exact: true })
    .fill('7');
  await activateByKeyboard(
    page,
    page.getByRole('button', { name: 'Thêm vào giỏ hàng', exact: true }),
  );
  await page.getByRole('link', { name: 'Xem giỏ hàng', exact: true }).click();
  await page.getByText(/Giỏ hàng khách/u).waitFor();
  assert.equal(
    await page.locator('.cart-line').getByRole('spinbutton').inputValue(),
    '7',
  );
  const lineTotal = `${(BigInt(sku.price) * 7n).toLocaleString('vi-VN')} ₫`;
  await page.getByText(`Thành tiền: ${lineTotal}`, { exact: true }).waitFor();
  await page.getByText(`Tạm tính: ${lineTotal}`, { exact: true }).waitFor();

  await page.getByRole('link', { name: 'Đăng nhập để gộp giỏ hàng' }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Mật khẩu').fill(password);
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await page.waitForURL(new URL('/cart', shop).href);
  await page.getByRole('button', { name: 'Gộp giỏ hàng khách' }).click();
  await page
    .getByRole('heading', { name: 'Cần chọn cách xử lý sản phẩm đã gộp' })
    .waitFor();
  await page.getByText(/khách 7, tài khoản 5/u).waitFor();
  await page.reload();
  await page
    .getByRole('heading', { name: 'Cần chọn cách xử lý sản phẩm đã gộp' })
    .waitFor();
  const keepAccount = page.getByRole('radio', {
    name: 'Giữ số lượng tài khoản',
  });
  await activateByKeyboard(page, keepAccount, 'Space');
  await activateByKeyboard(
    page,
    page.getByRole('button', { name: 'Lưu lựa chọn' }),
  );
  await page
    .getByRole('heading', { name: 'Cần chọn cách xử lý sản phẩm đã gộp' })
    .waitFor({ state: 'hidden' });
  assert.equal(
    await page.locator('.cart-line').getByRole('spinbutton').inputValue(),
    '5',
  );
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  );
  assert.deepEqual(pageErrors, []);
  console.log(
    `PASS M3 Chromium guest cart, login return, persisted conflict, explicit resolution at ${width}px`,
  );
  await completeCheckout(page);
  assert.deepEqual(pageErrors, []);
} finally {
  await browser.close();
}
