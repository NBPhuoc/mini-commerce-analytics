import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const storefront = process.env.STOREFRONT_BASE_URL;
assert(storefront, 'Set STOREFRONT_BASE_URL to the running storefront');
const browser = await chromium.launch({ headless: true });

try {
  const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
  page.setDefaultTimeout(10_000);
  let releaseFirstResponse;
  const firstResponse = new Promise((resolve) => {
    releaseFirstResponse = resolve;
  });
  const firstRequest = page.waitForRequest(
    (request) => request.url().includes('/api/v1/products?'),
    { timeout: 10_000 },
  );
  let productRequests = 0;
  let failInitialResponses = true;

  await page.route('**/api/v1/categories*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: [], total: 0, page: 1, pageSize: 100 }),
    }),
  );
  await page.route('**/api/v1/products*', async (route) => {
    productRequests += 1;
    if (failInitialResponses) {
      await firstResponse;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ message: 'Synthetic unavailable response' }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: [], total: 0, page: 1, pageSize: 20 }),
    });
  });

  await page.goto(new URL('/catalog', storefront).href, {
    waitUntil: 'domcontentloaded',
  });
  await firstRequest;
  assert.match(
    await page.getByRole('status').innerText(),
    /Đang tải sản phẩm/u,
  );
  releaseFirstResponse();
  const alert = page.locator('.catalog-message.error');
  await alert.getByText('Không thể tải danh sách sản phẩm.').waitFor();
  assert.match(await alert.innerText(), /Không thể tải danh sách sản phẩm/u);
  failInitialResponses = false;
  await page.getByRole('button', { name: 'Thử lại' }).click();
  await page.getByRole('heading', { name: 'Chưa tìm thấy sản phẩm' }).waitFor();
  assert.match(
    await page.locator('.empty-state').innerText(),
    /Thử bỏ bớt bộ lọc/u,
  );
  assert(productRequests >= 2, 'failed request retried once');
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
    '360px catalog has no horizontal overflow',
  );
  console.log('PASS M2 catalog loading, error retry and empty states at 360px');
} finally {
  await browser.close();
}
