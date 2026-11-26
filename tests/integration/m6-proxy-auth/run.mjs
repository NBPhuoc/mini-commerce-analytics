import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';

const required = [
  'MEC_PROXY_API_URL',
  'MEC_PROXY_CUSTOMER_TOKEN',
  'MEC_PROXY_ADMIN_TOKEN',
  'MEC_PROXY_REVOKE_TOKEN',
  'MEC_PROXY_JWT_SECRET',
  'MEC_PROXY_JWT_ISSUER',
  'MEC_PROXY_JWT_AUDIENCE',
];
for (const name of required) {
  if (!process.env[name]) throw new Error(`Missing required variable ${name}`);
}

const apiBase = new URL(process.env.MEC_PROXY_API_URL);
assert.equal(apiBase.protocol, 'http:', 'API fixture must be loopback HTTP');
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(apiBase.hostname));
const secretHex = process.env.MEC_PROXY_JWT_SECRET;
assert.match(secretHex, /^(?:[a-f0-9]{2}){32,64}$/iu);
const secret = Buffer.from(secretHex, 'hex');
const storefrontPort = 3100;
const adminPort = 3101;
const storefrontOrigin = `http://127.0.0.1:${storefrontPort}`;
const adminOrigin = `http://127.0.0.1:${adminPort}`;
const forwarded = [];
const childProcesses = [];
let storefront;
let admin;
let tap;
let tapOrigin;

function launch(args, env) {
  const childEnv = { ...process.env, ...env };
  for (const name of required) delete childEnv[name];
  const child = spawn('pnpm', args, {
    cwd: process.cwd(),
    env: childEnv,
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      output += chunk;
    });
  }
  childProcesses.push({
    child,
    get output() {
      return output;
    },
  });
  return child;
}

async function waitFor(url, child) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null)
      throw new Error(`Local server exited before ready (${child.exitCode})`);
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch {
      // Startup can take several seconds for the production Next server.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${new URL(url).origin}`);
}

function claims(token) {
  const parts = token.split('.');
  assert.equal(parts.length, 3, 'fixture token must be a JWT');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

function csrfFor(sessionId) {
  return createHmac('sha256', secret)
    .update(`csrf:${sessionId}`)
    .digest('base64url');
}

function expiredToken(sourceToken) {
  const source = claims(sourceToken);
  const iat = Math.floor(Date.now() / 1000) - 1800;
  const payload = Buffer.from(
    JSON.stringify({
      iss: process.env.MEC_PROXY_JWT_ISSUER,
      aud: process.env.MEC_PROXY_JWT_AUDIENCE,
      sub: source.sub,
      sid: source.sid,
      jti: randomUUID(),
      iat,
      exp: iat + 900,
    }),
  ).toString('base64url');
  const header = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString(
    'base64url',
  );
  const message = `${header}.${payload}`;
  return `${message}.${createHmac('sha256', secret).update(message).digest('base64url')}`;
}

async function throughStorefront(path, { token, method = 'GET', headers = {} } = {}) {
  return fetch(`${storefrontOrigin}/api/v1${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  });
}

function assertForwarded(path, expectedDelta = 1) {
  assert.equal(
    forwarded.filter((entry) => entry.path === path).length,
    expectedDelta,
    `upstream should see ${path} ${expectedDelta} time(s)`,
  );
}
async function assertNoCredentials(response) {
  const body = await response.clone().text();
  for (const sensitive of [
    secretHex,
    process.env.MEC_PROXY_ADMIN_TOKEN,
    process.env.MEC_PROXY_CUSTOMER_TOKEN,
    process.env.MEC_PROXY_REVOKE_TOKEN,
  ])
    assert.ok(!body.includes(sensitive), 'browser error must not disclose credentials');
}


try {
  tap = createServer(async (request, response) => {
    const target = request.url ?? '/';
    const path = new URL(target, 'http://127.0.0.1').pathname;
    forwarded.push({ method: request.method, path });
    const headers = new Headers();
    for (const name of [
      'accept',
      'authorization',
      'cookie',
      'content-type',
      'origin',
      'x-csrf-token',
      'idempotency-key',
      'traceparent',
    ]) {
      const value = request.headers[name];
      if (value) headers.set(name, value);
    }
    try {
      const upstream = await fetch(new URL(target, apiBase), {
        method: request.method,
        headers,
        body: ['GET', 'HEAD'].includes(request.method ?? '')
          ? undefined
          : request,
        // The fixture records route metadata only; never log headers or bodies.
        duplex: 'half',
        redirect: 'manual',
      });
      response.statusCode = upstream.status;
      for (const [name, value] of upstream.headers) {
        if (name === 'set-cookie') continue;
        response.setHeader(name, value);
      }
      const cookies = upstream.headers.getSetCookie();
      if (cookies.length) response.setHeader('set-cookie', cookies);
      response.end(Buffer.from(await upstream.arrayBuffer()));
    } catch {
      response.writeHead(502, { 'content-type': 'application/json' });
      response.end('{"code":"UPSTREAM_UNAVAILABLE"}');
    }
  });
  tap.listen(0, '127.0.0.1');
  await once(tap, 'listening');
  tapOrigin = `http://127.0.0.1:${tap.address().port}`;

  storefront = launch(
    [
      '--filter',
      '@mec/storefront',
      'exec',
      'next',
      'start',
      '--hostname',
      '127.0.0.1',
      '--port',
      String(storefrontPort),
    ],
    { API_INTERNAL_BASE_URL: tapOrigin, BROWSER_ORIGIN: storefrontOrigin },
  );
  admin = launch(
    [
      '--filter',
      '@mec/admin',
      'exec',
      'vite',
      'preview',
      '--host',
      '127.0.0.1',
      '--port',
      String(adminPort),
      '--strictPort',
    ],
    {},
  );

  const storefrontResponse = await waitFor(storefrontOrigin, storefront);
  assert.equal(storefrontResponse.status, 200);
  const adminResponse = await waitFor(adminOrigin, admin);
  assert.equal(adminResponse.status, 200);
  assert.match(await adminResponse.text(), /<div id="root"><\/div>/u);
  console.log('PASS production Storefront and Vite preview-admin shells start');

  const publicCatalog = await throughStorefront('/categories');
  assert.ok(publicCatalog.ok, `public catalog returned ${publicCatalog.status}`);
  assertForwarded('/api/v1/categories');

  const absent = await throughStorefront('/me');
  assert.equal(absent.status, 401);
  await assertNoCredentials(absent);
  assertForwarded('/api/v1/me');
  const customer = await throughStorefront('/me', {
    token: process.env.MEC_PROXY_CUSTOMER_TOKEN,
  });
  assert.equal(customer.status, 200);
  assertForwarded('/api/v1/me', 2);

  const adminAllowed = await throughStorefront(
    '/admin/accounts?page=1&pageSize=1',
    {
      token: process.env.MEC_PROXY_ADMIN_TOKEN,
    },
  );
  assert.equal(adminAllowed.status, 200);
  assertForwarded('/api/v1/admin/accounts');
  const wrongRole = await throughStorefront('/admin/accounts?page=1&pageSize=1', {
    token: process.env.MEC_PROXY_CUSTOMER_TOKEN,
  });
  assert.equal(wrongRole.status, 403);
  await assertNoCredentials(wrongRole);
  assertForwarded('/api/v1/admin/accounts', 2);

  const expired = await throughStorefront('/me', {
    token: expiredToken(process.env.MEC_PROXY_CUSTOMER_TOKEN),
  });
  assert.equal(expired.status, 401);
  await assertNoCredentials(expired);
  assertForwarded('/api/v1/me', 3);

  const revokeToken = process.env.MEC_PROXY_REVOKE_TOKEN;
  const revokeClaims = claims(revokeToken);
  const csrf = csrfFor(revokeClaims.sid);
  const logout = await throughStorefront('/auth/logout', {
    token: revokeToken,
    method: 'POST',
    headers: {
      origin: storefrontOrigin,
      cookie: `mec_shop_csrf=${csrf}`,
      'x-csrf-token': csrf,
    },
  });
  assert.equal(logout.status, 204);
  assertForwarded('/api/v1/auth/logout');
  const afterRevoke = await throughStorefront('/me', { token: revokeToken });
  assert.equal(afterRevoke.status, 401);
  await assertNoCredentials(afterRevoke);
  assertForwarded('/api/v1/me', 4);

  for (const path of [
    '/mock-payment/transactions/synthetic',
    '/mock-payment/test/scenarios/synthetic',
    '/integrations/mock/webhooks',
    '/health/ready',
    '/internal/v1/mock-payment/checkout-sessions',
    '/admin/private-diagnostics',
  ]) {
    const before = forwarded.length;
    const response = await throughStorefront(path, {
      method: 'POST',
      token: process.env.MEC_PROXY_ADMIN_TOKEN,
    });
    assert.equal(response.status, 404, path);
    await assertNoCredentials(response);
    assert.equal(
      await response.text(),
      '{"code":"NOT_FOUND"}',
      path,
    );
    assert.equal(forwarded.length, before, `${path} must not reach upstream`);
  }

  for (const { output } of childProcesses) {
    for (const sensitive of [
      secretHex,
      process.env.MEC_PROXY_ADMIN_TOKEN,
      process.env.MEC_PROXY_CUSTOMER_TOKEN,
      process.env.MEC_PROXY_REVOKE_TOKEN,
    ])
      assert.ok(!output.includes(sensitive), 'local server logs must not disclose credentials');
  }
  console.log(
    'PASS public exception, live session/revocation, expiry, role authorization, proxy denials, upstream non-arrival and local log/error redaction',
  );
} finally {
  for (const { child } of childProcesses) {
    if (child.exitCode === null) child.kill('SIGTERM');
  }
  await Promise.all(
    childProcesses.map(({ child }) =>
      child.exitCode === null ? once(child, 'exit').catch(() => {}) : Promise.resolve(),
    ),
  );
  if (tap?.listening) {
    tap.close();
    await once(tap, 'close');
  }
}
