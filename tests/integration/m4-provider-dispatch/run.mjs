import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';

const secret = randomBytes(32).toString('hex');

test('raw verifier supports rotated keys and rejects stale, altered, oversized and unknown-key inputs', async () => {
  const { createWebhookSignature, verifyWebhookSignature } =
    await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-signature.js');
  const rawBody = Buffer.from('{ "eventId" : "evt-1" }');
  const timestamp = '1795780800';
  const keys = new Map([
    ['retiring-key', 'old secret'],
    ['active-key', secret],
  ]);
  const signature = createWebhookSignature(rawBody, timestamp, secret);
  const input = {
    rawBody,
    timestamp,
    keyId: 'active-key',
    signature,
    keys,
    nowSeconds: 1795780800,
  };
  assert.equal(verifyWebhookSignature(input), true);
  const { deliveryRetryDelayMs } =
    await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-dispatcher.js');
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6].map(deliveryRetryDelayMs),
    [5_000, 30_000, 120_000, 600_000, 1_800_000, 3_600_000],
  );
  assert.equal(
    verifyWebhookSignature({ ...input, keyId: 'retired-key' }),
    false,
  );
  assert.equal(
    verifyWebhookSignature({ ...input, nowSeconds: 1795781101 }),
    false,
  );
  assert.equal(
    verifyWebhookSignature({
      ...input,
      rawBody: Buffer.from(rawBody.toString() + ' '),
    }),
    false,
  );
  assert.equal(
    verifyWebhookSignature({ ...input, rawBody: Buffer.alloc(65_537) }),
    false,
  );
  assert.equal(
    verifyWebhookSignature({ ...input, signature: `v1=${'A'.repeat(64)}` }),
    false,
  );
  const retiredSignature = createWebhookSignature(
    rawBody,
    timestamp,
    'old secret',
  );
  assert.equal(
    verifyWebhookSignature({
      ...input,
      keyId: 'retiring-key',
      signature: retiredSignature,
    }),
    true,
  );
  assert.equal(
    createHmac('sha256', secret)
      .update(`${timestamp}.`)
      .update(rawBody)
      .digest('hex'),
    signature.slice(3),
  );
});

test('dispatcher posts exact stored payload bytes with a fresh signed timestamp and leases by CAS', async () => {
  const payload = '{"eventId":"evt-123","type":"TRANSACTION_SUCCEEDED"}';
  const rawBody = Buffer.from(payload, 'utf8');
  const received = [];
  const statuses = [503, 204, 400];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      received.push({ headers: request.headers, body: Buffer.concat(chunks) });
      response.writeHead(statuses.shift() ?? 204).end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const env = {
    origin: process.env.MOCK_WEBHOOK_ORIGIN,
    keyId: process.env.MOCK_WEBHOOK_KEY_ID,
    secret: process.env.MOCK_WEBHOOK_SIGNING_SECRET,
  };
  process.env.MOCK_WEBHOOK_ORIGIN = `http://127.0.0.1:${port}`;
  process.env.MOCK_WEBHOOK_KEY_ID = 'test-key';
  process.env.MOCK_WEBHOOK_SIGNING_SECRET = secret;

  let claimCount = 0;
  const finishQueries = [];
  const client = {
    async query(sql, params) {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK')
        return { rows: [] };
      if (sql.includes('WITH candidate')) {
        if (claimCount === 3) return { rows: [] };
        claimCount++;
        return {
          rows: [
            {
              event_id: `evt-${claimCount}`,
              payload,
              lease_token: params[0],
              traceparent:
                claimCount === 1
                  ? '00-00000000000000000000000000000000-2222222222222222-01'
                  : null,
              attempts: claimCount,
            },
          ],
        };
      }
      throw new Error('Unexpected client query');
    },
    release() {},
  };
  const pool = {
    async connect() {
      return client;
    },
    async query(sql, params) {
      finishQueries.push({ sql, params });
      return { rowCount: 1, rows: [] };
    },
  };

  try {
    const { MockPaymentDispatcher } = await import(
      `../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-dispatcher.js?${Date.now()}`
    );
    const dispatcher = new MockPaymentDispatcher({ pool });
    assert.equal(await dispatcher.dispatchDueOnce(), 1);
    assert.equal(received.length, 3);
    for (const request of received) {
      assert.deepEqual(request.body, rawBody);
      assert.equal(request.headers.traceparent, undefined);
      assert.equal(request.headers.tracestate, undefined);
      assert.equal(request.headers.baggage, undefined);
      const timestamp = request.headers['x-mock-timestamp'];
      assert.equal(request.headers['x-mock-key-id'], 'test-key');
      assert.equal(
        request.headers['x-mock-signature'],
        `v1=${createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')}`,
      );
    }
    assert.deepEqual(
      finishQueries.map(({ params }) => params[2]),
      ['PENDING', 'DELIVERED', 'FAILED'],
    );
    assert.equal(finishQueries[0].params[3], true);
    assert.equal(finishQueries[0].params[4], 5_000);
    assert.equal(finishQueries[1].params[3], false);
    assert.equal(finishQueries[2].params[3], false);
    for (const result of finishQueries) {
      assert.match(
        result.sql,
        /WHERE event_id = \$1 AND lease_token = \$2 AND state = 'PENDING'/u,
      );
    }
    await dispatcher.onApplicationShutdown();
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    for (const [key, value] of Object.entries({
      MOCK_WEBHOOK_ORIGIN: env.origin,
      MOCK_WEBHOOK_KEY_ID: env.keyId,
      MOCK_WEBHOOK_SIGNING_SECRET: env.secret,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
