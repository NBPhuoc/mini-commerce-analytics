import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { observed } from '../m4-commerce/run.mjs';
import { admin, call, staff } from '../m3-live/cart-quote.mjs';

const completion = observed.timeline.find(
  ({ type }) => type === 'OrderCompleted',
);
assert(completion);
const sourceTime = Date.parse(completion.occurredAt);
const asDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const parameters = new URLSearchParams({
  from: asDay.format(new Date(observed.createdAt)),
  to: asDay.format(new Date(sourceTime + 86_400_000)),
});
let token = staff.accessToken;
let renew = Date.now() + 4 * 60_000;
console.log(
  'Waiting for the regular 15-minute Dagster schedule to publish the completed order',
);
for (; Date.now() < sourceTime + 30 * 60_000;) {
  if (Date.now() >= renew) {
    const session = await call(admin, 'POST', '/auth/login', {
      body: {
        email: 'admin@example.test',
        password: process.env.MEC_DEMO_ADMIN_PASSWORD,
      },
    });
    assert.equal(session.status, 200);
    token = session.data.accessToken;
    renew = Date.now() + 4 * 60_000;
  }
  const result = await call(admin, 'GET', '/analytics/orders?' + parameters, {
    token,
  });
  if (
    result.status === 200 &&
    result.data.state === 'current' &&
    Date.parse(result.data.publication.cutoffAt) >= sourceTime
  ) {
    const sum = (key) =>
      result.data.items.reduce((count, row) => count + BigInt(row[key]), 0n);
    assert.equal(sum('placed_orders'), 1n);
    assert.equal(sum('delivered_orders'), 1n);
    assert.equal(sum('collected_vnd'), BigInt(observed.total));
    const lag = Date.now() - sourceTime;
    assert(lag >= 0 && lag <= 30 * 60_000);
    console.log(
      'PASS scheduled publication and exact cash/delivery; lag ' +
        lag +
        ' ms from completed order',
    );
    process.exit(0);
  }
  assert([200, 503].includes(result.status));
  await wait(5000);
}
assert.fail('No fresh scheduled publication appeared within 30 minutes');
