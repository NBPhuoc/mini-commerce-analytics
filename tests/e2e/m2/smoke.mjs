import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const storefront = process.env.STOREFRONT_BASE_URL;
const admin = process.env.ADMIN_BASE_URL;
assert(storefront, 'Set STOREFRONT_BASE_URL to the running storefront');
assert(admin, 'Set ADMIN_BASE_URL to the running admin app');
const browser = await chromium.launch({ headless: true });

try {
  for (const [label, viewport] of [
    ['mobile', { width: 360, height: 800 }],
    ['desktop', { width: 1440, height: 900 }],
  ]) {
    for (const [name, base, paths] of [
      [
        'storefront',
        storefront,
        [
          ['/', 'Chào mừng bạn đến với Mini Commerce'],
          ['/catalog', 'Khám phá sản phẩm'],
        ],
      ],
      ['admin', admin, [['/', 'Chào mừng đến trang quản trị']]],
    ]) {
      for (const [path, heading] of paths) {
        const context = await browser.newContext({ viewport });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        const response = await page.goto(new URL(path, base).href, {
          waitUntil: 'networkidle',
        });
        assert.equal(response.status(), 200, `${name} ${path}`);
        assert.equal(await page.locator('html').getAttribute('lang'), 'vi');
        await page.getByRole('heading', { name: heading }).waitFor();
        assert.equal(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          true,
          `${name} ${label} horizontal overflow`,
        );
        if (path === '/catalog') {
          await page.getByRole('textbox', { name: 'Tìm sản phẩm' }).waitFor();
          await page.getByRole('combobox', { name: 'Danh mục' }).waitFor();
          await page.getByRole('button', { name: 'Áp dụng bộ lọc' }).waitFor();
        }
        assert.deepEqual(errors, [], `${name} ${path} page errors`);
        await context.close();
        console.log(`PASS M2 ${name} ${path} ${label} ${viewport.width}px`);
      }
    }
  }
  console.log('PASS M2 entry-screen smoke');
} finally {
  await browser.close();
}
