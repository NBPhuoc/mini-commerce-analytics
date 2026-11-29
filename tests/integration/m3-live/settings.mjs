import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';

const admin = new URL(process.env.ADMIN_BASE_URL);
const storefront = new URL(process.env.STOREFRONT_BASE_URL);
for (const address of [admin, storefront])
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname));
assert(/^[0-9a-f]{64}$/u.test(process.env.MEC_DEMO_ADMIN_PASSWORD ?? ''));

async function request(
  origin,
  method,
  path,
  status,
  { token, body, key } = {},
) {
  const response = await fetch(new URL('/api/v1' + path, origin), {
    method,
    headers: {
      Origin: origin.origin,
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json();
  assert.equal(
    response.status,
    status,
    `${method} ${path} ${result.code ?? ''}`,
  );
  return result;
}

const staff = await request(admin, 'POST', '/auth/login', 200, {
  body: {
    email: 'admin@example.test',
    password: process.env.MEC_DEMO_ADMIN_PASSWORD,
  },
});
const customer = await request(storefront, 'POST', '/auth/register', 201, {
  body: {
    email: `m3-settings-${randomUUID()}@example.test`,
    password: randomBytes(20).toString('hex'),
    displayName: 'Khách thử nghiệm',
  },
});
const staffOptions = { token: staff.accessToken };
const customerOptions = { token: customer.accessToken };
const route = '/admin/settings';
const original = await request(admin, 'GET', route, 200, staffOptions);
assert.equal(original.locality, 'TP.HCM');
assert.equal(original.shippingFee, '20000');
await request(admin, 'GET', route, 403, customerOptions);

const body = {
  locality: 'Đà Nẵng',
  shippingFee: '30000',
  freeShippingThreshold: '1000000000000',
  expectedVersion: original.version,
  reason: 'Kiểm tra điều kiện giao hàng M3',
};
await request(admin, 'PATCH', route, 403, {
  ...customerOptions,
  key: randomUUID(),
  body,
});
await request(
  admin,
  'POST',
  `/admin/accounts/${customer.profile.id}/roles`,
  200,
  {
    ...staffOptions,
    key: randomUUID(),
    body: {
      roles: ['Customer', 'Operator'],
      reason: 'Kiểm tra quyền cấu hình M3',
    },
  },
);
await request(admin, 'PATCH', route, 403, {
  ...customerOptions,
  key: randomUUID(),
  body,
});

const key = randomUUID();
const updated = await request(admin, 'PATCH', route, 200, {
  ...staffOptions,
  key,
  body,
});
assert.equal(updated.locality, body.locality);
assert.equal(updated.shippingFee, body.shippingFee);
assert.equal(updated.freeShippingThreshold, body.freeShippingThreshold);
assert.equal(BigInt(updated.version), BigInt(original.version) + 1n);
assert.deepEqual(
  await request(admin, 'PATCH', route, 200, { ...staffOptions, key, body }),
  updated,
);
const different = await request(admin, 'PATCH', route, 409, {
  ...staffOptions,
  key,
  body: { ...body, shippingFee: '10' },
});
assert.equal(different.code, 'IDEMPOTENCY_CONFLICT');
const stale = await request(admin, 'PATCH', route, 409, {
  ...staffOptions,
  key: randomUUID(),
  body,
});
assert.equal(stale.code, 'CONFLICT');
assert.deepEqual(
  await request(admin, 'GET', route, 200, staffOptions),
  updated,
);

const address = {
  recipientName: 'Khách thử',
  phone: '0900000000',
  detail: 'Địa chỉ tổng hợp',
};
await request(storefront, 'POST', '/me/addresses', 400, {
  ...customerOptions,
  body: { ...address, locality: original.locality },
});
const created = await request(storefront, 'POST', '/me/addresses', 201, {
  ...customerOptions,
  body: { ...address, locality: updated.locality },
});
assert.equal(created.locality, updated.locality);
assert.equal(created.version, '1');

const { items: audit } = await request(
  admin,
  'GET',
  '/admin/audit',
  200,
  staffOptions,
);
assert.equal(
  audit.filter(
    (event) =>
      event.action === 'store.settings.update' && event.outcome === 'SUCCEEDED',
  ).length,
  1,
);
await request(admin, 'PATCH', route, 200, {
  ...staffOptions,
  key: randomUUID(),
  body: {
    locality: original.locality,
    shippingFee: original.shippingFee,
    freeShippingThreshold: original.freeShippingThreshold,
    expectedVersion: updated.version,
    reason: 'Khôi phục cấu hình fixture',
  },
});
console.log(
  'PASS M3 Admin settings, versioned replay, atomic audit, role and address checks',
);
