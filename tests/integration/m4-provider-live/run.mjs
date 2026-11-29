import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const api = new URL(process.env.MERCHANT_API_BASE_URL);
const storefront = new URL(process.env.STOREFRONT_BASE_URL);
const writer = process.env.MEC_DEMO_MOCK_SESSION_WRITER;
const reader = process.env.MEC_DEMO_MOCK_TRANSACTION_READER;
for (const endpoint of [api, storefront])
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
assert(/^[a-f0-9]{64}$/u.test(writer ?? ''));
assert(/^[a-f0-9]{64}$/u.test(reader ?? ''));
assert.notEqual(writer, reader);

const prefix = '/internal/v1/mock-payment';
const input = {
  merchantId: 'mec-demo',
  orderRef: randomUUID(),
  attemptRef: randomUUID(),
  amount: '220000',
  currency: 'VND',
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  returnDestination: 'PAYMENT_RESULT',
};
const key = randomUUID();
function create(body, token = writer) {
  return fetch(new URL(prefix + '/checkout-sessions', api), {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
}
const limited = await create(input, reader);
assert.equal(limited.status, 401);
assert.equal((await create({ ...input, amount: '0' })).status, 400);
assert.equal((await create({ ...input, merchantId: 'foreign' })).status, 400);
const concurrent = await Promise.all(
  Array.from({ length: 7 }, () => create(input)),
);
for (const response of concurrent) assert.equal(response.status, 201);
const sessions = await Promise.all(
  concurrent.map((response) => response.json()),
);
const result = sessions[0];
for (const session of sessions) assert.deepEqual(session, result);
const hosted = new URL(result.sessionUrl);
assert.equal(hosted.origin, api.origin);
assert.match(
  hosted.pathname,
  /^\/api\/v1\/mock-payment\/checkout\/[\w-]{43}$/u,
);
assert.equal((await create({ ...input, amount: '1' })).status, 409);
const page = await fetch(hosted, { redirect: 'error' });
assert.equal(page.status, 200);
assert.equal(page.headers.get('cache-control'), 'no-store');
assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
assert.deepEqual(page.headers.getSetCookie(), []);
assert.match(await page.text(), /MOCK PAYMENT[\s\S]+220000 VND/u);
const guessed = new URL(hosted);
guessed.pathname = guessed.pathname.replace(/[^/]+$/u, 'a'.repeat(43));
assert.equal((await fetch(guessed)).status, 404);

const badChoice = await fetch(hosted, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ action: ['PAY'] }),
});
assert.equal(badChoice.status, 400);
const paid = await fetch(hosted, {
  method: 'POST',
  body: new URLSearchParams({ action: 'PAY' }),
  redirect: 'manual',
});
assert.equal(paid.status, 303);
assert.equal(
  paid.headers.get('location'),
  new URL(`/orders/${input.orderRef}`, storefront).href,
);
assert.deepEqual(paid.headers.getSetCookie(), []);

const endpoint = new URL(
  prefix + '/transactions/by-attempt/' + input.attemptRef,
  api,
);
const unauthorized = await fetch(endpoint, {
  headers: { Authorization: 'Bearer ' + writer },
});
assert.equal(unauthorized.status, 401);
const lookup = () =>
  fetch(endpoint, { headers: { Authorization: 'Bearer ' + reader } }).then(
    (response) => {
      assert.equal(response.status, 200);
      return response.json();
    },
  );
const captured = await lookup();
assert.equal(captured.transactionId, result.transactionId);
assert.equal(captured.amount, input.amount);
assert.equal(captured.state, 'SUCCEEDED');
assert.match(captured.receiptId, /^[a-f0-9-]{36}$/u);
const second = await fetch(hosted, {
  method: 'POST',
  body: new URLSearchParams({ action: 'DECLINE' }),
  redirect: 'manual',
});
assert.equal(second.status, 303);
assert.deepEqual(await lookup(), captured);
assert.equal(
  (
    await fetch(
      new URL(prefix + '/transactions/' + result.transactionId, storefront),
      {
        headers: { Authorization: 'Bearer ' + reader },
      },
    )
  ).status,
  404,
);
console.log(
  'PASS M4 hosted provider scope, concurrent session replay, capture, fixed return and immutable lookup',
);
