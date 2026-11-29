import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';

const admin = process.env.M2_ADMIN_BASE_URL ?? process.env.ADMIN_BASE_URL;
const storefront =
  process.env.M2_STOREFRONT_BASE_URL ?? process.env.STOREFRONT_BASE_URL;
const email = process.env.M2_STAFF_EMAIL;
const password = process.env.M2_STAFF_PASSWORD;
assert(admin && storefront, 'Set M2_ADMIN_BASE_URL and M2_STOREFRONT_BASE_URL');
assert(
  email && password,
  'Set M2_STAFF_EMAIL and M2_STAFF_PASSWORD to an isolated Admin or Operator',
);
const runId = randomUUID().slice(0, 8).toUpperCase();
const categoryName = `M2 thử nghiệm ${runId}`;
const productName = `Sản phẩm M2 ${runId}`;
const skuCode = `M2-${runId}`;
async function activateByKeyboard(page, control, key = 'Enter') {
  await control.focus();
  assert.equal(
    await control.evaluate((element) => element === document.activeElement),
    true,
    'keyboard control receives focus',
  );
  await page.keyboard.press(key);
}

const browser = await chromium.launch({ headless: true });
const errors = [];

try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(admin);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Mật khẩu').fill(password);
  await page.getByRole('button', { name: 'Đăng nhập' }).click();
  await page
    .getByRole('heading', { name: 'Danh mục và tồn kho' })
    .waitFor({ timeout: 15000 });

  await page.getByRole('textbox', { name: 'Tên danh mục' }).fill(categoryName);
  await activateByKeyboard(
    page,
    page.getByRole('button', { name: 'Tạo danh mục' }),
  );
  await page.getByRole('strong').filter({ hasText: categoryName }).waitFor();

  await page.getByRole('textbox', { name: 'Tên sản phẩm' }).fill(productName);
  await page.getByLabel('Mô tả').fill('Dữ liệu tổng hợp cho hành trình M2.');
  await page
    .locator('select[name=categoryId]')
    .selectOption({ label: categoryName });
  await page.getByRole('button', { name: 'Tạo bản nháp', exact: true }).click();
  await page.getByRole('button', { name: productName, exact: true }).waitFor();
  await page.getByRole('button', { name: productName, exact: true }).click();

  await page.getByLabel('Mã SKU').fill(skuCode);
  const attributes = page.getByLabel('Thuộc tính (ví dụ màu=đen, cỡ=M)');
  await page.keyboard.press('Tab');
  assert(
    await attributes.evaluate((element) => element === document.activeElement),
  );
  await attributes.fill('thiếu giá trị=');
  await page.getByLabel('Giá (VND)').fill('59000');
  await activateByKeyboard(page, page.getByRole('button', { name: 'Lưu SKU' }));
  await page
    .getByRole('alert')
    .filter({ hasText: 'Nhập thuộc tính' })
    .waitFor();
  const errorId = await attributes.getAttribute('aria-describedby');
  assert.equal(errorId, 'sku-attributes-error');
  assert.equal(await attributes.getAttribute('aria-invalid'), 'true');
  assert.match(
    await page.locator(`#${errorId}`).innerText(),
    /Nhập thuộc tính theo dạng màu=đen/u,
  );
  await attributes.fill('màu=xanh, cỡ=M');
  await activateByKeyboard(page, page.getByRole('button', { name: 'Lưu SKU' }));
  await page.getByText(skuCode, { exact: false }).waitFor();

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p7sAAAAASUVORK5CYII=',
    'base64',
  );
  await page.locator('input[type=file]').setInputFiles({
    name: 'm2-synthetic.png',
    mimeType: 'image/png',
    buffer: png,
  });
  await page.getByRole('button', { name: 'Tải ảnh lên' }).click();
  await page.getByText('image/png').waitFor();

  const productRow = page
    .locator('.management-list article')
    .filter({ hasText: productName });
  page.once('dialog', (dialog) => dialog.accept());
  await productRow.getByRole('button', { name: 'Kích hoạt' }).click();
  await productRow
    .getByRole('button', { name: 'Ngừng bán' })
    .waitFor({ timeout: 10000 });

  await page.getByRole('button', { name: 'Tồn kho' }).click();
  const skuRow = page.locator('.ant-table-row').filter({ hasText: skuCode });
  await skuRow
    .getByRole('spinbutton', { name: `Điều chỉnh vật lý ${skuCode}` })
    .fill('10');
  await skuRow
    .getByRole('textbox', { name: `Lý do điều chỉnh ${skuCode}` })
    .fill('Nạp tồn tổng hợp cho kiểm tra M2');
  await skuRow.getByRole('button', { name: 'Điều chỉnh tồn' }).click();
  await page.getByText('Đã điều chỉnh tồn và ghi lịch sử.').waitFor();
  await skuRow.getByRole('button', { name: 'Xem lịch sử' }).click();
  await page.getByText('Nạp tồn tổng hợp cho kiểm tra M2').waitFor();

  const shop = await browser.newPage({ viewport: { width: 360, height: 800 } });
  shop.on('pageerror', (error) => errors.push(error.message));
  await shop.goto(new URL('/catalog', storefront).href);
  await shop.getByRole('textbox', { name: 'Tìm sản phẩm' }).fill(productName);
  await shop.getByRole('button', { name: 'Áp dụng bộ lọc' }).click();
  await shop
    .getByRole('heading', { name: productName })
    .waitFor({ timeout: 15000 });
  await shop.getByRole('link', { name: 'Xem chi tiết' }).click();
  await shop.getByRole('heading', { name: productName }).waitFor();
  await shop
    .getByRole('combobox', { name: 'Chọn biến thể' })
    .selectOption({ index: 0 });
  assert.match(
    await shop.locator('.selected-variant .price').innerText(),
    /59\.000/u,
  );
  assert.equal(
    await shop.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
    '360px storefront has no horizontal overflow',
  );
  assert.deepEqual(errors, [], 'browser page errors');
  console.log(
    `PASS M2 integrated synthetic journey: category ${categoryName}, draft/image/SKU/activation, physical stock movement/history, public filter/detail/variant`,
  );
} finally {
  await browser.close();
}
