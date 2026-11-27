import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { JobsService } from '../../../apps/merchant-worker/dist/jobs.service.js';
import { MockPaymentDispatcher } from '../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-dispatcher.js';

const payload = '{"data":"synthetic-webhook-private-payload"}';
const requests = [];
const server = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk) => {
    body += chunk;
  });
  request.on('end', () => {
    requests.push({ url: request.url, body });
    if (request.url === '/internal/v1/orders/jobs/expiry')
      response.writeHead(204);
    else if (request.url === '/internal/v1/payments/jobs/reconcile')
      response.writeHead(503);
    else if (requests.filter(({ url }) => url === request.url).length === 1)
      response.writeHead(202);
    else response.writeHead(503);
    response.end();
  });
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
try {
  const origin = `http://127.0.0.1:${server.address().port}`;
  delete process.env.MERCHANT_DATABASE_URL;
  delete process.env.REDIS_URL;
  process.env.MERCHANT_API_INTERNAL_URL = origin;
  process.env.MERCHANT_ORDER_JOBS_TOKEN =
    'synthetic-worker-token-not-a-real-secret';
  process.env.MOCK_WEBHOOK_ORIGIN = origin;
  process.env.MOCK_WEBHOOK_KEY_ID = 'synthetic-key-id';
  process.env.MOCK_WEBHOOK_SIGNING_SECRET =
    'synthetic-signing-secret-not-a-real-secret';

  const worker = new JobsService();
  await worker.pollApiJob('/internal/v1/orders/jobs/expiry');
  await worker.pollApiJob('/internal/v1/payments/jobs/reconcile');
  const dispatcher = new MockPaymentDispatcher({ pool: undefined });
  const delivery = {
    event_id: 'synthetic-event',
    payload,
    lease_token: 'synthetic-lease',
    attempts: 2,
    traceparent: null,
  };
  assert.equal(await dispatcher.send(delivery), 202);
  assert.equal(await dispatcher.send(delivery), 503);
  assert.deepEqual(
    requests.map(({ url }) => url),
    [
      '/internal/v1/orders/jobs/expiry',
      '/internal/v1/payments/jobs/reconcile',
      '/api/v1/integrations/mock/webhooks',
      '/api/v1/integrations/mock/webhooks',
    ],
  );
  assert.equal(requests[2].body, payload);
  assert.equal(requests[3].body, payload);
} finally {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
