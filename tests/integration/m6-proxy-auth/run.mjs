import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';

const required = [
  'STOREFRONT_BASE_URL',
  'ADMIN_BASE_URL',
  'MEC_DEMO_ADMIN_PASSWORD',
  'MEC_PROXY_TEST_JWT_KEY',
];
for (const name of required)
  if (!process.env[name]) throw new Error(`Missing required variable ${name}`);

function originFrom(name) {
  const value = process.env[name];
  const url = new URL(value);
  assert(
    url.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname),
    `${name} must use loopback HTTP`,
  );
  assert.equal(
    url.username + url.password,
    '',
    `${name} must not contain credentials`,
  );
  assert.equal(url.pathname, '/', `${name} must be an origin`);
  assert.equal(url.search + url.hash, '', `${name} must be an origin`);
  return url.origin;
}

const origins = [
  ['Storefront', originFrom('STOREFRONT_BASE_URL')],
  ['Admin', originFrom('ADMIN_BASE_URL')],
];
assert.notEqual(
  origins[0][1],
  origins[1][1],
  'Storefront and Admin must be distinct origins',
);

const keyHex = process.env.MEC_PROXY_TEST_JWT_KEY;
assert.match(
  keyHex,
  /^(?:[a-f0-9]{2}){32,64}$/iu,
  'JWT key must be 32–64 bytes encoded as hex',
);
const key = Buffer.from(keyHex, 'hex');
const adminPassword = process.env.MEC_DEMO_ADMIN_PASSWORD;
const customerPassword = randomBytes(24).toString('hex');
const customerEmail = `m6-proxy-${randomUUID()}@example.test`;
const privateRoutes = [
  ['GET', '/mock-payment/checkout/synthetic'],
  ['POST', '/mock-payment/checkout/synthetic'],
  ['POST', '/integrations/mock/webhooks'],
  ['GET', '/health/ready'],
  ['POST', '/internal/v1/mock-payment/checkout-sessions'],
  ['POST', '/internal/v1/mock-payment/tester/scenarios'],
  ['GET', '/admin/private-diagnostics'],
];

async function request(
  origin,
  path,
  { token, method = 'GET', body, headers = {} } = {},
) {
  return fetch(`${origin}/api/v1${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(method !== 'GET' ? { origin } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
}

async function session(origin, path, body) {
  const response = await request(origin, path, { method: 'POST', body });
  assert.ok(response.ok, `${path} returned ${response.status}`);
  const result = await response.json();
  assert.equal(result.tokenType, 'Bearer');
  assert.equal(typeof result.accessToken, 'string');
  return { response, result };
}

function csrfCookie(response, name) {
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${name}=`));
  assert.ok(cookie, `session response must issue ${name}`);
  const value = cookie.slice(name.length + 1).split(';', 1)[0];
  assert.ok(value);
  return `${name}=${value}`;
}

function expiredToken(sourceToken) {
  const [header, encodedClaims, signature, ...extra] = sourceToken.split('.');
  assert.equal(extra.length, 0);
  assert.equal(
    header,
    Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url'),
  );
  const signedMessage = `${header}.${encodedClaims}`;
  assert(
    createHmac('sha256', key).update(signedMessage).digest('base64url') ===
      signature,
    'issued session must use MEC_PROXY_TEST_JWT_KEY',
  );
  const source = JSON.parse(
    Buffer.from(encodedClaims, 'base64url').toString('utf8'),
  );
  const issuedAt = Math.floor(Date.now() / 1000) - 1800;
  const claims = Buffer.from(
    JSON.stringify({
      iss: source.iss,
      aud: source.aud,
      sub: source.sub,
      sid: source.sid,
      jti: randomUUID(),
      iat: issuedAt,
      exp: issuedAt + 900,
    }),
  ).toString('base64url');
  const message = `${header}.${claims}`;
  return `${message}.${createHmac('sha256', key).update(message).digest('base64url')}`;
}

async function assertNoSecrets(response, secrets) {
  const body = await response.clone().text();
  for (const secret of secrets)
    assert.ok(
      !body.includes(secret),
      'browser response must not disclose credentials',
    );
}

try {
  const storefrontOrigin = origins[0][1];
  const { response: registrationResponse, result: registered } = await session(
    storefrontOrigin,
    '/auth/register',
    {
      email: customerEmail,
      password: customerPassword,
      displayName: 'Synthetic proxy customer',
    },
  );
  const { result: customerLogin } = await session(
    storefrontOrigin,
    '/auth/login',
    { email: customerEmail, password: customerPassword },
  );
  const { result: adminLogin } = await session(
    storefrontOrigin,
    '/auth/login',
    {
      email: 'admin@example.test',
      password: adminPassword,
    },
  );
  const customerToken = customerLogin.accessToken;
  const adminToken = adminLogin.accessToken;
  const revokedToken = registered.accessToken;
  const secrets = [
    keyHex,
    adminPassword,
    customerPassword,
    customerToken,
    adminToken,
    revokedToken,
    ...registrationResponse.headers
      .getSetCookie()
      .map((cookie) => cookie.split(';', 1)[0].split('=', 2)[1]),
  ];

  const logoutCookie = csrfCookie(registrationResponse, 'mec_shop_csrf');
  const csrf = logoutCookie.slice('mec_shop_csrf='.length);
  const logout = await request(storefrontOrigin, '/auth/logout', {
    method: 'POST',
    token: revokedToken,
    headers: { cookie: logoutCookie, 'x-csrf-token': csrf },
  });
  assert.equal(logout.status, 204, 'issued session cookie must permit logout');

  const expired = expiredToken(customerToken);
  secrets.push(expired);

  for (const [label, origin] of origins) {
    const catalog = await request(origin, '/categories');
    assert.ok(catalog.ok, `${label} public catalog returned ${catalog.status}`);

    const absent = await request(origin, '/me');
    assert.equal(absent.status, 401, `${label} absent session`);
    await assertNoSecrets(absent, secrets);

    const customer = await request(origin, '/me', { token: customerToken });
    assert.equal(customer.status, 200, `${label} valid Customer session`);
    const admin = await request(origin, '/admin/accounts?page=1&pageSize=1', {
      token: adminToken,
    });
    assert.equal(admin.status, 200, `${label} valid Admin session`);

    const wrongRole = await request(
      origin,
      '/admin/accounts?page=1&pageSize=1',
      {
        token: customerToken,
      },
    );
    assert.equal(wrongRole.status, 403, `${label} Customer denied Admin route`);
    await assertNoSecrets(wrongRole, secrets);

    const expiredResponse = await request(origin, '/me', { token: expired });
    assert.equal(expiredResponse.status, 401, `${label} expired session`);
    await assertNoSecrets(expiredResponse, secrets);

    const revoked = await request(origin, '/me', { token: revokedToken });
    assert.equal(revoked.status, 401, `${label} logged-out session`);
    await assertNoSecrets(revoked, secrets);

    for (const [method, path] of privateRoutes) {
      const denied = await request(origin, path, {
        method,
        token: adminToken,
      });
      assert.equal(denied.status, 404, `${label} ${path}`);
      await assertNoSecrets(denied, secrets);
      assert.equal(
        await denied.text(),
        '{"code":"NOT_FOUND"}',
        `${label} ${path} response`,
      );
    }
    console.log(
      `PASS ${label} origin: public catalog, session states, role enforcement, private 404s`,
    );
  }
} catch (error) {
  if (error instanceof Error) {
    error.message = error.message.replace(
      new RegExp(
        [
          process.env.MEC_DEMO_ADMIN_PASSWORD,
          process.env.MEC_PROXY_TEST_JWT_KEY,
        ]
          .filter(Boolean)
          .join('|'),
        'gu',
      ),
      '[redacted]',
    );
  }
  throw error;
}
