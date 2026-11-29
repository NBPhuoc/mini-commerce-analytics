import assert from 'node:assert/strict';
import { test } from 'node:test';
import { paymentDiagnostic } from './payment-diagnostic.mjs';

const orderId = '11111111-1111-4111-8111-111111111111';
const attemptId = '22222222-2222-4222-8222-222222222222';
const key = '33333333-3333-4333-8333-333333333333';
const secret = 'sensitive-canary';
const options = {
  shop: 'http://localhost:1000',
  api: 'http://localhost:2000',
  orderId,
  key,
  secrets: [secret],
  fetcher: async () => new Response(null, { status: 200 }),
  sql: () => `${attemptId}:VERIFYING`,
  logs: () =>
    JSON.stringify([
      {
        message: JSON.stringify({
          event: 'payment.outcome_unknown',
          orderId,
          attemptId,
        }),
      },
    ]),
};
const parse = ({ type, storefront, merchantApi, attempt, alert }) => {
  assert.equal(type, 'payment');
  return { storefront, merchantApi, attempt, alert };
};

test('correlates the committed attempt and alert without exposing secrets or issuing payment requests', async () => {
  const calls = [];
  const line = await paymentDiagnostic({
    ...options,
    fetcher: async (url, request) => {
      calls.push([url.pathname, request.method]);
      return new Response(null, { status: 200 });
    },
  });
  assert.deepEqual(parse(line), {
    storefront: 'responded-2xx',
    merchantApi: 'responded-2xx',
    attempt: 'VERIFYING',
    alert: 'matched',
  });
  assert.deepEqual(calls, [
    ['/', undefined],
    ['/health/live', undefined],
  ]);
  assert(!JSON.stringify(line).includes(secret));
  assert(!JSON.stringify(line).includes(key));
  assert(!JSON.stringify(line).includes(orderId));
  assert(!JSON.stringify(line).includes(attemptId));
});

test('preserves unknown outcome for missing, malformed or unavailable observations', async () => {
  const absent = parse(await paymentDiagnostic({ ...options, sql: () => '' }));
  assert.equal(absent.attempt, 'not-observed');
  assert.equal(absent.alert, 'not-checked');
  const unavailable = parse(
    await paymentDiagnostic({
      ...options,
      fetcher: async () => {
        throw new Error(secret);
      },
      sql: () => {
        throw new Error(secret);
      },
    }),
  );
  assert.deepEqual(unavailable, {
    storefront: 'unavailable',
    merchantApi: 'unavailable',
    attempt: 'unavailable',
    alert: 'not-checked',
  });
  const malformed = await paymentDiagnostic({
    ...options,
    sql: () => `${attemptId}:${secret}`,
  });
  assert.equal(parse(malformed).attempt, 'unavailable');
  assert(!JSON.stringify(malformed).includes(secret));
});

test('does not report another attempt or a secret-bearing log as the alert', async () => {
  const different = parse(
    await paymentDiagnostic({
      ...options,
      logs: () =>
        JSON.stringify([
          { event: 'payment.outcome_unknown', orderId, attemptId: orderId },
        ]),
    }),
  );
  assert.equal(different.alert, 'not-observed');
  const unsafe = await paymentDiagnostic({
    ...options,
    logs: () =>
      JSON.stringify([
        { event: 'payment.outcome_unknown', orderId, attemptId, secret },
      ]),
  });
  assert.equal(parse(unsafe).alert, 'unavailable');
  assert(!JSON.stringify(unsafe).includes(secret));
});
