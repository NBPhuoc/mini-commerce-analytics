import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { after, before, test } from 'node:test';
import { proxyBrowserRequest } from '../../../packages/contracts/dist/browser-proxy.js';
import './inventory-correlation.test.mjs';

const upstreamRequests = [];
let upstream;
let proxy;
let proxyOrigin;
const browserOrigin = 'http://127.0.0.1:4173';
const publicImagePath = '/api/v1/catalog/images/' + randomUUID();
const imageBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function listen(server) {
  server.listen(0, '127.0.0.1');
  return once(server, 'listening').then(
    () => `http://127.0.0.1:${server.address().port}`,
  );
}

before(async () => {
  upstream = createServer((request, response) => {
    upstreamRequests.push(request);
    request.resume();
    if (request.url === publicImagePath) {
      response.writeHead(200, {
        'content-type': 'image/png',
        'x-content-type-options': 'nosniff',
      });
      response.end(imageBytes);
      return;
    }
    if (request.url === '/api/v1/auth/password-reset/request') {
      response.writeHead(302, { location: 'http://127.0.0.1/private' });
      response.end();
      return;
    }
    const status = request.url === '/api/v1/me' ? 401 : 200;
    response.writeHead(status, {
      'content-type': 'application/json',
      'set-cookie': [
        'mec_admin_refresh=opaque; HttpOnly; Path=/api/v1/auth/refresh',
        'mec_admin_csrf=token; Path=/',
      ],
    });
    response.end(
      JSON.stringify(
        status === 401 ? { code: 'UNAUTHENTICATED' } : { ok: true },
      ),
    );
  });
  const upstreamOrigin = await listen(upstream);
  proxy = createServer(async (incoming, outgoing) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const method = incoming.method ?? 'GET';
    const request = new Request(
      new URL(incoming.url ?? '/', 'http://127.0.0.1'),
      {
        method,
        headers: incoming.headers,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      },
    );
    const response = await proxyBrowserRequest(request, {
      apiInternalBaseUrl: upstreamOrigin,
      browserOrigin,
    });
    outgoing.statusCode = response.status;
    for (const name of [
      'cache-control',
      'content-type',
      'retry-after',
      'x-content-type-options',
    ]) {
      const value = response.headers.get(name);
      if (value) outgoing.setHeader(name, value);
    }
    const cookies = response.headers.getSetCookie();
    if (cookies.length) outgoing.setHeader('set-cookie', cookies);
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  });
  proxyOrigin = await listen(proxy);
});

after(async () => {
  for (const server of [proxy, upstream]) {
    if (!server) continue;
    server.close();
    await once(server, 'close');
  }
});

test('preserves the media type, nosniff header and bytes of a public catalog image', async () => {
  const response = await fetch(proxyOrigin + publicImagePath);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), imageBytes);
});

test('catalog multipart media only forwards on its fixed upload route', async () => {
  const route = '/api/v1/admin/products/' + randomUUID() + '/images';
  const image = new Blob(['synthetic'], { type: 'image/png' });
  const upload = new FormData();
  upload.set('image', image, 'fixture.png');
  const before = upstreamRequests.length;
  const forwarded = await fetch(proxyOrigin + route, {
    method: 'POST',
    headers: { Origin: browserOrigin },
    body: upload,
  });
  assert.equal(forwarded.status, 200);
  assert.equal(upstreamRequests.length, before + 1);
  assert.match(
    upstreamRequests.at(-1).headers['content-type'],
    /^multipart\/form-data; boundary=/u,
  );
  const wrongRoute = await fetch(proxyOrigin + '/api/v1/auth/login', {
    method: 'POST',
    headers: { Origin: browserOrigin },
    body: upload,
  });
  assert.equal(wrongRoute.status, 415);
  assert.equal(upstreamRequests.length, before + 1);
});

test('allowlisted auth request forwards credentials, preserves JSON status and each Set-Cookie', async () => {
  const beforeCount = upstreamRequests.length;
  const response = await fetch(`${proxyOrigin}/api/v1/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer synthetic-access',
      cookie: 'mec_admin_csrf=synthetic',
      origin: browserOrigin,
      'x-csrf-token': 'synthetic-csrf',
      'idempotency-key': 'synthetic-key',
      'x-forwarded-host': 'attacker.example',
    },
    body: JSON.stringify({
      email: 'demo@example.test',
      password: 'synthetic-password',
    }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(response.headers.getSetCookie().length, 2);
  assert.equal(upstreamRequests.length, beforeCount + 1);
  const forwarded = upstreamRequests.at(-1);
  assert.equal(forwarded.headers.authorization, 'Bearer synthetic-access');
  assert.equal(forwarded.headers.cookie, 'mec_admin_csrf=synthetic');
  assert.equal(forwarded.headers.origin, browserOrigin);
  assert.equal(forwarded.headers['x-csrf-token'], 'synthetic-csrf');
  assert.equal(forwarded.headers['idempotency-key'], 'synthetic-key');
  assert.equal(forwarded.headers['x-forwarded-host'], undefined);
});

test('forwards only valid W3C trace correlation without baggage', async () => {
  const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
  for (const value of [
    traceparent,
    traceparent + ', ' + traceparent,
    traceparent.replace('0123456789abcdef0123456789abcdef', '0'.repeat(32)),
  ]) {
    const response = await fetch(`${proxyOrigin}/api/v1/me`, {
      headers: {
        traceparent: value,
        baggage: 'synthetic=fixture',
        tracestate: 'sample=fixture',
      },
    });
    assert.equal(response.status, 401);
    await response.arrayBuffer();
    const headers = upstreamRequests.at(-1).headers;
    assert.equal(
      headers.traceparent,
      value === traceparent ? traceparent : undefined,
    );
    assert.equal(headers.baggage, undefined);
    assert.equal(headers.tracestate, undefined);
  }
});

test('preserves upstream authentication status and denies when the API URL is unset', async () => {
  const response = await fetch(`${proxyOrigin}/api/v1/me`);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { code: 'UNAUTHENTICATED' });

  const beforeCount = upstreamRequests.length;
  const denied = await proxyBrowserRequest(
    new Request('http://127.0.0.1/api/v1/me'),
    {},
  );
  assert.equal(denied.status, 503);
  assert.equal(upstreamRequests.length, beforeCount);
});

test('cart and order allowlists preserve guest scope, version and operation lookup', async () => {
  const id = randomUUID();
  const cookie = 'guestCart=synthetic-guest';
  const base = '/api/v1';
  const routes = [
    ['GET', `${base}/cart`],
    ['DELETE', `${base}/cart/lines/${id}?expectedVersion=3`],
    ['GET', `${base}/orders/operations/${id}`],
    ['POST', `${base}/admin/orders/${id}/actions/cancel`],
  ];
  for (const [method, path] of routes) {
    const response = await fetch(proxyOrigin + path, {
      method,
      headers: { cookie, origin: browserOrigin },
    });
    assert.equal(response.status, 200, path);
    assert.equal(upstreamRequests.at(-1).url, path);
    assert.equal(upstreamRequests.at(-1).headers.cookie, cookie);
  }
  const beforeCount = upstreamRequests.length;
  for (const [method, path] of [
    ['PATCH', `${base}/cart/lines/${id}`],
    ['GET', `${base}/orders/operations/unknown-key`],
    ['POST', `${base}/admin/orders/${id}/actions/mark-paid`],
  ]) {
    const response = await fetch(proxyOrigin + path, { method });
    assert.equal(response.status, 404, path);
  }
  assert.equal(upstreamRequests.length, beforeCount);
});

test('upstream redirects are denied and not followed', async () => {
  const beforeCount = upstreamRequests.length;
  const response = await fetch(
    `${proxyOrigin}/api/v1/auth/password-reset/request`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: browserOrigin },
      body: '{}',
    },
  );
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('location'), null);
  assert.deepEqual(await response.json(), { code: 'UPSTREAM_REDIRECT_DENIED' });
  assert.equal(upstreamRequests.length, beforeCount + 1);
});

test('private routes, wrong methods and evasive paths are denied before upstream', async () => {
  const id = randomUUID();
  const privateCheckoutPath = '/internal/v1/mock-payment/checkout-sessions';
  const normalizedPrivatePaths = [
    '/api/v1/../../internal/v1/mock-payment/checkout-sessions',
    '/api/v1/%2e%2e/%2e%2e/internal/v1/mock-payment/checkout-sessions',
  ];
  for (const path of normalizedPrivatePaths) {
    assert.equal(new URL(path, proxyOrigin).pathname, privateCheckoutPath);
  }
  const paths = [
    '/api/v1/mock-payment/checkout-sessions',
    privateCheckoutPath,
    ...normalizedPrivatePaths,
    '/api/v1/mock-payment/transactions/synthetic',
    '/api/v1/mock-payment/refunds/synthetic',
    '/api/v1/mock-payment/test/scenarios/demo',
    '/api/v1/integrations/mock/webhooks',
    '/api/v1/health/ready',
    '/api/v1/internal/v1/mock-payment/checkout-sessions',
    '/api/v1/admin/private-diagnostics',
    '/api/v1/products%2f..%2finternal/v1/mock-payment/checkout-sessions',
    '/api/v1/products/../internal/v1/mock-payment/checkout-sessions',
    '/api/v1/products/%2e%2e/internal/v1/mock-payment/checkout-sessions',
  ];
  for (const [method, path] of [
    ...paths.flatMap((path) => [
      ['GET', path],
      ['POST', path],
    ]),
    ['POST', '/api/v1/products'],
    ['GET', '/api/v1/auth/login'],
    ['POST', `/api/v1/products/${id}`],
    ['GET', `/api/v1/admin/orders/${id}/actions/cancel`],
  ]) {
    const beforeCount = upstreamRequests.length;
    const response = await new Promise((resolve, reject) => {
      const request = httpRequest(
        proxyOrigin + '/',
        { method, path, headers: { origin: browserOrigin } },
        resolve,
      );
      request.on('error', reject);
      request.end();
    });
    assert.equal(response.statusCode, 404, `${method} ${path}`);
    response.resume();
    assert.equal(upstreamRequests.length, beforeCount, `${method} ${path}`);
  }
});

test('allowlisted routes forward their method and query to upstream', async () => {
  const id = randomUUID();
  for (const [method, path] of [
    ['GET', '/api/v1/products?search=synthetic%20item&limit=2'],
    ['GET', `/api/v1/products/${id}?view=full`],
    ['POST', '/api/v1/auth/login?source=fixture'],
  ]) {
    const beforeCount = upstreamRequests.length;
    const response = await fetch(proxyOrigin + path, {
      method,
      headers: { origin: browserOrigin },
    });
    assert.equal(response.status, 200, `${method} ${path}`);
    assert.equal(upstreamRequests.length, beforeCount + 1);
    assert.equal(upstreamRequests.at(-1).method, method);
    assert.equal(upstreamRequests.at(-1).url, path);
    await response.arrayBuffer();
  }
});

test('mutation origin must match configured browser origin and trusted origin reaches upstream unchanged', async () => {
  const beforeCount = upstreamRequests.length;
  for (const origin of ['http://attacker.example', undefined, 'null']) {
    const headers = { 'content-type': 'application/json' };
    if (origin !== undefined) headers.origin = origin;
    const response = await fetch(`${proxyOrigin}/api/v1/auth/logout`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(response.status, 403);
    assert.equal(upstreamRequests.length, beforeCount);
  }

  const response = await fetch(`${proxyOrigin}/api/v1/auth/logout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: browserOrigin },
    body: '{}',
  });
  assert.equal(response.status, 200);
  assert.equal(upstreamRequests.at(-1).headers.origin, browserOrigin);
});

test('oversized and non-JSON bodies are denied without contacting upstream', async () => {
  for (const [contentType, body, status] of [
    ['application/json', ' '.repeat(1024 * 1024 + 1), 413],
    ['text/plain', 'not json', 415],
  ]) {
    const beforeCount = upstreamRequests.length;
    const response = await fetch(`${proxyOrigin}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': contentType, origin: browserOrigin },
      body,
    });
    assert.equal(response.status, status);
    assert.equal(upstreamRequests.length, beforeCount);
  }
});
