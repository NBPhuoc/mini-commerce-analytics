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
  credentials,
} from '../m3-live/cart-quote.mjs';
const api = new URL(process.env.MERCHANT_API_BASE_URL);
const mailpit = new URL(process.env.MAILPIT_BASE_URL);
for (const url of [api, mailpit])
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
const tester = process.env.MEC_TEST_PROVIDER_SECRET;
assert(
  tester && Buffer.byteLength(tester) >= 32,
  'MEC_TEST_PROVIDER_SECRET is required',
);
const customerAuth = { token: customer.accessToken };
const staffAuth = { token: staff.accessToken };
function checked(result, status) {
  assert.equal(result.status, status, result.data?.code ?? 'Unexpected status');
  return result.data;
}
async function eventually(label, read, accept, timeout = 30000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (accept(value)) return value;
    await wait(250);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}
const own = (method, path, body, key) =>
  call(shop, method, path, { ...customerAuth, body, key });
const ops = (method, path, body, key) =>
  call(admin, method, path, { ...staffAuth, body, key });
const orderPath = (order) => `/orders/${order.id}`;
const adminPath = (order) => `/admin/orders/${order.id}`;
async function stock(physical, reserved) {
  const rows = checked(
    await ops('GET', '/admin/inventory?pageSize=100'),
    200,
  ).items;
  const balance = rows.find((row) => row.skuId === sku.id);
  assert(balance);
  assert.deepEqual(
    [balance.physical, balance.reserved, balance.available],
    [physical, reserved, physical - reserved],
  );
}
async function movements(type, count) {
  const rows = checked(await ops('GET', stockRoute + '/movements'), 200).items;
  assert.equal(
    rows.filter((row) => row.effectType === type).length,
    count,
    type,
  );
}
async function createOrder(quantity) {
  const cart = checked(await own('GET', '/cart'), 200);
  const updated = checked(
    await own('PUT', '/cart/lines/' + sku.id, {
      quantity,
      expectedVersion: cart.version,
    }),
    200,
  );
  const address = checked(
    await own('POST', '/me/addresses', {
      recipientName: 'Synthetic customer',
      phone: '0900000000',
      locality: 'TP.HCM',
      detail: 'Synthetic address',
    }),
    201,
  );
  const quote = checked(
    await own('POST', '/checkout/quotes', {
      cartVersion: updated.version,
      addressId: address.id,
      addressVersion: address.version,
    }),
    201,
  );
  assert.equal(quote.total, '20000');
  return checked(
    await own('POST', '/orders', {
      quoteId: quote.id,
      quoteVersion: quote.version,
      confirmFingerprint: quote.fingerprint,
    }),
    201,
  );
}
async function start(order) {
  const current = checked(await own('GET', orderPath(order)), 200);
  const attempt = checked(
    await own('POST', orderPath(order) + '/payment-attempts', {
      expectedVersion: current.version,
    }),
    201,
  );
  const hosted = new URL(attempt.attempt.checkoutUrl);
  assert.equal(hosted.origin, api.origin);
  return hosted;
}
async function hostedAction(hosted, action) {
  const response = await fetch(hosted, {
    method: 'POST',
    body: new URLSearchParams({ action }),
    redirect: 'manual',
    signal: AbortSignal.timeout(12000),
  });
  assert.equal(response.status, 303);
}
async function paid(order) {
  await hostedAction(await start(order), 'PAY');
  const result = await eventually(
    'verified payment',
    async () =>
      checked(await own('GET', orderPath(order) + '/payment-status'), 200),
    (x) => x.paymentStatus === 'SETTLED',
  );
  assert.equal(result.orderStatus, 'AWAITING_CONFIRMATION');
  assert.equal(result.attempt.status, 'SUCCEEDED');
}
async function action(order, name, extra = {}) {
  const current = checked(await ops('GET', adminPath(order)), 200);
  const body = { expectedVersion: current.version, ...extra };
  const key = randomUUID();
  const result = checked(
    await ops('POST', `${adminPath(order)}/actions/${name}`, body, key),
    200,
  );
  assert.deepEqual(
    checked(
      await ops('POST', `${adminPath(order)}/actions/${name}`, body, key),
      200,
    ),
    result,
  );
  return result;
}
async function refunds(order) {
  return checked(await ops('GET', '/admin/refunds'), 200).items.filter(
    (row) => row.orderId === order.id,
  );
}
async function requiredRefund(order, amount, reason) {
  const rows = await eventually(
    'refund obligation',
    () => refunds(order),
    (r) => r.length === 1,
  );
  assert.deepEqual(
    [rows[0].amount, rows[0].currency, rows[0].reasonCode, rows[0].status],
    [amount, 'VND', reason, 'REQUIRED'],
  );
  return rows[0];
}
async function approve(order, refund) {
  const body = {
    expectedVersion: refund.version,
    reason: 'Synthetic full refund',
  };
  const path = `/admin/refunds/${refund.id}/actions/approve`;
  assert.equal(
    (await call(admin, 'POST', path, { ...customerAuth, body })).status,
    403,
  );
  const key = randomUUID();
  const result = checked(await ops('POST', path, body, key), 200);
  assert.deepEqual(checked(await ops('POST', path, body, key), 200), result);
  const rows = await eventually(
    'query-confirmed refund',
    () => refunds(order),
    (r) => r.length === 1 && r[0].status === 'CONFIRMED',
  );
  assert.equal(rows[0].amount, refund.amount);
}

// M3 import creates one real customer, SKU, order and reservation.
assert.equal(placed.total, '20000');
await stock(10, 1);
assert.equal(
  (await call(admin, 'GET', '/admin/refunds', customerAuth)).status,
  403,
);
await paid(placed);
const beforeCancel = checked(await own('GET', orderPath(placed)), 200);
const cancelBody = { expectedVersion: beforeCancel.version };
const cancelKey = randomUUID();
const cancelled = checked(
  await own('POST', orderPath(placed) + '/cancel', cancelBody, cancelKey),
  200,
);
assert.equal(cancelled.status, 'CANCELLED');
assert.equal(cancelled.paymentStatus, 'SETTLED');
assert.deepEqual(
  checked(
    await own('POST', orderPath(placed) + '/cancel', cancelBody, cancelKey),
    200,
  ),
  cancelled,
);
await stock(10, 0);
await movements('RELEASE', 1);
await approve(
  placed,
  await requiredRefund(placed, '20000', 'PAID_CANCELLATION'),
);
await stock(10, 0);
console.log(
  'PASS paid cancellation, one release and query-confirmed full refund',
);

const returned = await createOrder(2);
await stock(10, 2);
await paid(returned);
for (const name of ['confirm', 'prepare', 'pack', 'handover'])
  await action(returned, name);
await stock(8, 0);
await movements('CONSUME', 1);
await action(returned, 'fail', { reason: 'Synthetic delivery failure' });
await stock(8, 0);
await action(returned, 'retry', { reason: 'Synthetic retry' });
await stock(8, 0);
await action(returned, 'fail', { reason: 'Synthetic returned shipment' });
let view = checked(await ops('GET', adminPath(returned) + '/return'), 200);
assert.equal(view.lines.length, 1);
assert.equal(view.lines[0].quantity, 2);
const line = view.lines[0].orderLineId;
const earlyClose = await ops('POST', adminPath(returned) + '/actions/close', {
  expectedVersion: view.version,
  reason: 'Incomplete return',
});
assert.equal(earlyClose.status, 409);
await action(returned, 'inspect', {
  lines: [
    {
      orderLineId: line,
      sellableQuantity: 1,
      unsellableQuantity: 0,
      reason: 'Intact',
    },
  ],
});
await stock(9, 0);
view = checked(await ops('GET', adminPath(returned) + '/return'), 200);
assert.equal(
  (
    await ops('POST', adminPath(returned) + '/actions/retry', {
      expectedVersion: view.version,
    })
  ).status,
  409,
);
await action(returned, 'inspect', {
  lines: [
    {
      orderLineId: line,
      sellableQuantity: 0,
      unsellableQuantity: 1,
      reason: 'Damaged',
    },
  ],
});
view = checked(await ops('GET', adminPath(returned) + '/return'), 200);
assert.deepEqual(
  [view.lines[0].sellableQuantity, view.lines[0].unsellableQuantity],
  [1, 1],
);
assert.equal(view.inspections.length, 2);
assert.equal(
  (
    await ops('POST', adminPath(returned) + '/actions/inspect', {
      expectedVersion: view.version,
      lines: [
        {
          orderLineId: line,
          sellableQuantity: 1,
          unsellableQuantity: 0,
          reason: 'Beyond the handed-over quantity',
        },
      ],
    })
  ).status,
  409,
);
await stock(9, 0);
assert.equal(
  (
    await call(admin, 'POST', adminPath(returned) + '/actions/close', {
      ...customerAuth,
      body: { expectedVersion: view.version, reason: 'Close' },
    })
  ).status,
  403,
);
assert.equal(
  (await action(returned, 'close', { reason: 'Fully inspected' })).status,
  'CANCELLED',
);
await stock(9, 0);
await movements('RETURN', 1);
await approve(
  returned,
  await requiredRefund(returned, '20000', 'FAILED_DELIVERY'),
);
await stock(9, 0);
console.log(
  'PASS delivery failure/retry, inspected split return and full refund',
);

async function providerTransactions(order) {
  const path = new URL(
    '/internal/v1/mock-payment/tester/orders/' + order.id + '/transactions',
    api,
  );
  assert.equal(
    (
      await fetch(path, {
        headers: { authorization: 'Bearer ' + staff.accessToken },
      })
    ).status,
    401,
  );
  const response = await fetch(path, {
    headers: { authorization: 'Bearer ' + tester },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  return (await response.json()).items;
}
async function transaction(order) {
  const items = await providerTransactions(order);
  assert.equal(items.length, 1);
  return items[0].id;
}
async function inject(order, tx, scenario, amount) {
  const path = new URL('/internal/v1/mock-payment/tester/scenarios', api);
  const body = JSON.stringify({ scenario, transactionId: tx });
  const send = (token) =>
    fetch(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body,
      signal: AbortSignal.timeout(12000),
    });
  assert.equal((await send(customer.accessToken)).status, 401);
  assert.equal((await send(staff.accessToken)).status, 401);
  assert.equal((await send()).status, 401);
  const first = await send(tester);
  assert.equal(first.status, 200);
  const event = await first.json();
  assert.equal(event.orderRef, order.id);
  assert.equal(event.amount, amount);
  const replay = await send(tester);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), event);
}
const mismatch = await createOrder(1);
const beforeForeignAttempt = checked(
  await own('GET', orderPath(mismatch)),
  200,
);
const foreignCredentials = {
  email: `pg25-${randomUUID()}@example.test`,
  password: randomUUID() + randomUUID(),
};
const foreign = checked(
  await call(shop, 'POST', '/auth/register', {
    body: { ...foreignCredentials, displayName: 'Synthetic foreign customer' },
  }),
  201,
);
const foreignAttempt = await call(
  shop,
  'POST',
  orderPath(mismatch) + '/payment-attempts',
  {
    token: foreign.accessToken,
    body: { expectedVersion: beforeForeignAttempt.version },
    key: randomUUID(),
  },
);
assert.equal(foreignAttempt.status, 404);
assert.equal('checkoutUrl' in (foreignAttempt.data?.attempt ?? {}), false);
const afterForeignAttempt = checked(
  await own('GET', orderPath(mismatch) + '/payment-status'),
  200,
);
assert.equal(afterForeignAttempt.paymentStatus, 'UNPAID');
assert.equal(afterForeignAttempt.orderStatus, 'AWAITING_PAYMENT');
assert.equal(afterForeignAttempt.attempt, undefined);
assert.deepEqual(await providerTransactions(mismatch), []);
await stock(9, 1);
const capabilityHosted = await start(mismatch);
const foreignStatus = await call(
  shop,
  'GET',
  orderPath(mismatch) + '/payment-status',
  {
    token: foreign.accessToken,
  },
);
assert.equal(foreignStatus.status, 404);
assert.equal(foreignStatus.data?.attempt, undefined);
const capabilityTx = await transaction(mismatch);
const beforeCapabilityControl = checked(
  await own('GET', orderPath(mismatch) + '/payment-status'),
  200,
);

const ordinaryFaultControl = await fetch(
  new URL('/internal/v1/mock-payment/tester/scenarios', api),
  {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + capabilityHosted.pathname.split('/').at(-1),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      scenario: 'AMOUNT_MISMATCH',
      transactionId: capabilityTx,
    }),
    signal: AbortSignal.timeout(12000),
  },
);
assert.equal(ordinaryFaultControl.status, 401);
const afterCapabilityControl = checked(
  await own('GET', orderPath(mismatch) + '/payment-status'),
  200,
);
assert.equal(afterCapabilityControl.paymentStatus, 'UNPAID');
assert.equal(afterCapabilityControl.orderStatus, 'AWAITING_PAYMENT');
assert.deepEqual(afterCapabilityControl, beforeCapabilityControl);
assert.equal((await refunds(mismatch)).length, 0);
await stock(9, 1);
console.log(
  'PASS PG-25 foreign customer cannot start an owned order or access its hosted capability; ordinary hosted capability cannot use tester controls',
);

await inject(mismatch, capabilityTx, 'AMOUNT_MISMATCH', '19999');
const mismatchRefund = await requiredRefund(mismatch, '19999', 'MISMATCH');
const mismatchStatus = checked(
  await own('GET', orderPath(mismatch) + '/payment-status'),
  200,
);
assert.equal(mismatchStatus.paymentStatus, 'UNPAID');
assert.equal(mismatchStatus.orderStatus, 'AWAITING_PAYMENT');
await stock(9, 1);
await approve(mismatch, mismatchRefund);
const mismatchOrder = checked(await own('GET', orderPath(mismatch)), 200);
checked(
  await own('POST', orderPath(mismatch) + '/cancel', {
    expectedVersion: mismatchOrder.version,
  }),
  200,
);
await stock(9, 0);
const late = await createOrder(1);
const lateHosted = await start(late);
const lateTx = await transaction(late);
await hostedAction(lateHosted, 'CANCEL');
await eventually(
  'cancelled provider attempt',
  async () =>
    checked(await own('GET', orderPath(late) + '/payment-status'), 200),
  (x) => x.attempt.status === 'CANCELLED',
);
const lateOrder = checked(await own('GET', orderPath(late)), 200);
checked(
  await own('POST', orderPath(late) + '/cancel', {
    expectedVersion: lateOrder.version,
  }),
  200,
);
await inject(late, lateTx, 'LATE_CAPTURE', '20000');
const lateRefund = await requiredRefund(late, '20000', 'LATE');
const lateStatus = checked(
  await own('GET', orderPath(late) + '/payment-status'),
  200,
);
assert.equal(lateStatus.orderStatus, 'CANCELLED');
assert.equal(lateStatus.paymentStatus, 'UNPAID');
await stock(9, 0);
await approve(late, lateRefund);
console.log(
  'PASS genuine mismatch and late captures, replay and full verified refunds',
);

const excess = await createOrder(1);
const declined = await start(excess);
const declinedTx = await transaction(excess);
await hostedAction(declined, 'DECLINE');
await eventually(
  'declined payment attempt',
  async () =>
    checked(await own('GET', orderPath(excess) + '/payment-status'), 200),
  (result) => result.attempt.status === 'FAILED',
);
await paid(excess);
await inject(excess, declinedTx, 'EXCESS_CAPTURE', '20000');
await approve(excess, await requiredRefund(excess, '20000', 'EXCESS'));
const afterExcess = checked(await own('GET', orderPath(excess)), 200);
assert.equal(afterExcess.paymentStatus, 'SETTLED');
assert.equal(afterExcess.status, 'AWAITING_CONFIRMATION');
assert.equal(
  afterExcess.timeline.filter((event) => event.type === 'PaymentSettled')
    .length,
  1,
);
await stock(9, 1);
console.log(
  'PASS distinct excess receipt, original settlement preserved and full excess refund',
);

const messagesUrl = new URL('/api/v1/messages', mailpit);
const messages = await eventually(
  'worker OrderPlaced email in Mailpit',
  async () => {
    const response = await fetch(messagesUrl, {
      signal: AbortSignal.timeout(12000),
    });
    assert.equal(response.status, 200);
    return response.json();
  },
  (data) =>
    data.messages?.some(
      (message) =>
        message.To?.some((to) => to.Address === credentials.email) &&
        message.Subject === 'Đơn hàng đã được tạo',
    ),
);
assert(messages.messages.length > 0);
console.log('PASS actual worker OrderPlaced delivery to Mailpit');
