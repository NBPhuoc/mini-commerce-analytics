import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import {
  admin,
  shop,
  call,
  credentials,
  customer,
  staff,
  placed,
  sku,
  stockRoute,
} from '../m3-live/cart-quote.mjs';

const api = new URL(process.env.MERCHANT_API_BASE_URL);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(api.hostname));
const token = process.env.MEC_TEST_PROVIDER_SECRET;
assert.match(token ?? '', /^[0-9a-f]{64}$/u);

const order = '/orders/' + placed.id;
const owner = { token: customer.accessToken };
const operator = { token: staff.accessToken };
async function read(base, path, auth) {
  const result = await call(base, 'GET', path, auth);
  assert.equal(result.status, 200, result.data.code ?? path);
  return result.data;
}
async function balance(physical, reserved) {
  const result = await read(admin, '/admin/inventory?pageSize=100', operator);
  const item = result.items.find((row) => row.skuId === sku.id);
  assert.deepEqual(
    [item.physical, item.reserved, item.available],
    [physical, reserved, physical - reserved],
  );
}
await balance(10, 1);
const opened = await call(shop, 'POST', order + '/payment-attempts', {
  ...owner,
  body: { expectedVersion: placed.version },
});
assert.equal(opened.status, 201);
const discovery = await fetch(
  new URL(
    '/internal/v1/mock-payment/tester/orders/' + placed.id + '/transactions',
    api,
  ),
  {
    headers: { authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(8000),
  },
);
assert.equal(discovery.status, 200);
const { items } = await discovery.json();
assert.equal(items.length, 1);
const transactionId = items[0].id;
const deadline = Date.parse(placed.paymentDeadline);
assert.equal(deadline - Date.parse(placed.createdAt), 15 * 60_000);
console.log(
  'Waiting for the actual 15-minute order deadline and worker expiry',
);

let expired;
let renewAt = Date.now() + 4 * 60_000;
while (Date.now() < deadline + 45_000) {
  if (Date.now() >= renewAt) {
    const session = await call(shop, 'POST', '/auth/login', {
      body: credentials,
    });
    assert.equal(session.status, 200);
    owner.token = session.data.accessToken;
    renewAt = Date.now() + 4 * 60_000;
  }
  expired = await read(shop, order, owner);
  if (expired.status === 'EXPIRED') break;
  assert.equal(expired.status, 'AWAITING_PAYMENT');
  await wait(Math.min(5000, Math.max(250, deadline - Date.now())));
}
assert.equal(expired?.status, 'EXPIRED');
assert.equal(expired.paymentStatus, 'UNPAID');
assert(Date.now() >= deadline);
const renewedStaff = await call(admin, 'POST', '/auth/login', {
  body: {
    email: 'admin@example.test',
    password: process.env.MEC_DEMO_ADMIN_PASSWORD,
  },
});
assert.equal(renewedStaff.status, 200);
operator.token = renewedStaff.data.accessToken;
await balance(10, 0);
const inject = async () => {
  const response = await fetch(
    new URL('/internal/v1/mock-payment/tester/scenarios', api),
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ scenario: 'LATE_CAPTURE', transactionId }),
      signal: AbortSignal.timeout(8000),
    },
  );
  assert.equal(response.status, 200);
  return response.json();
};
const capture = await inject();
assert.equal(capture.amount, placed.total);
assert.deepEqual(await inject(), capture);

let obligations;
for (let count = 0; count < 80; count++) {
  obligations = (await read(admin, '/admin/refunds', operator)).items.filter(
    (item) => item.orderId === placed.id,
  );
  if (obligations.length) break;
  await wait(250);
}
assert.equal(obligations?.length, 1);
assert.deepEqual(
  [obligations[0].amount, obligations[0].reasonCode, obligations[0].status],
  [placed.total, 'LATE', 'REQUIRED'],
);
const afterCapture = await read(shop, order, owner);
assert.equal(afterCapture.status, 'EXPIRED');
assert.equal(afterCapture.paymentStatus, 'UNPAID');
assert.equal(
  afterCapture.timeline.filter((entry) => entry.type === 'OrderExpired').length,
  1,
);
for (const action of ['confirm', 'handover']) {
  assert.equal(
    (
      await call(admin, 'POST', '/admin' + order + '/actions/' + action, {
        ...operator,
        body: { expectedVersion: afterCapture.version },
      })
    ).status,
    409,
    action,
  );
}
const movement = await read(admin, stockRoute + '/movements', operator);
const releases = movement.items.filter(
  (entry) => entry.effectType === 'RELEASE',
);
assert.deepEqual(
  releases.map((entry) => [entry.deltaPhysical, entry.deltaReserved]),
  [[0, -1]],
);
assert.equal(
  movement.items.filter((entry) => entry.effectType === 'CONSUME').length,
  0,
);
assert.equal((await read(shop, order, owner)).version, afterCapture.version);
await balance(10, 0);
console.log(
  'PASS E04 scheduled expiry, one stock release, real replayed late receipt, full refund obligation and fulfillment denial',
);
