import '../../../apps/merchant-api/node_modules/reflect-metadata/Reflect.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };

const apiRequire = createRequire(
  new URL('../../../apps/merchant-api/package.json', import.meta.url),
);
const sdkRequire = createRequire(apiRequire.resolve('@opentelemetry/sdk-node'));
const { NodeSDK } = apiRequire('@opentelemetry/sdk-node');
const { InMemorySpanExporter, SimpleSpanProcessor } = sdkRequire(
  '@opentelemetry/sdk-trace-base',
);
const exporter = new InMemorySpanExporter();
const sdk = new NodeSDK({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
sdk.start();
const { Module } = apiRequire('@nestjs/common');
const { NestFactory } = apiRequire('@nestjs/core');
const { Client } = apiRequire('pg');
const { MockPaymentGatewayModule } =
  await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-gateway.module.js');
const { MockPaymentGatewayDatabase } =
  await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-gateway.database.js');
const { SettlementModule } =
  await import('../../../apps/merchant-api/dist/modules/settlement/settlement.module.js');
const { MockPaymentDispatcher } =
  await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-dispatcher.js');
const {
  createWebhookSignature,
  createWebhookTraceSignature,
  verifyWebhookSignature,
  verifyWebhookTraceSignature,
} =
  await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-signature.js');
const { traceRequests } =
  await import('../../../apps/merchant-api/dist/telemetry.js');
const password = randomBytes(32).toString('hex');
const secret = randomBytes(32).toString('hex');
const name = `mec-trace-${randomBytes(8).toString('hex')}`;
const docker = (...args) => {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: password },
  });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
};
let started = false,
  admin,
  app,
  receiver;
try {
  docker(
    'run',
    '-d',
    '--name',
    name,
    '-e',
    'POSTGRES_PASSWORD',
    '--tmpfs',
    '/var/lib/postgresql/data',
    '-p',
    '127.0.0.1::5432',
    `${pins.images.postgres.repository}:${pins.images.postgres.tag}@${pins.images.postgres.digest}`,
  );
  started = true;
  const port = docker('port', name, '5432/tcp').split(':').at(-1);
  const db = (role) =>
    `postgresql://${role}:${password}@127.0.0.1:${port}/postgres`;
  for (let i = 0; i < 60; i++) {
    admin = new Client({ connectionString: db('postgres') });
    try {
      await admin.connect();
      break;
    } catch (error) {
      await admin.end().catch(() => {});
      admin = undefined;
      if (i === 59) throw error;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  assert.match(
    (await admin.query('SHOW server_version')).rows[0].server_version,
    /^17\.12(?:\s|$)/u,
  );
  await admin.query(
    `CREATE ROLE mock_runtime LOGIN PASSWORD '${password}'; CREATE SCHEMA mock_payment; GRANT USAGE ON SCHEMA mock_payment TO mock_runtime`,
  );
  for (const file of [
    '0000_g3_04b_marker.sql',
    '0001_m4_provider.sql',
    '0002_provider_traceparent.sql',
    '0003_session_traceparent.sql',
  ]) {
    await admin.query(
      await readFile(
        new URL(
          `../../../apps/merchant-api/src/modules/mock-payment-gateway/infrastructure/migrations/${file}`,
          import.meta.url,
        ),
        'utf8',
      ),
    );
  }
  Object.assign(process.env, {
    MOCK_RUNTIME_DATABASE_URL: db('mock_runtime'),
    MOCK_SESSION_HMAC_SECRET: secret,
    MOCK_HOSTED_ORIGIN: 'http://127.0.0.1:1',
    MOCK_WORKER_SESSION_WRITE_TOKEN: secret,
    MOCK_WORKER_TRANSACTION_READ_TOKEN: randomBytes(32).toString('hex'),
    MOCK_RETURN_ORIGIN: '/',
    MOCK_MERCHANT_ID: 'mec-demo',
  });
  delete process.env.MOCK_WEBHOOK_ORIGIN;
  delete process.env.MOCK_WEBHOOK_KEY_ID;
  delete process.env.MOCK_WEBHOOK_SIGNING_SECRET;
  class FixtureModule {}
  Module({ imports: [MockPaymentGatewayModule, SettlementModule] })(
    FixtureModule,
  );
  app = await NestFactory.create(FixtureModule, {
    logger: false,
    rawBody: true,
  });
  app.use(traceRequests);
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const original = '00-11111111111111111111111111111111-2222222222222222-01';
  const session = await fetch(
    `${base}/internal/v1/mock-payment/checkout-sessions`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
        traceparent: original,
      },
      body: JSON.stringify({
        merchantId: 'mec-demo',
        orderRef: randomUUID(),
        attemptRef: randomUUID(),
        amount: '20000',
        currency: 'VND',
        expiresAt: new Date(Date.now() + 600000).toISOString(),
        returnDestination: 'PAYMENT_RESULT',
      }),
    },
  );
  assert.equal(session.status, 201);
  const hosted = new URL((await session.json()).sessionUrl);
  const invalidHosted = new URL(
    hosted.pathname.replace(/[^/]+$/u, 'A'.repeat(43)),
    base,
  );
  const rejected = await fetch(invalidHosted, {
    method: 'POST',
    headers: { 'content-type': 'application/json', traceparent: original },
    body: JSON.stringify({ action: 'PAY' }),
  });
  assert.equal(rejected.status, 404);
  assert.equal(
    exporter
      .getFinishedSpans()
      .filter((span) => span.name === 'mock-payment.hosted.outcome').length,
    0,
  );
  const outcome = await fetch(new URL(hosted.pathname, base), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      traceparent: original,
      tracestate: 'vendor=private',
      baggage: 'private=secret',
    },
    body: JSON.stringify({ action: 'PAY' }),
  });
  assert.equal(outcome.status, 202);
  const rows = await admin.query(
    'SELECT e.id,e.payload,e.traceparent FROM mock_payment.events e',
  );
  assert.equal(rows.rowCount, 1);
  const event = rows.rows[0];
  assert.match(
    event.traceparent,
    /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/u,
  );
  assert.notEqual(event.traceparent.split('-')[1], original.split('-')[1]);
  const sessionContext = (
    await admin.query('SELECT traceparent FROM mock_payment.sessions')
  ).rows[0].traceparent;
  assert.match(
    sessionContext,
    /^00-11111111111111111111111111111111-[0-9a-f]{16}-01$/u,
  );
  const outcomeSpan = exporter
    .getFinishedSpans()
    .find((span) => span.name === 'mock-payment.hosted.outcome');
  assert(outcomeSpan);
  assert.equal(outcomeSpan.parentSpanContext, undefined);
  assert.equal(
    outcomeSpan.spanContext().spanId,
    event.traceparent.split('-')[2],
  );
  assert.equal(outcomeSpan.links.length, 1);
  assert.equal(
    outcomeSpan.links[0].context.traceId,
    sessionContext.split('-')[1],
  );
  assert.equal(
    outcomeSpan.links[0].context.spanId,
    sessionContext.split('-')[2],
  );
  assert.deepEqual(outcomeSpan.attributes, {});
  Object.assign(process.env, {
    MOCK_WEBHOOK_ORIGIN: base,
    MOCK_WEBHOOK_KEY_ID: 'test-key',
    MOCK_WEBHOOK_SIGNING_SECRET: secret,
  });
  const apiDispatcher = new MockPaymentDispatcher(
    app.get(MockPaymentGatewayDatabase),
  );
  assert.equal(await apiDispatcher.dispatchDueOnce(), 0);
  const apiDelivery = await admin.query(
    'SELECT state,last_status FROM mock_payment.deliveries WHERE event_id=$1',
    [event.id],
  );
  assert.equal(apiDelivery.rows[0].state, 'PENDING');
  assert.equal(apiDelivery.rows[0].last_status, 503);
  const apiProducer = exporter
    .getFinishedSpans()
    .find((span) => span.name === 'mock-payment.webhook.dispatch');
  assert(apiProducer);
  assert.equal(
    apiProducer.parentSpanContext.spanId,
    event.traceparent.split('-')[2],
  );
  const apiReceive = exporter
    .getFinishedSpans()
    .find((span) => span.name === 'mock-payment.webhook.receive');
  assert(apiReceive);
  assert.equal(
    apiReceive.parentSpanContext.spanId,
    apiProducer.spanContext().spanId,
  );
  assert.equal(
    apiReceive.spanContext().traceId,
    apiProducer.spanContext().traceId,
  );
  assert.deepEqual(apiReceive.attributes, {});
  assert(
    exporter
      .getFinishedSpans()
      .some(
        (span) =>
          span.name === 'HTTP POST' &&
          span.attributes['http.response.status_code'] === 503 &&
          !span.parentSpanContext,
      ),
  );
  // A valid body signature cannot authenticate an independently forged trace header.
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = createWebhookSignature(
    Buffer.from(event.payload),
    timestamp,
    secret,
  );
  const traceSignature = createWebhookTraceSignature(
    event.traceparent,
    timestamp,
    signature,
    secret,
  );
  const callbackHeaders = {
    'content-type': 'application/json',
    'x-mock-key-id': 'test-key',
    'x-mock-timestamp': timestamp,
    'x-mock-signature': signature,
    'x-mock-trace-signature': traceSignature,
    traceparent: original,
  };
  const forged = await fetch(`${base}/api/v1/integrations/mock/webhooks`, {
    method: 'POST',
    headers: callbackHeaders,
    body: event.payload,
  });
  assert.equal(forged.status, 503);
  const receives = exporter
    .getFinishedSpans()
    .filter((span) => span.name === 'mock-payment.webhook.receive');
  assert.equal(receives.length, 2);
  assert.notEqual(receives[1].spanContext().traceId, original.split('-')[1]);
  assert.notEqual(
    receives[1].parentSpanContext?.spanId,
    event.traceparent.split('-')[2],
  );
  const tampered = await fetch(`${base}/api/v1/integrations/mock/webhooks`, {
    method: 'POST',
    headers: callbackHeaders,
    body: event.payload + ' ',
  });
  assert.equal(tampered.status, 403);
  assert.equal(
    exporter
      .getFinishedSpans()
      .filter((span) => span.name === 'mock-payment.webhook.receive').length,
    2,
  );
  await admin.query(
    'UPDATE mock_payment.deliveries SET next_attempt_at=clock_timestamp() WHERE event_id=$1',
    [event.id],
  );
  assert.notEqual(event.traceparent, original);
  const received = [];
  receiver = createServer((req, res) =>
    traceRequests(req, res, () => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        assert.equal(
          verifyWebhookSignature({
            rawBody: body,
            timestamp: req.headers['x-mock-timestamp'],
            keyId: req.headers['x-mock-key-id'],
            signature: req.headers['x-mock-signature'],
            keys: new Map([['test-key', secret]]),
          }),
          true,
        );
        assert.equal(
          verifyWebhookTraceSignature(
            req.headers.traceparent,
            req.headers['x-mock-timestamp'],
            req.headers['x-mock-signature'],
            req.headers['x-mock-trace-signature'],
            secret,
          ),
          true,
        );
        received.push({
          body,
          traceparent: req.headers.traceparent,
          tracestate: req.headers.tracestate,
          baggage: req.headers.baggage,
        });
        res.writeHead(received.length === 1 ? 503 : 204).end();
      });
    }),
  );
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  Object.assign(process.env, {
    MOCK_WEBHOOK_ORIGIN: `http://127.0.0.1:${receiver.address().port}`,
    MOCK_WEBHOOK_KEY_ID: 'test-key',
    MOCK_WEBHOOK_SIGNING_SECRET: secret,
  });
  const dispatcher = new MockPaymentDispatcher(
    app.get(MockPaymentGatewayDatabase),
  );
  assert.equal(await dispatcher.dispatchDueOnce(), 0);
  await admin.query(
    'UPDATE mock_payment.deliveries SET next_attempt_at=clock_timestamp() WHERE event_id=$1',
    [event.id],
  );
  assert.equal(await dispatcher.dispatchDueOnce(), 1);
  assert.equal(received.length, 2);
  for (const request of received) {
    assert.equal(request.body.toString('utf8'), event.payload);
    assert.equal(request.tracestate, undefined);
    assert.equal(request.baggage, undefined);
  }
  const spans = exporter.getFinishedSpans();
  const outcomeSpanId = event.traceparent.split('-')[2];
  const producers = spans
    .filter((span) => span.name === 'mock-payment.webhook.dispatch')
    .slice(1);
  assert.equal(producers.length, 2);
  for (let i = 0; i < producers.length; i++) {
    const producer = producers[i];
    assert.equal(producer.parentSpanContext.spanId, outcomeSpanId);
    assert.equal(
      producer.spanContext().traceId,
      event.traceparent.split('-')[1],
    );
    assert.equal(
      received[i].traceparent.split('-')[2],
      producer.spanContext().spanId,
    );
    assert(
      spans.some(
        (span) =>
          span.name === 'HTTP POST' &&
          !span.parentSpanContext &&
          span.spanContext().traceId !== producer.spanContext().traceId,
      ),
    );
    assert.deepEqual(producer.attributes, {});
  }
  await admin.query(
    'INSERT INTO mock_payment.events (id,transaction_id,payload) SELECT $1,transaction_id,payload FROM mock_payment.events WHERE id=$2',
    ['legacy-event', event.id],
  );
  await admin.query(
    "INSERT INTO mock_payment.deliveries (event_id) VALUES ('legacy-event')",
  );
  assert.equal(await dispatcher.dispatchDueOnce(), 1);
  assert.equal(received.length, 3);
  assert.equal(received[2].body.toString('utf8'), event.payload);
  assert.match(
    received[2].traceparent,
    /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/u,
  );
  console.log(
    'PASS: PostgreSQL 17.12 durable provider outcome, signed retries, and receiver trace ancestry',
  );
} finally {
  if (receiver) await new Promise((resolve) => receiver.close(resolve));
  if (app) await app.close();
  if (admin) await admin.end();
  if (started) docker('rm', '-f', name);
  await sdk.shutdown();
}
