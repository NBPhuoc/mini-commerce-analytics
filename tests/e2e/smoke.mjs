import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startMerchantApi } from '../integration/merchant-db/health.mjs';
import { verifyHealth } from '../contracts/health-runtime.mjs';
import { verifyProxy } from './proxy-check.mjs';

const appDirectory = (name) =>
  fileURLToPath(new URL(`../../apps/${name}/`, import.meta.url));
const children = [];
let api, browser, sentinel;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function freePort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

async function start(name, relative, args, port, apiUrl) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL(relative, import.meta.url)), ...args],
    {
      cwd: appDirectory(name),
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        API_INTERNAL_BASE_URL: apiUrl,
        NODE_ENV: 'production',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  children.push(child);
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited: ${output}`);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return url;
    } catch {
      /* server not ready */
    }
    await wait(200);
  }
  throw new Error(`server did not start: ${output}`);
}

try {
  let forwarded = 0;
  sentinel = createServer((_request, response) => {
    forwarded++;
    response.writeHead(418, { 'content-type': 'text/plain' });
    response.end('unexpected upstream forwarding');
  });
  const sentinelPort = await listen(sentinel);
  const sentinelUrl = `http://127.0.0.1:${sentinelPort}`;
  api = await startMerchantApi('');
  const apiUrl = await api.getUrl();
  await verifyHealth(apiUrl, 503);
  const storePort = await freePort();
  const store = await start(
    'storefront',
    '../../apps/storefront/node_modules/next/dist/bin/next',
    ['start', '-H', '127.0.0.1', '-p', String(storePort)],
    storePort,
    sentinelUrl,
  );
  const adminPort = await freePort();
  const admin = await start(
    'admin',
    '../../apps/admin/node_modules/vite/bin/vite.js',
    [
      'preview',
      '--host',
      '127.0.0.1',
      '--port',
      String(adminPort),
      '--strictPort',
    ],
    adminPort,
    sentinelUrl,
  );
  browser = await chromium.launch({ headless: true });
  assert.equal(browser.version(), '156.0.8078.4', 'pinned Chromium version');
  console.log(
    `Chromium ${browser.version()} (Playwright 1.64.1, revision 1248)`,
  );
  await verifyProxy(browser);
  for (const [name, base, heading] of [
    ['storefront', store, 'Chào mừng bạn đến với Mini Commerce'],
    ['admin', admin, 'Chào mừng đến trang quản trị'],
  ]) {
    for (const [label, viewport] of [
      ['mobile', { width: 360, height: 800 }],
      ['desktop', { width: 1440, height: 900 }],
    ]) {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      const unexpected = [];
      const errors = [];
      page.on('request', (request) => {
        if (new URL(request.url()).origin !== base)
          unexpected.push(request.url());
      });
      page.on('pageerror', (error) => errors.push(error.message));
      const response = await page.goto(base, {
        waitUntil: 'networkidle',
        timeout: 15000,
      });
      assert.equal(response.status(), 200);
      assert.equal(await page.locator('html').getAttribute('lang'), 'vi');
      assert.equal(
        await page.getByRole('heading', { name: heading }).count(),
        1,
      );
      assert.equal(
        await page.getByRole('heading', { name: heading }).isVisible(),
        true,
      );
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
        'no horizontal overflow',
      );
      for (const path of [
        '/internal',
        '/internal/mock',
        '/api/internal/mock',
        '/api/v1/internal/mock',
      ]) {
        const result = await page.evaluate(async (path) => {
          const response = await fetch(path, {
            headers: { accept: 'application/json' },
            redirect: 'manual',
          });
          return { status: response.status, body: await response.text() };
        }, path);
        assert.equal(result.status, 404, `${name} ${path}`);
        assert.ok(!result.body.includes('unexpected upstream forwarding'));
      }
      assert.deepEqual(
        unexpected,
        [],
        `${name} unexpected browser destinations`,
      );
      assert.deepEqual(errors, [], `${name} browser errors`);
      await context.close();
      console.log(
        `PASS ${name} ${label} ${viewport.width}px: Vietnamese shell, no overflow, internal JSON paths 404, no external browser requests`,
      );
    }
  }
  assert.equal(
    forwarded,
    0,
    'no server-side forwarding to configured API sentinel',
  );
  console.log('PASS configured API sentinel received zero requests');
} finally {
  if (browser) await browser.close();
  for (const child of children) child.kill();
  await Promise.all(
    children.map(async (child) => {
      if (child.exitCode === null && child.signalCode === null)
        await Promise.race([once(child, 'exit'), wait(5000)]);
    }),
  );
  if (api) await api.close();
  if (sentinel) await new Promise((resolve) => sentinel.close(resolve));
}
