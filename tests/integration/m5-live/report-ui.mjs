import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const e2e = createRequire(new URL('../../e2e/package.json', import.meta.url));
const { chromium } = e2e('playwright-core');
const fixture = JSON.parse(
  await readFile(
    new URL(
      '../../../data/elt/tests/fixtures/s05-prepaid.json',
      import.meta.url,
    ),
    'utf8',
  ),
);
const adminRoot = fileURLToPath(
  new URL('../../../apps/admin/', import.meta.url),
);
const vite = fileURLToPath(
  new URL('../../../apps/admin/node_modules/vite/bin/vite.js', import.meta.url),
);
const skuId = '6c9132d0-58d0-4a68-9a3d-8c8b7c0d4671';
const categoryId = 's05-fixture-category';
const demoLabel =
  'Dữ liệu thử nghiệm (demo), không phản ánh giao dịch thực tế.';
const { expected, businessDays } = fixture;
const makeDailyRow = (day) => ({
  business_date: businessDays[day],
  placed_orders: String(expected[day].placed),
  ordered_merchandise_vnd: String(expected[day].orderedMerchandiseVnd),
  delivered_orders: String(expected[day].delivered),
  completed_orders: String(expected[day].completed),
  delivered_merchandise_vnd: String(expected[day].deliveredMerchandiseVnd),
  collected_vnd: String(expected[day].collectedVnd),
  refunded_vnd: String(expected[day].refundedVnd),
  net_cash_vnd: String(expected[day].netCashVnd),
  aov_vnd: expected[day].aovVnd === null ? null : String(expected[day].aovVnd),
  cancellationRate: expected[day].placedCohortCancelRate,
});
const report = {
  state: 'current',
  publication: {
    version: 's05-ui-fixture',
    cutoffRevision: '42',
    cutoffAt: '2026-11-28T00:00:00.000Z',
    lastSuccessAt: '2026-11-28T00:01:00.000Z',
    stale: false,
  },
  dataState: 'available',
  items: [makeDailyRow('D'), makeDailyRow('D1')],
};

async function listenEphemeral(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

const portServer = createServer();
const port = await listenEphemeral(portServer);
await closeServer(portServer);
const origin = `http://127.0.0.1:${port}`;
const server = spawn(
  process.execPath,
  [vite, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
  { cwd: adminRoot, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
);
let serverOutput = '';
server.stdout.on('data', (chunk) => (serverOutput += chunk));
server.stderr.on('data', (chunk) => (serverOutput += chunk));
let browser;
try {
  let ready = false;
  const deadline = Date.now() + 20_000;
  while (!ready && Date.now() < deadline) {
    if (server.exitCode !== null)
      throw new Error(`Vite exited before readiness: ${serverOutput}`);
    try {
      ready = (await fetch(origin, { signal: AbortSignal.timeout(1000) })).ok;
    } catch {
      await delay(100);
    }
  }
  assert(ready, `Vite did not become ready: ${serverOutput}`);

  browser = await chromium.launch({ headless: true });
  assert.equal(browser.version(), '156.0.8078.4', 'pinned Chromium version');
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  const analyticsRequests = [];
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const json = (body, status = 200) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    if (url.pathname === '/api/v1/auth/refresh')
      return json({ message: 'No browser session' }, 401);
    if (url.pathname === '/api/v1/auth/login')
      return json({ accessToken: 'synthetic-m5-ui-token' });
    if (url.pathname === '/api/v1/me')
      return json({
        id: 'synthetic-analyst',
        email: 'analyst@example.test',
        displayName: 'Synthetic Analyst',
        roles: ['Analyst'],
      });
    if (url.pathname.startsWith('/api/v1/analytics/')) {
      analyticsRequests.push(url);
      if (url.pathname === '/api/v1/analytics/products')
        return json({
          ...report,
          items: [
            {
              business_date: businessDays.D1,
              sku_id: skuId,
              sku_name: 'S05 fixture SKU',
              category_id: categoryId,
              category_name: 'S05 fixture category',
              delivered_quantity: '1',
              delivered_merchandise_vnd: '200000',
            },
          ],
        });
      return json(report);
    }
    return json({ message: `Unexpected API request ${url.pathname}` }, 404);
  });

  await page.goto(origin);
  await page.getByLabel('Email').fill('analyst@example.test');
  await page.getByLabel('Mật khẩu').fill('synthetic-password');
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await page.getByRole('heading', { name: 'Phân tích kinh doanh' }).waitFor();
  assert.equal(
    await page
      .getByRole('heading', { name: 'Quản lý tài khoản · Admin' })
      .count(),
    0,
  );
  await page.getByRole('note').getByText(demoLabel, { exact: true }).waitFor();
  const table = page.getByRole('tabpanel').getByRole('table');
  await table.waitFor();
  const columnHeaders = await table.getByRole('columnheader').allTextContents();
  const aovColumn = columnHeaders.findIndex(
    (header) => header.trim() === 'aov_vnd',
  );
  const cancellationColumn = columnHeaders.findIndex(
    (header) => header.trim() === 'cancellationRate',
  );
  assert.notEqual(aovColumn, -1);
  assert.notEqual(cancellationColumn, -1);
  const rows = table.getByRole('row');
  assert.equal(
    await rows.nth(1).getByRole('cell').nth(aovColumn).innerText(),
    'N/A',
  );
  assert.equal(
    await rows.nth(2).getByRole('cell').nth(cancellationColumn).innerText(),
    'N/A',
  );
  assert.equal(await page.getByLabel('SKU ID').count(), 0);

  await page.getByRole('tab', { name: 'Sản phẩm' }).click();
  await page.getByLabel('SKU ID').waitFor();
  await page.getByLabel('SKU ID').fill(skuId);
  await page.getByLabel('Danh mục ID').fill(categoryId);
  const filteredProducts = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === '/api/v1/analytics/products' &&
      url.searchParams.get('skuId') === skuId &&
      url.searchParams.get('categoryId') === categoryId
    );
  });
  await page.getByRole('button', { name: 'Áp dụng', exact: true }).click();
  const filteredResponse = await filteredProducts;
  assert.equal(filteredResponse.status(), 200);
  const filteredUrl = new URL(filteredResponse.url());
  assert.equal(filteredUrl.searchParams.get('skuId'), skuId);
  assert.equal(filteredUrl.searchParams.get('categoryId'), categoryId);

  const ordersResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/v1/analytics/orders';
  });
  await page.getByRole('tab', { name: 'Đơn hàng' }).click();
  const response = await ordersResponse;
  const ordersUrl = new URL(response.url());
  assert.equal(ordersUrl.searchParams.has('skuId'), false);
  assert.equal(ordersUrl.searchParams.has('categoryId'), false);
  assert.equal(await page.getByLabel('SKU ID').count(), 0);
  assert.equal(await page.getByLabel('Danh mục ID').count(), 0);
  assert(analyticsRequests.some((url) => url.pathname.endsWith('/overview')));
  console.log(
    'PASS M5 Analyst UI: S05 zero-denominator N/A, demo label, and merchandise-only filters',
  );
} finally {
  await browser?.close();
  server.kill();
  if (server.exitCode === null)
    await Promise.race([once(server, 'exit'), delay(5000)]);
}
