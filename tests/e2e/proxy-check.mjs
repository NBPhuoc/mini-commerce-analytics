import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { createHealthProxy } from './proxy-fixture.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function raw(port, path, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: { 'x-probe': 'discard' },
        timeout: 3000,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end();
  });
}

export async function verifyProxy(browser) {
  const seen = [];
  const upstream = createServer((req, res) => {
    seen.push({ method: req.method, path: req.url, headers: req.headers });
    res.writeHead(req.url === '/health/live' ? 200 : 503, {
      'content-type': 'application/json',
    });
    res.end(JSON.stringify({ fixture: req.url }));
  });
  let proxy;
  let context;
  try {
    const upstreamPort = await listen(upstream);
    proxy = createHealthProxy(upstreamPort);
    const port = await listen(proxy);
    context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    for (const [path, status, body] of [
      ['/proxy/health/live', 200, { fixture: '/health/live' }],
      ['/proxy/health/ready', 503, { fixture: '/health/ready' }],
    ]) {
      const result = await page.evaluate(async (path) => {
        const response = await fetch(path, {
          headers: { 'x-probe': 'discard' },
        });
        return { status: response.status, body: await response.json() };
      }, path);
      assert.deepEqual(result, { status, body });
    }
    assert.deepEqual(
      seen.map(({ method, path }) => ({ method, path })),
      [
        { method: 'GET', path: '/health/live' },
        { method: 'GET', path: '/health/ready' },
      ],
    );
    for (const { headers } of seen) {
      assert.deepEqual(Object.keys(headers).sort(), [
        'accept',
        'connection',
        'host',
      ]);
      assert.equal(headers.accept, 'application/json');
      assert.equal(headers.host, `127.0.0.1:${upstreamPort}`);
    }
    const denied = [
      ['POST', '/proxy/health/live'],
      ['HEAD', '/proxy/health/ready'],
      ['GET', '/internal'],
      ['GET', '/proxy/internal/mock'],
      ['GET', '/proxy/provider'],
      ['GET', '/proxy/callback'],
      ['GET', '/api/v1/orders'],
      ['GET', '/proxy/health/live?url=http://127.0.0.1/'],
      ['GET', '/proxy/health/live/../internal'],
      ['GET', '/proxy/health/%6cive'],
      ['GET', '/proxy/health/live%2f..%2finternal'],
      ['GET', '/proxy/health/live%252f..%252finternal'],
      ['GET', '/proxy//health/live'],
      ['GET', '/proxy/health/live/'],
      ['GET', '/proxy/health/live\\..\\internal'],
      ['GET', 'http://127.0.0.1/proxy/health/live'],
      ['GET', '//127.0.0.1/proxy/health/live'],
      ['GET', '/proxy/health/live#fragment'],
    ];
    for (const [method, path] of denied) {
      assert.equal(await raw(port, path, method), 404, `${method} ${path}`);
      assert.equal(seen.length, 2, `denied before upstream: ${method} ${path}`);
    }
    const normalized = await page.evaluate(async () => {
      const response = await fetch('/proxy/health/live/../internal');
      return response.status;
    });
    assert.equal(normalized, 404, 'browser-normalized internal path');
    assert.equal(seen.length, 2, 'browser denial before upstream');
    console.log(
      `PASS proxy fixture: two browser health forwards; ${denied.length} raw and one browser-normalized denials before upstream`,
    );
  } finally {
    if (context) await context.close();
    if (proxy) await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }
}
