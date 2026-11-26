import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const api = new URL(process.env.MERCHANT_API_BASE_URL);
const dagster = new URL(process.env.DAGSTER_BASE_URL);
for (const url of [api, dagster])
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
const tester = process.env.MEC_TEST_PROVIDER_SECRET;
assert.match(tester ?? '', /^[0-9a-f]{64}$/u);
const runId = /^mec-rustfs-m6-pg26-([0-9a-f]{24})$/u.exec(
  process.env.MEC_S3_VOLUME ?? '',
)?.[1];
assert(
  runId &&
    process.env.APP_PROFILE === 'full' &&
    process.env.MEC_TEST_MEMORY_STORAGE === '1',
);

function ownedContainer(name) {
  assert.match(name ?? '', /^[a-z0-9][a-z0-9_.-]+$/iu);
  const result = spawnSync(
    'docker',
    [
      'inspect',
      '--type',
      'container',
      '--format',
      '{{.Id}} {{.State.Running}} {{index .Config.Labels "com.mec.pg26-run"}}',
      name,
    ],
    { encoding: 'utf8', timeout: 10_000, windowsHide: true },
  );
  assert.equal(
    result.status,
    0,
    'Could not inspect the isolated PG-26 container',
  );
  const [id, running, owner] = result.stdout.trim().split(/\s+/u);
  assert.match(id, /^[0-9a-f]{64}$/u);
  assert.equal(running, 'true');
  assert.equal(owner, runId, 'Container is outside the isolated PG-26 fixture');
  return id;
}

const code = ownedContainer(process.env.DAGSTER_CODE_CONTAINER);
const oltp = ownedContainer(process.env.OLTP_CONTAINER);
const { admin, call, customer, placed, shop, staff } =
  await import('../../integration/m3-live/cart-quote.mjs');
assert.match(placed.id, /^[0-9a-f-]{36}$/u);
assert.equal(placed.total, '20000');
const own = (method, path, body) =>
  call(shop, method, path, { token: customer.accessToken, body });
const ops = (method, path, body, key) =>
  call(admin, method, path, { token: staff.accessToken, body, key });
const checked = (result, status) => {
  assert.equal(result.status, status);
  return result.data;
};
async function until(label, read, accept, timeout = 60_000) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (accept(value)) return value;
    await delay(500);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for ' + label);
}
const path = '/orders/' + placed.id;
async function start() {
  const order = checked(await own('GET', path), 200);
  const result = checked(
    await own('POST', path + '/payment-attempts', {
      expectedVersion: order.version,
    }),
    201,
  );
  const hosted = new URL(result.attempt.checkoutUrl);
  assert.equal(hosted.origin, api.origin);
  return hosted;
}
async function hostedAction(url, action) {
  const response = await fetch(url, {
    method: 'POST',
    body: new URLSearchParams({ action }),
    redirect: 'manual',
    signal: AbortSignal.timeout(12000),
  });
  assert.equal(response.status, 303);
}
const first = await start();
const discovery = await fetch(
  new URL(
    '/internal/v1/mock-payment/tester/orders/' + placed.id + '/transactions',
    api,
  ),
  {
    headers: { authorization: 'Bearer ' + tester },
    signal: AbortSignal.timeout(5000),
  },
);
assert.equal(discovery.status, 200);
const transactions = (await discovery.json()).items;
assert.equal(transactions.length, 1);
assert.match(transactions[0].id, /^[0-9a-f-]{36}$/u);
await hostedAction(first, 'DECLINE');
await until(
  'declined attempt',
  async () => checked(await own('GET', path + '/payment-status'), 200),
  (x) => x.attempt.status === 'FAILED',
);
await hostedAction(await start(), 'PAY');
await until(
  'settlement',
  async () => checked(await own('GET', path + '/payment-status'), 200),
  (x) =>
    x.paymentStatus === 'SETTLED' && x.orderStatus === 'AWAITING_CONFIRMATION',
);
const scenario = new URL('/internal/v1/mock-payment/tester/scenarios', api);
const inject = () =>
  fetch(scenario, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + tester,
    },
    body: JSON.stringify({
      scenario: 'EXCESS_CAPTURE',
      transactionId: transactions[0].id,
    }),
    signal: AbortSignal.timeout(12000),
  });
const injected = await inject();
assert.equal(injected.status, 200);
const event = await injected.json();
assert.equal(event.orderRef, placed.id);
assert.equal(event.amount, '20000');
const refunds = async () =>
  checked(await ops('GET', '/admin/refunds'), 200).items.filter(
    (row) => row.orderId === placed.id,
  );
const required = await until(
  'excess refund obligation',
  refunds,
  (rows) => rows.length === 1,
);
assert.deepEqual(
  [required[0].reasonCode, required[0].amount, required[0].status],
  ['EXCESS', '20000', 'REQUIRED'],
);
const approveBody = {
  expectedVersion: required[0].version,
  reason: 'Synthetic excess refund',
};
const approvePath = '/admin/refunds/' + required[0].id + '/actions/approve';
const key = randomUUID();
const approval = checked(await ops('POST', approvePath, approveBody, key), 200);
assert.deepEqual(
  checked(await ops('POST', approvePath, approveBody, key), 200),
  approval,
);
await until(
  'confirmed refund',
  refunds,
  (rows) => rows.length === 1 && rows[0].status === 'CONFIRMED',
);
const replay = await inject();
assert.equal(replay.status, 200);
assert.deepEqual(await replay.json(), event);
const order = checked(await own('GET', path), 200);
assert.equal(order.paymentStatus, 'SETTLED');
assert.equal(order.status, 'AWAITING_CONFIRMATION');
assert.equal(
  order.timeline.filter((x) => x.type === 'PaymentSettled').length,
  1,
);

// Each subquery is scoped independently to this order; joins cannot hide duplicates.
const sql = `SELECT json_build_object(
 'merchant_refunds', (SELECT count(*) FROM merchant.confirmed_refunds c JOIN merchant.refund_obligations f ON f.id=c.refund_id JOIN merchant.receipts r ON r.id=f.receipt_id JOIN merchant.payment_obligations o ON o.id=r.obligation_id WHERE o.order_id='${placed.id}'),
 'merchant_refund_distinct', (SELECT count(DISTINCT c.provider_refund_ref) FROM merchant.confirmed_refunds c JOIN merchant.refund_obligations f ON f.id=c.refund_id JOIN merchant.receipts r ON r.id=f.receipt_id JOIN merchant.payment_obligations o ON o.id=r.obligation_id WHERE o.order_id='${placed.id}'),
 'valid_refund', (SELECT count(*) FROM merchant.confirmed_refunds c JOIN merchant.refund_obligations f ON f.id=c.refund_id JOIN merchant.receipts r ON r.id=f.receipt_id JOIN merchant.payment_obligations o ON o.id=r.obligation_id WHERE o.order_id='${placed.id}' AND f.reason_code='EXCESS' AND c.amount_vnd=20000),
 'merchant_receipts', (SELECT count(*) FROM merchant.receipts r JOIN merchant.payment_obligations o ON o.id=r.obligation_id WHERE o.order_id='${placed.id}' AND r.confirmed_at IS NOT NULL),
 'merchant_distinct', (SELECT count(DISTINCT r.provider_receipt_ref) FROM merchant.receipts r JOIN merchant.payment_obligations o ON o.id=r.obligation_id WHERE o.order_id='${placed.id}' AND r.confirmed_at IS NOT NULL),
 'settlement', (SELECT count(*) FROM merchant.receipts r JOIN merchant.payment_obligations o ON o.id=r.obligation_id WHERE o.order_id='${placed.id}' AND r.disposition='SETTLEMENT' AND r.amount_vnd=20000),
 'provider_refunds', (SELECT count(*) FROM mock_payment.refunds f JOIN mock_payment.receipts r ON r.id=f.receipt_id JOIN mock_payment.transactions t ON t.id=r.transaction_id WHERE t.order_ref='${placed.id}'),
 'provider_refund_distinct', (SELECT count(DISTINCT f.id) FROM mock_payment.refunds f JOIN mock_payment.receipts r ON r.id=f.receipt_id JOIN mock_payment.transactions t ON t.id=r.transaction_id WHERE t.order_ref='${placed.id}'),
 'provider_valid_refund', (SELECT count(*) FROM mock_payment.refunds f JOIN mock_payment.receipts r ON r.id=f.receipt_id JOIN mock_payment.transactions t ON t.id=r.transaction_id WHERE t.order_ref='${placed.id}' AND f.state='SUCCEEDED' AND f.amount_vnd=20000),
 'matched_refunds', (SELECT count(*) FROM merchant.confirmed_refunds c JOIN merchant.refund_obligations f ON f.id=c.refund_id JOIN merchant.receipts r ON r.id=f.receipt_id JOIN merchant.payment_obligations o ON o.id=r.obligation_id JOIN mock_payment.refunds p ON p.id::text=c.provider_refund_ref JOIN mock_payment.receipts pr ON pr.id=p.receipt_id WHERE o.order_id='${placed.id}' AND pr.id::text=r.provider_receipt_ref AND p.state='SUCCEEDED'),
 'excess', (SELECT count(*) FROM merchant.receipts r JOIN merchant.payment_obligations o ON o.id=r.obligation_id WHERE o.order_id='${placed.id}' AND r.disposition='EXCESS' AND r.amount_vnd=20000),
 'provider_receipts', (SELECT count(*) FROM mock_payment.receipts r JOIN mock_payment.transactions t ON t.id=r.transaction_id WHERE t.order_ref='${placed.id}'),
 'provider_distinct', (SELECT count(DISTINCT r.id) FROM mock_payment.receipts r JOIN mock_payment.transactions t ON t.id=r.transaction_id WHERE t.order_ref='${placed.id}'),
 'cash_by_day', (SELECT coalesce(json_agg(json_build_array(business_day::text, collected, refunded) ORDER BY business_day), '[]'::json) FROM (SELECT business_day, sum(collected) collected, sum(refunded) refunded FROM (SELECT (r.confirmed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS business_day, r.amount_vnd collected, 0::bigint refunded FROM merchant.receipts r JOIN merchant.payment_obligations o ON o.id=r.obligation_id WHERE o.order_id='${placed.id}' AND r.confirmed_at IS NOT NULL UNION ALL SELECT (c.confirmed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 0::bigint, c.amount_vnd FROM merchant.confirmed_refunds c JOIN merchant.refund_obligations f ON f.id=c.refund_id JOIN merchant.receipts r ON r.id=f.receipt_id JOIN merchant.payment_obligations o ON o.id=r.obligation_id WHERE o.order_id='${placed.id}') cash GROUP BY business_day) days));`;
function oltpQuery(input) {
  const result = spawnSync(
    'docker',
    [
      'exec',
      '-i',
      oltp,
      'psql',
      '-U',
      'postgres',
      '-d',
      'mec',
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    { input, encoding: 'utf8', timeout: 20_000, windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
const source = () => JSON.parse(oltpQuery(sql));
const before = source();
assert.deepEqual(
  Object.fromEntries(
    Object.entries(before).filter(([k]) => k !== 'cash_by_day'),
  ),
  {
    merchant_receipts: 2,
    merchant_distinct: 2,
    settlement: 1,
    excess: 1,
    merchant_refunds: 1,
    merchant_refund_distinct: 1,
    valid_refund: 1,
    provider_receipts: 2,
    provider_distinct: 2,
    provider_refunds: 1,
    provider_refund_distinct: 1,
    provider_valid_refund: 1,
    matched_refunds: 1,
  },
);

// Re-deliver the persisted failure from the same now-captured transaction.
const failedDelivery = `FROM mock_payment.deliveries d
  JOIN mock_payment.events e ON e.id=d.event_id
  WHERE e.transaction_id='${transactions[0].id}'
    AND e.payload::jsonb->>'type'='TRANSACTION_FAILED'`;
const firstDelivery = await until(
  'original signed failure delivery',
  () => oltpQuery(`SELECT d.event_id,d.state,d.attempts ${failedDelivery};`),
  (value) => /^([0-9a-f-]{36})\|DELIVERED\|[1-9]\d*$/u.test(value),
);
const [failedEvent, , previousAttempts] = firstDelivery.split('|');
const originalPaymentAndStock = () =>
  oltpQuery(`SELECT json_build_array(
  (SELECT json_agg(a ORDER BY a.id) FROM merchant.payment_attempts a
     JOIN merchant.payment_obligations p ON p.id=a.obligation_id
     WHERE p.order_id='${placed.id}'),
  (SELECT json_agg(r ORDER BY r.id) FROM merchant.reservations r
     JOIN merchant.order_lines l ON l.id=r.order_line_id
     WHERE l.order_id='${placed.id}'),
  (SELECT json_agg(b ORDER BY b.sku_id) FROM merchant.inventory_balances b
     WHERE b.sku_id IN (SELECT l.sku_id FROM merchant.order_lines l WHERE l.order_id='${placed.id}'))
);`);
const initialEffects = originalPaymentAndStock();
assert.equal(
  oltpQuery(`UPDATE mock_payment.deliveries SET state='PENDING', next_attempt_at=clock_timestamp()
    WHERE event_id='${failedEvent}' AND state='DELIVERED'
    RETURNING event_id;`).split(/\r?\n/u)[0],
  failedEvent,
);
await until(
  'stale failure delivered after capture',
  () =>
    oltpQuery(
      `SELECT d.event_id,d.state,d.attempts,d.last_status ${failedDelivery};`,
    ),
  (value) =>
    value === `${failedEvent}|DELIVERED|${Number(previousAttempts) + 1}|204`,
);
assert.equal(
  oltpQuery(
    `SELECT state FROM mock_payment.transactions WHERE id='${transactions[0].id}';`,
  ),
  'SUCCEEDED',
);
assert.deepEqual(checked(await own('GET', path), 200), order);
assert.equal(originalPaymentAndStock(), initialEffects);
assert.deepEqual(source(), before);
console.log(
  'PASS PG-09 signed stale failure after capture preserved confirmed payment and ledgers',
);

const transactionPath = '/internal/v1/mock-payment/transactions/';
const lookup = (path, token) =>
  fetch(new URL(transactionPath + path, api), {
    headers: token ? { authorization: 'Bearer ' + token } : {},
    signal: AbortSignal.timeout(5000),
  });
const reader = process.env.MEC_DEMO_MOCK_TRANSACTION_READER;
const writer = process.env.MEC_DEMO_MOCK_SESSION_WRITER;
assert(reader && writer && reader !== writer);
for (const token of [
  undefined,
  customer.accessToken,
  staff.accessToken,
  writer,
])
  assert.equal((await lookup(transactions[0].id, token)).status, 401);
const authoritative = async (path) => {
  const response = await lookup(path, reader);
  assert.equal(response.status, 200);
  return response.json();
};
const confirmed = await authoritative(transactions[0].id);
assert.deepEqual(
  [
    confirmed.transactionId,
    confirmed.orderRef,
    confirmed.receiptId,
    confirmed.state,
    confirmed.amount,
    confirmed.currency,
  ],
  [transactions[0].id, placed.id, event.receiptId, 'SUCCEEDED', '20000', 'VND'],
);
assert.match(confirmed.attemptRef, /^[0-9a-f-]{36}$/u);
assert.deepEqual(
  await authoritative('by-attempt/' + confirmed.attemptRef),
  confirmed,
);

// The existing provider signer dispatches one conflicting claim in this named fixture.
const conflictingEvent = randomUUID();
for (const id of [event.eventId, confirmed.receiptId])
  assert.match(id, /^[0-9a-f-]{36}$/u);
oltpQuery(`WITH inserted AS (
  INSERT INTO mock_payment.events(id,transaction_id,payload)
  SELECT '${conflictingEvent}', transaction_id,
    (payload::jsonb || jsonb_build_object('eventId','${conflictingEvent}','amount','19999'))::text
  FROM mock_payment.events
  WHERE id='${event.eventId}' AND transaction_id='${transactions[0].id}'
  RETURNING id
)
INSERT INTO mock_payment.deliveries(event_id) SELECT id FROM inserted;`);
await until(
  'conflicting claim rejected by the real webhook verifier',
  () =>
    oltpQuery(
      `SELECT state,last_status FROM mock_payment.deliveries WHERE event_id='${conflictingEvent}';`,
    ),
  (value) => value === 'FAILED|400',
);
assert.deepEqual(
  JSON.parse(
    oltpQuery(`SELECT json_agg(json_build_array(
  q.source,q.provider_receipt_ref,q.reason,a.service_id,a.action,a.outcome,a.reason,
  a.before_state IS NULL AND a.after_state IS NULL
)) FROM merchant.payment_evidence_quarantine q
JOIN merchant.audit_events a ON a.entity_id=q.id AND a.entity_type='payment_evidence_quarantine'
WHERE q.provider_event_ref='${conflictingEvent}';`),
  ),
  [
    [
      'WEBHOOK',
      confirmed.receiptId,
      'INVALID_IDENTITY',
      'payment-capture',
      'payment.quarantine',
      'REJECTED',
      'INVALID_IDENTITY',
      true,
    ],
  ],
);
assert.deepEqual(await authoritative(transactions[0].id), confirmed);
assert.equal(originalPaymentAndStock(), initialEffects);
assert.deepEqual(source(), before);
console.log(
  'PASS PG-31 scoped authoritative lookup, conflicting receipt claim audit and immutable money and stock',
);

await until(
  'Dagster job',
  async () => {
    try {
      const r = await fetch(new URL('/graphql', dagster), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query:
            '{ repositoriesOrError { ... on RepositoryConnection { nodes { pipelines { name } } } } }',
        }),
        signal: AbortSignal.timeout(5000),
      });
      return r.ok && (await r.text()).includes('operational_pipeline_job');
    } catch {
      return false;
    }
  },
  Boolean,
  85_000,
);
function pipeline() {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'docker',
      [
        'exec',
        code,
        'dagster',
        'job',
        'execute',
        '-m',
        'mec_elt.definitions',
        '-j',
        'operational_pipeline_job',
      ],
      { stdio: 'inherit', windowsHide: true },
    );
    const timer = setTimeout(() => child.kill(), 120_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (status) => {
      clearTimeout(timer);
      if (status === 0) resolve();
      else reject(new Error('Dagster job failed'));
    });
  });
}
const inspect = String.raw`
import json, os, psycopg
with psycopg.connect(os.environ['MEC_ANALYTICS_PUBLISHER_DSN'], connect_timeout=5) as db:
    status = db.execute('select current_version, cutoff_revision, stale from published.status').fetchone()
    assert status and status[0] and status[1] > 0 and not status[2], status
    comparisons = db.execute('select comparisons from ops.publication_runs where run_id=%s', [status[0]]).fetchone()[0]
    assert comparisons and all(c['difference'] == 0 for c in comparisons), comparisons
    for name, value in [('dbt.receipt.row_count', 2), ('dbt.receipt.amount_vnd_sum', 40000), ('dbt.refund.row_count', 1), ('dbt.refund.amount_vnd_sum', 20000)]:
        matching = [c for c in comparisons if c['name'] == name]
        assert len(matching) == 1 and matching[0]['source_value'] == value and matching[0]['candidate_value'] == value, (name, matching)
    rows = db.execute('select business_date::text, collected_vnd, refunded_vnd, net_cash_vnd from published.mart_daily_orders_cash order by business_date').fetchall()
    print(json.dumps({'revision': status[1], 'cash': rows}))
`;
function warehouse() {
  const result = spawnSync('docker', ['exec', '-i', code, 'python', '-'], {
    input: inspect,
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim());
}
await pipeline();
const published = warehouse();
const expectedCash = before.cash_by_day.map(([day, collected, refunded]) => [
  day,
  collected,
  refunded,
  collected - refunded,
]);
const placedDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date(placed.createdAt));
if (!expectedCash.some(([day]) => day === placedDay))
  expectedCash.push([placedDay, 0, 0, 0]);
expectedCash.sort((a, b) => a[0].localeCompare(b[0]));
assert.deepEqual(published.cash, expectedCash);
await pipeline();
assert.deepEqual(warehouse(), published);
assert.deepEqual(source(), before);
console.log(
  'PASS PG-26 distinct source receipts and confirmed excess refund; exact daily cash and stable same-revision ELT replay',
);
