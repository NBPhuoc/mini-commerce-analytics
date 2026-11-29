import '../../../apps/merchant-api/node_modules/reflect-metadata/Reflect.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };
import pg from '../../../apps/merchant-api/node_modules/pg/lib/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const passwords = Object.fromEntries(
  [
    'postgres',
    'merchant_migrator',
    'merchant_runtime',
    'merchant_extractor',
    'mock_migrator',
    'mock_runtime',
  ].map((x) => [x, randomBytes(24).toString('hex')]),
);
const container = `mec-refund-${randomBytes(8).toString('hex')}`;
function docker(...args) {
  const result = spawnSync('docker', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: passwords.postgres },
  });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}
function run(file, env) {
  const result = spawnSync(process.execPath, [file], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) throw new Error(`${file} failed: ${result.stderr}`);
}
const url = (role, port) =>
  `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/postgres`;
let started = false,
  admin,
  app,
  receiver,
  database;
try {
  const image = pins.images.postgres;
  docker(
    'run',
    '-d',
    '--name',
    container,
    '--tmpfs',
    '/var/lib/postgresql/data',
    '-e',
    'POSTGRES_PASSWORD',
    '-p',
    '127.0.0.1::5432',
    `${image.repository}:${image.tag}@${image.digest}`,
  );
  started = true;
  const port = docker('port', container, '5432/tcp').split(':').at(-1);
  for (let i = 0; i < 60; i++) {
    admin = new pg.Client({ connectionString: url('postgres', port) });
    try {
      await admin.connect();
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  const env = {
    APP_ENV: 'test',
    BOOTSTRAP_ADMIN_DATABASE_URL: url('postgres', port),
    MERCHANT_MIGRATOR_PASSWORD: passwords.merchant_migrator,
    MERCHANT_RUNTIME_PASSWORD: passwords.merchant_runtime,
    MERCHANT_EXTRACTOR_PASSWORD: passwords.merchant_extractor,
    MOCK_MIGRATOR_PASSWORD: passwords.mock_migrator,
    MOCK_RUNTIME_PASSWORD: passwords.mock_runtime,
  };
  run('infra/postgres/oltp/bootstrap.mjs', env);
  run('scripts/migrate.mjs', {
    ...env,
    MERCHANT_MIGRATOR_DATABASE_URL: url('merchant_migrator', port),
    MOCK_MIGRATOR_DATABASE_URL: url('mock_migrator', port),
  });
  const writer = randomBytes(32).toString('hex'),
    reader = randomBytes(32).toString('hex'),
    secret = randomBytes(32).toString('hex');
  process.env.MOCK_RUNTIME_DATABASE_URL = url('mock_runtime', port);
  process.env.MOCK_WORKER_REFUND_WRITE_TOKEN = writer;
  process.env.MOCK_WORKER_REFUND_READ_TOKEN = reader;
  process.env.MOCK_MERCHANT_ID = 'mec-demo';
  process.env.MOCK_SESSION_HMAC_SECRET = randomBytes(32).toString('hex');
  process.env.MOCK_WORKER_SESSION_WRITE_TOKEN = randomBytes(32).toString('hex');
  process.env.MOCK_WORKER_TRANSACTION_READ_TOKEN =
    randomBytes(32).toString('hex');
  process.env.MOCK_HOSTED_ORIGIN = 'http://127.0.0.1:1';
  const { Module } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/common/index.js');
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { MockPaymentGatewayDatabase } =
    await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-gateway.database.js');
  const { ProviderRefundService } =
    await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/provider-refund.service.js');
  const { MockPaymentGatewayService } =
    await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-gateway.service.js');
  const { ProviderRefundController } =
    await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/provider-refund.controller.js');
  class TestModule {}
  Module({
    controllers: [ProviderRefundController],
    providers: [MockPaymentGatewayDatabase, ProviderRefundService],
  })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const service = app.get(ProviderRefundService);
  database = app.get(MockPaymentGatewayDatabase);
  async function capture(merchant = 'mec-demo') {
    const tx = randomUUID(),
      receipt = randomUUID();
    await admin.query(
      `INSERT INTO mock_payment.transactions (id,merchant_id,order_ref,attempt_ref,idempotency_key,request_hash,amount_vnd,currency,expires_at,return_destination,state) VALUES ($1,$2,$3,$4,$5,$6,220000,'VND',now()+interval '1 hour','PAYMENT_RESULT','SUCCEEDED')`,
      [tx, merchant, randomUUID(), randomUUID(), randomUUID(), 'a'.repeat(64)],
    );
    await admin.query(
      "INSERT INTO mock_payment.receipts (id,transaction_id,amount_vnd,currency,provider_event_at) VALUES ($1,$2,220000,'VND',now())",
      [receipt, tx],
    );
    return { tx, receipt };
  }
  const captured = await capture();
  const foreign = await capture('foreign');
  const gateway = new MockPaymentGatewayService(database);
  assert.equal(
    (await gateway.getTransaction(captured.tx, 'mec-demo')).transactionId,
    captured.tx,
  );
  assert.equal(await gateway.getTransaction(captured.tx, 'foreign'), null);
  assert.equal(await gateway.getTransaction(foreign.tx, 'mec-demo'), null);
  const payload = {
    merchantRefundRef: randomUUID(),
    receiptId: captured.receipt,
    amount: '220000',
    currency: 'VND',
  };
  const key = randomUUID();
  const request = (body, token = writer, idempotencyKey = key) =>
    fetch(`${base}/internal/v1/mock-payment/refunds`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify(body),
    });
  assert.equal((await request(payload, reader)).status, 401);
  for (const invalid of [
    { ...payload, amount: '219999' },
    { ...payload, amount: '220001' },
    { ...payload, receiptId: foreign.receipt },
  ]) {
    assert.equal((await request(invalid, writer, randomUUID())).status, 400);
    const movement = await admin.query(
      `SELECT
        (SELECT count(*)::int FROM mock_payment.refunds) AS provider_refunds,
        (SELECT count(*)::int FROM mock_payment.events) AS provider_events,
        (SELECT count(*)::int FROM merchant.refund_obligations) AS obligations,
        (SELECT count(*)::int FROM merchant.refund_attempts) AS attempts,
        (SELECT count(*)::int FROM merchant.confirmed_refunds) AS confirmations,
        (SELECT count(*)::int FROM merchant.change_journal WHERE entity='refund') AS journal`,
    );
    assert.deepEqual(movement.rows[0], {
      provider_refunds: 0,
      provider_events: 0,
      obligations: 0,
      attempts: 0,
      confirmations: 0,
      journal: 0,
    });
  }
  assert.equal((await request({ ...payload, amount: 220000 })).status, 400);
  const responses = await Promise.all(
    Array.from({ length: 8 }, () => request(payload)),
  );
  for (const response of responses) assert.equal(response.status, 202);
  const refunds = await Promise.all(responses.map((x) => x.json()));
  for (const refund of refunds) assert.deepEqual(refund, refunds[0]);
  const result = refunds[0];
  assert.equal(result.state, 'SUCCEEDED');
  assert.equal(
    (await request({ ...payload, merchantRefundRef: randomUUID() })).status,
    409,
  );
  assert.equal(
    (
      await request(
        { ...payload, merchantRefundRef: randomUUID() },
        writer,
        randomUUID(),
      )
    ).status,
    409,
  );
  const get = (path, token = reader) =>
    fetch(`${base}/internal/v1/mock-payment/refunds/${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
  assert.equal((await get(result.refundId, writer)).status, 401);
  assert.deepEqual(await (await get(result.refundId)).json(), result);
  assert.deepEqual(
    await (await get(`by-ref/${payload.merchantRefundRef}`)).json(),
    result,
  );
  assert.equal((await get(randomUUID())).status, 404);
  assert.equal(await service.getRefund(result.refundId, 'foreign'), null);
  assert.equal(
    (await service.getRefundEvidence(result.refundId, 'mec-demo'))
      .transactionId,
    captured.tx,
  );
  const events = await admin.query(
    'SELECT e.payload,d.state FROM mock_payment.events e JOIN mock_payment.deliveries d ON d.event_id=e.id WHERE e.transaction_id=$1',
    [captured.tx],
  );
  assert.equal(events.rowCount, 1);
  assert.equal(events.rows[0].state, 'PENDING');
  assert.equal(JSON.parse(events.rows[0].payload).refundId, result.refundId);
  let received;
  receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    received = { raw, headers: req.headers };
    res.writeHead(202).end();
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  process.env.MOCK_WEBHOOK_ORIGIN = `http://127.0.0.1:${receiver.address().port}`;
  process.env.MOCK_WEBHOOK_KEY_ID = 'test-key';
  process.env.MOCK_WEBHOOK_SIGNING_SECRET = secret;
  const { MockPaymentDispatcher } =
    await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-dispatcher.js');
  const dispatcher = new MockPaymentDispatcher(database);
  await dispatcher.dispatchDueOnce();
  assert.equal(received.raw.toString(), events.rows[0].payload);
  assert.equal(
    received.headers['x-mock-signature'],
    'v1=' +
      createHmac('sha256', secret)
        .update(`${received.headers['x-mock-timestamp']}.`)
        .update(received.raw)
        .digest('hex'),
  );
  assert.equal(
    (
      await admin.query(
        'SELECT state FROM mock_payment.deliveries WHERE event_id=$1',
        [JSON.parse(events.rows[0].payload).eventId],
      )
    ).rows[0].state,
    'DELIVERED',
  );
  class PendingRefunds extends ProviderRefundService {
    initialState() {
      return 'PENDING';
    }
  }
  const pendingService = new PendingRefunds(database);
  const another = await capture();
  const pendingInput = {
    ...payload,
    receiptId: another.receipt,
    merchantRefundRef: randomUUID(),
  };
  const pending = await pendingService.requestFullRefund(
    pendingInput,
    randomUUID(),
    'mec-demo',
  );
  assert.equal(pending.state, 'PENDING');
  await assert.rejects(() =>
    pendingService.requestFullRefund(
      { ...pendingInput, merchantRefundRef: randomUUID() },
      randomUUID(),
      'mec-demo',
    ),
  );
  assert.equal(
    (
      await pendingService.resolvePending(
        pending.refundId,
        'mec-demo',
        'FAILED',
      )
    ).state,
    'FAILED',
  );
  const retry = await service.requestFullRefund(
    { ...pendingInput, merchantRefundRef: randomUUID() },
    randomUUID(),
    'mec-demo',
  );
  assert.equal(retry.state, 'SUCCEEDED');
  assert.equal(
    (await pendingService.getRefund(pending.refundId, 'mec-demo')).state,
    'FAILED',
  );
  console.log(
    'PASS provider refunds: isolated PostgreSQL, scoped HTTP, full amount, replay/races, evidence, signed outbox, pending/failure/retry',
  );
} finally {
  await app?.close();
  await admin?.end();
  if (receiver) await new Promise((resolve) => receiver.close(resolve));
  if (started) docker('rm', '-f', '-v', container);
}
