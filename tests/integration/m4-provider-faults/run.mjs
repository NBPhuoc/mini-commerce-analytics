import '../../../apps/merchant-api/node_modules/reflect-metadata/Reflect.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';

// Supply an already-migrated, disposable database with the dedicated mock_runtime role.
assert(
  process.env.MOCK_RUNTIME_DATABASE_URL,
  'MOCK_RUNTIME_DATABASE_URL is required',
);
const credential = () => randomBytes(32).toString('hex');
const tester = credential(),
  writer = credential(),
  reader = credential();
Object.assign(process.env, {
  APP_ENV: 'test',
  MOCK_TESTER_ENABLED: 'true',
  MOCK_TESTER_SECRET: tester,
  MOCK_SESSION_HMAC_SECRET: credential(),
  MOCK_WORKER_SESSION_WRITE_TOKEN: writer,
  MOCK_WORKER_TRANSACTION_READ_TOKEN: reader,
  MOCK_HOSTED_ORIGIN: 'http://127.0.0.1:1',
  MOCK_MERCHANT_ID: 'mec-demo',
});
const { Module } =
  await import('../../../apps/merchant-api/node_modules/@nestjs/common/index.js');
const { NestFactory } =
  await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
const { MockPaymentGatewayModule } =
  await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-gateway.module.js');
const { MockPaymentGatewayDatabase } =
  await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-gateway.database.js');
const { MockPaymentGatewayService } =
  await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-gateway.service.js');
class FixtureModule {}
Module({ imports: [MockPaymentGatewayModule] })(FixtureModule);
const app = await NestFactory.create(FixtureModule, { logger: false });
try {
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const provider = app.get(MockPaymentGatewayService);
  const pool = app.get(MockPaymentGatewayDatabase).pool;
  const scenario = (body, token = tester, extra = {}) =>
    fetch(`${base}/internal/v1/mock-payment/tester/scenarios`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...extra,
      },
      body: JSON.stringify(body),
    });
  async function session(orderRef = randomUUID(), amount = '60000') {
    const result = await provider.createSession(
      {
        merchantId: 'mec-demo',
        orderRef,
        attemptRef: randomUUID(),
        amount,
        currency: 'VND',
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        returnDestination: 'PAYMENT_RESULT',
      },
      randomUUID(),
    );
    return {
      ...result,
      token: new URL(result.sessionUrl).pathname.split('/').at(-1),
    };
  }
  async function inject(scenarioId, tx) {
    const body = { scenario: scenarioId, transactionId: tx.transactionId };
    const responses = await Promise.all(
      Array.from({ length: 4 }, () => scenario(body)),
    );
    for (const response of responses) assert.equal(response.status, 200);
    const events = await Promise.all(
      responses.map((response) => response.json()),
    );
    for (const event of events) assert.deepEqual(event, events[0]);
    const event = events[0];
    const rows = await pool.query(
      `SELECT t.state, t.version::text, r.id AS receipt_id, r.amount_vnd::text, r.currency, e.payload, d.state AS delivery_state FROM mock_payment.transactions t JOIN mock_payment.receipts r ON r.transaction_id=t.id JOIN mock_payment.events e ON e.id=$2 AND e.transaction_id=t.id JOIN mock_payment.deliveries d ON d.event_id=e.id WHERE t.id=$1`,
      [tx.transactionId, event.eventId],
    );
    assert.equal(rows.rowCount, 1);
    assert.equal(rows.rows[0].state, 'SUCCEEDED');
    assert.equal(rows.rows[0].receipt_id, event.receiptId);
    assert.equal(rows.rows[0].amount_vnd, event.amount);
    assert.equal(rows.rows[0].currency, 'VND');
    assert.deepEqual(JSON.parse(rows.rows[0].payload), event);
    assert.equal(rows.rows[0].delivery_state, 'PENDING');
    assert.deepEqual(
      await provider.getCaptureEvidence(
        tx.transactionId,
        event.receiptId,
        'mec-demo',
      ),
      {
        merchantId: 'mec-demo',
        orderRef: event.orderRef,
        attemptRef: event.attemptRef,
        transactionId: tx.transactionId,
        receiptId: event.receiptId,
        amount: event.amount,
        currency: 'VND',
        providerEventAt: event.providerEventAt,
      },
    );
    return event;
  }
  const mismatch = await session();
  const body = {
    scenario: 'AMOUNT_MISMATCH',
    transactionId: mismatch.transactionId,
  };
  assert.equal((await scenario(body, null)).status, 401);
  assert.equal((await scenario(body, writer)).status, 401);
  assert.equal((await scenario(body, reader)).status, 401);
  assert.equal((await scenario(body, mismatch.token)).status, 401);
  assert.equal(
    (await scenario(body, null, { cookie: 'session=admin' })).status,
    401,
  );
  process.env.MOCK_TESTER_ENABLED = 'false';
  assert.equal((await scenario(body)).status, 401);
  process.env.MOCK_TESTER_ENABLED = 'true';
  process.env.APP_ENV = 'production';
  assert.equal((await scenario(body)).status, 401);
  process.env.APP_ENV = 'test';
  process.env.MOCK_TESTER_SECRET = 'short';
  assert.equal((await scenario(body, 'short')).status, 401);
  process.env.MOCK_TESTER_SECRET = writer;
  assert.equal((await scenario(body, writer)).status, 401);
  process.env.MOCK_TESTER_SECRET = tester;
  assert.equal((await scenario({ ...body, amount: '2' })).status, 400);
  assert.equal(
    (await scenario({ ...body, url: 'http://example.test' })).status,
    400,
  );
  assert.equal((await scenario({ ...body, scenario: 'RESET' })).status, 400);
  assert.equal(
    (await scenario({ ...body, transactionId: randomUUID() })).status,
    404,
  );
  const wrong = await inject('AMOUNT_MISMATCH', mismatch);
  assert.equal(wrong.amount, '59999');
  assert.equal(
    (await scenario({ ...body, scenario: 'EXCESS_CAPTURE' })).status,
    409,
  );
  const tiny = await session(randomUUID(), '1');
  assert.equal((await inject('AMOUNT_MISMATCH', tiny)).amount, '2');
  const late = await session();
  assert.equal(
    (
      await scenario({
        scenario: 'LATE_CAPTURE',
        transactionId: late.transactionId,
      })
    ).status,
    409,
  );
  await provider.actOnHostedSession(late.token, 'CANCEL');
  assert.equal((await inject('LATE_CAPTURE', late)).amount, '60000');
  const order = randomUUID(),
    first = await session(order),
    second = await session(order);
  await provider.actOnHostedSession(first.token, 'DECLINE');
  await provider.actOnHostedSession(second.token, 'PAY');
  const excess = await inject('EXCESS_CAPTURE', first);
  assert.equal(excess.amount, '60000');
  const normal = await provider.getTransactionById(second.transactionId);
  assert.notEqual(excess.receiptId, normal.receiptId);
  assert.equal(
    (
      await scenario({
        scenario: 'LATE_CAPTURE',
        transactionId: second.transactionId,
      })
    ).status,
    409,
  );
  console.log(
    'PASS provider tester capability boundaries, concurrent exact replay, durable mismatch, late and excess captures',
  );
} finally {
  await app.close();
}
