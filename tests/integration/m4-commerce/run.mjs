import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import {
  admin,
  shop,
  call,
  customer,
  staff,
  placed,
  sku,
  stockRoute,
} from '../m3-live/cart-quote.mjs';

const order = '/orders/' + placed.id;
const ops = '/admin' + order;
const api = new URL(process.env.MERCHANT_API_BASE_URL);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(api.hostname));
const auth = { token: customer.accessToken };
const staffAuth = { token: staff.accessToken };
const requestOrder = (path = '') => call(shop, 'GET', order + path, auth);
function checked(result, status) {
  assert.equal(result.status, status, result.data.code ?? 'Unexpected status');
  return result.data;
}

for (const command of ['confirm', 'prepare', 'handover', 'deliver']) {
  const denied = await call(admin, 'POST', `${ops}/actions/${command}`, {
    ...staffAuth,
    body: { expectedVersion: placed.version },
  });
  assert.equal(denied.status, 409, command);
}

const spoofed = await fetch(
  new URL('/api/v1/integrations/mock/webhooks', api),
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'TRANSACTION_SUCCEEDED' }),
  },
);
assert.equal(spoofed.status, 403);
assert.equal(
  checked(await requestOrder('/payment-status'), 200).paymentStatus,
  'UNPAID',
);
assert.equal((await call(shop, 'GET', order + '/payment-status')).status, 401);
assert.equal(
  (await call(shop, 'GET', order + '/payment-status', staffAuth)).status,
  403,
);

const key = randomUUID();
const attempt = checked(
  await call(shop, 'POST', order + '/payment-attempts', {
    ...auth,
    key,
    body: { expectedVersion: placed.version },
  }),
  201,
);
assert.equal(attempt.paymentStatus, 'UNPAID');
assert.equal(
  Date.parse(attempt.paymentDeadline),
  Date.parse(placed.paymentDeadline),
);
const hosted = new URL(attempt.attempt.checkoutUrl);
assert.equal(hosted.origin, api.origin);
const resumed = checked(
  await call(shop, 'POST', order + '/payment-attempts', {
    ...auth,
    key,
    body: { expectedVersion: placed.version },
  }),
  201,
);
assert.equal(resumed.attempt.id, attempt.attempt.id);
assert.equal(resumed.attempt.checkoutUrl, hosted.href);
assert.equal(
  checked(await requestOrder('/payment-status'), 200).attempt.checkoutUrl,
  undefined,
);

const outcome = await fetch(hosted, {
  method: 'POST',
  body: new URLSearchParams({ action: 'PAY' }),
  redirect: 'manual',
});
assert.equal(outcome.status, 303);
assert.equal(outcome.headers.get('location'), new URL(order, shop).href);
const end = Date.now() + 20_000;
let settled;
do {
  settled = checked(await requestOrder('/payment-status'), 200);
  if (settled.paymentStatus === 'SETTLED') break;
  await wait(250);
} while (Date.now() < end);
assert.equal(
  settled.paymentStatus,
  'SETTLED',
  `Attempt after callback: ${settled.attempt?.status}`,
);
assert.equal(settled.orderStatus, 'AWAITING_CONFIRMATION');
assert.equal(settled.attempt.status, 'SUCCEEDED');
console.log(
  'PASS M4 merchant accepted and classified the signed durable provider callback',
);

let latest = checked(await call(admin, 'GET', ops, staffAuth), 200);
for (const [command, state] of [
  ['confirm', 'CONFIRMED'],
  ['prepare', 'PROCESSING'],
  ['pack', 'PROCESSING'],
  ['handover', 'IN_FULFILLMENT'],
  ['deliver', 'COMPLETED'],
]) {
  const action = {
    ...staffAuth,
    key: randomUUID(),
    body: { expectedVersion: latest.version },
  };
  const updated = checked(
    await call(admin, 'POST', `${ops}/actions/${command}`, action),
    200,
  );
  assert.equal(updated.status, state, command);
  assert.deepEqual(
    checked(
      await call(admin, 'POST', `${ops}/actions/${command}`, action),
      200,
    ),
    updated,
  );
  latest = updated;
}
const history = checked(
  await call(admin, 'GET', stockRoute + '/movements', staffAuth),
  200,
);
assert.equal(
  history.items.filter((movement) => movement.effectType === 'CONSUME').length,
  1,
);
const { items } = checked(
  await call(admin, 'GET', '/admin/inventory?pageSize=100', staffAuth),
  200,
);
const final = items.find((item) => item.skuId === sku.id);
assert.equal(final.physical, 10 - placed.lines[0].quantity);
assert.equal(final.reserved, 0);
assert.equal(final.available, final.physical);
const observed = checked(await requestOrder(), 200);
assert.equal(observed.status, 'COMPLETED');
assert.equal(
  observed.timeline.filter((event) => event.type === 'PaymentSettled').length,
  1,
);
assert.equal(
  observed.timeline.filter((event) => event.type === 'OrderCompleted').length,
  1,
);
console.log(
  'PASS M4 paid-only confirmation, preparation, packing, handover, delivery and one stock consumption',
);

export { observed };
