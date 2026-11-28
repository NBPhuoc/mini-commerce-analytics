import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
await new Promise((resolve, reject) =>
  server.close((e) => (e ? reject(e) : resolve())),
);
const root = fileURLToPath(new URL('../../apps/storefront/', import.meta.url));
const next = fileURLToPath(
  new URL(
    '../../apps/storefront/node_modules/next/dist/bin/next',
    import.meta.url,
  ),
);
const child = spawn(
  process.execPath,
  [next, 'dev', '-H', '127.0.0.1', '-p', String(port)],
  {
    cwd: root,
    env: { ...process.env, NODE_ENV: 'development' },
    stdio: 'ignore',
  },
);
const origin = `http://127.0.0.1:${port}`;
let browser;
try {
  const deadline = Date.now() + 30000;
  while (true) {
    if (child.exitCode !== null || Date.now() > deadline)
      throw new Error('Storefront did not start');
    try {
      if ((await fetch(origin, { signal: AbortSignal.timeout(1000) })).ok)
        break;
    } catch {
      // Wait for the isolated server to start.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  browser = await chromium.launch({ headless: true });
  for (const outcome of [
    'failed-refresh',
    'retry-401',
    'refresh-success',
    'other-error',
  ]) {
    const page = await browser.newPage({
      viewport: { width: 360, height: 800 },
    });
    let loggedIn = false;
    let failed = false;
    await page.route('**/api/v1/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      let status = 200;
      let body = {};
      if (path.endsWith('/auth/login')) {
        loggedIn = true;
        body = { accessToken: 'synthetic-access' };
      } else if (path.endsWith('/auth/refresh')) {
        status = outcome === 'failed-refresh' ? 401 : 200;
        body = { accessToken: 'synthetic-refreshed' };
      } else if (path.endsWith('/me/addresses')) {
        body = { items: [] };
      } else if (path.endsWith('/me') && request.method() === 'PATCH') {
        if (outcome === 'other-error') {
          status = 400;
          body = { message: 'Tên không hợp lệ' };
        } else if (!failed || outcome === 'retry-401') {
          failed = true;
          status = 401;
          body = { message: 'synthetic server denial' };
        }
      } else if (path.endsWith('/me') && loggedIn) {
        body = {
          displayName: 'Khách thử nghiệm',
          email: 'test@example.invalid',
        };
      } else {
        throw new Error('Unexpected fixture request');
      }
      await route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    });
    await page.goto(origin);
    const login = async () => {
      await page.getByLabel('Email').fill('test@example.invalid');
      await page.getByLabel('Mật khẩu').fill('synthetic-password');
      await page
        .getByRole('button', { name: 'Đăng nhập', exact: true })
        .click();
      await page
        .getByRole('heading', { name: 'Hồ sơ của Khách thử nghiệm' })
        .waitFor();
    };
    await login();
    await page.getByRole('button', { name: 'Lưu hồ sơ' }).click();
    const status = page.getByRole('status');
    const expected =
      outcome === 'refresh-success'
        ? 'Hồ sơ đã được cập nhật.'
        : outcome === 'other-error'
          ? 'Tên không hợp lệ'
          : 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.';
    await page.waitForFunction(
      (message) =>
        document.querySelector('[role="status"]')?.textContent === message,
      expected,
    );
    assert.equal(await status.isVisible(), true);
    if (outcome === 'failed-refresh' || outcome === 'retry-401') {
      assert.equal(
        await page
          .getByRole('heading', { name: 'Hồ sơ của Khách thử nghiệm' })
          .count(),
        0,
      );
      await login();
    }
    await page.close();
  }
  console.log(
    'PASS isolated Chromium: expiry, retry login, refresh and other errors',
  );
} finally {
  if (browser) await browser.close();
  child.kill();
}
