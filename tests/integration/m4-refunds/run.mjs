import '../../../apps/merchant-api/node_modules/reflect-metadata/Reflect.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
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
const container = `mec-merchant-refunds-${randomBytes(8).toString('hex')}`;
function docker(...args) {
  const r = spawnSync('docker', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: passwords.postgres },
  });
  if (r.status !== 0) throw new Error(`docker ${args[0]} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function run(file, env) {
  const r = spawnSync(process.execPath, [file], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (r.status !== 0) throw new Error(`${file}: ${r.stderr}`);
}
const url = (role, port) =>
  `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/postgres`;
let started = false,
  admin,
  pool,
  database,
  app,
  relay;
try {
  const image = pins.images.postgres;
  docker(
    'run',
    '-d',
    '--name',
    container,
    '-e',
    'POSTGRES_PASSWORD',
    '-p',
    '127.0.0.1::5432',
    '--tmpfs',
    '/var/lib/postgresql/data',
    `${image.repository}:${image.tag}@${image.digest}`,
    '-c',
    'track_commit_timestamp=on',
  );
  started = true;
  const port = docker('port', container, '5432/tcp').split(':').at(-1);
  let ready = false;
  for (let i = 0; i < 60; i++) {
    admin = new pg.Client({ connectionString: url('postgres', port) });
    try {
      await admin.connect();
      ready = true;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  if (!ready)
    throw new Error(
      `PostgreSQL did not become ready: ${docker('logs', container)}`,
    );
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
  process.env.MOCK_RUNTIME_DATABASE_URL = url('mock_runtime', port);
  process.env.MOCK_WORKER_REFUND_WRITE_TOKEN = randomBytes(32).toString('hex');
  process.env.MOCK_WORKER_REFUND_READ_TOKEN = randomBytes(32).toString('hex');
  process.env.MOCK_MERCHANT_ID = 'mec-demo';
  pool = new pg.Pool({ connectionString: url('merchant_runtime', port) });
  const { MockPaymentGatewayDatabase } =
    await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-gateway.database.js');
  const { ProviderRefundService } =
    await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/provider-refund.service.js');
  const { CaptureService } =
    await import('../../../apps/merchant-api/dist/modules/settlement/capture.service.js');
  const { RefundsService, RefundsController } =
    await import('../../../apps/merchant-api/dist/modules/refunds/refunds.module.js');
  database = new MockPaymentGatewayDatabase();
  class ResponseLossProvider extends ProviderRefundService {
    loseResponse = false;
    requests = [];
    lookups = [];
    evidenceQueries = [];
    authorizations = [];
    authorizeWorker(header, scope) {
      const authorized = super.authorizeWorker(header, scope);
      this.authorizations.push({ scope, authorized });
      return authorized;
    }
    async requestFullRefund(input, key, merchantId) {
      this.requests.push({ input, key, merchantId });
      const result = await super.requestFullRefund(input, key, merchantId);
      if (this.loseResponse) {
        this.loseResponse = false;
        throw new Error('Synthetic response loss after provider commit');
      }
      return result;
    }
    async getRefundByRef(ref, merchantId) {
      const result = await super.getRefundByRef(ref, merchantId);
      this.lookups.push({ ref, merchantId, refundId: result?.refundId });
      return result;
    }
    async getRefundEvidence(refundId, merchantId) {
      const result = await super.getRefundEvidence(refundId, merchantId);
      this.evidenceQueries.push({ refundId, merchantId });
      return result;
    }
  }
  const provider = new ResponseLossProvider(database),
    service = new RefundsService(pool, provider),
    capture = new CaptureService(pool, 'mec-demo');
  async function actor(role) {
    const accountId = randomUUID();
    await admin.query(
      "INSERT INTO merchant.accounts(id,email_normalized,password_hash,display_name) VALUES ($1,$2,'synthetic','Synthetic')",
      [accountId, `${accountId}@example.invalid`],
    );
    await admin.query(
      'INSERT INTO merchant.account_roles(account_id,role_code) VALUES ($1,$2)',
      [accountId, role],
    );
    const sessionId = (
      await admin.query(
        "INSERT INTO merchant.sessions(account_id,expires_at) VALUES ($1,now()+interval '1 day') RETURNING id",
        [accountId],
      )
    ).rows[0].id;
    return { accountId, sessionId, roles: [role] };
  }
  const administrator = await actor('ADMIN'),
    rivalAdministrator = await actor('ADMIN'),
    operator = await actor('OPERATOR');
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.JWT_ISSUER = 'refund-test';
  process.env.JWT_AUDIENCE = 'refund-test';
  const { Module } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/common/index.js');
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { IdentityAccess } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-access.service.js');
  const { MERCHANT_POOL } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-db.js');
  const { signAccessToken } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-token.js');
  const { SettlementModule } =
    await import('../../../apps/merchant-api/dist/modules/settlement/settlement.module.js');
  const { MockPaymentGatewayService } =
    await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-gateway.service.js');
  const { MockPaymentDispatcher } =
    await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-dispatcher.js');
  const webhookControllers = Reflect.getMetadata(
    'controllers',
    SettlementModule,
  );
  class TestModule {}
  Module({
    controllers: [RefundsController, ...webhookControllers],
    providers: [
      IdentityAccess,
      { provide: MERCHANT_POOL, useValue: pool },
      { provide: RefundsService, useValue: service },
      { provide: CaptureService, useValue: capture },
      { provide: ProviderRefundService, useValue: provider },
      {
        provide: MockPaymentGatewayService,
        useValue: new MockPaymentGatewayService(database),
      },
    ],
  })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false, rawBody: true });
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl(),
    adminToken = signAccessToken(
      administrator.accountId,
      administrator.sessionId,
    ),
    operatorToken = signAccessToken(operator.accountId, operator.sessionId);
  assert.equal((await fetch(`${base}/api/v1/admin/refunds`)).status, 401);
  assert.equal(
    (
      await fetch(`${base}/api/v1/admin/refunds`, {
        headers: { authorization: `Bearer ${operatorToken}` },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${base}/api/v1/admin/refunds`, {
        headers: { authorization: `Bearer ${adminToken}` },
      })
    ).status,
    200,
  );
  const address = randomUUID(),
    cart = randomUUID();
  await admin.query(
    "INSERT INTO merchant.addresses(id,account_id,recipient,phone,locality,detail) VALUES ($1,$2,'Synthetic','12345678','Local','Synthetic')",
    [address, administrator.accountId],
  );
  await admin.query(
    'INSERT INTO merchant.carts(id,account_id) VALUES ($1,$2)',
    [cart, administrator.accountId],
  );
  async function fixture() {
    const quote = randomUUID(),
      order = randomUUID(),
      attempt = randomUUID(),
      tx = randomUUID(),
      receipt = randomUUID();
    await admin.query(
      "INSERT INTO merchant.checkout_quotes(id,account_id,cart_id,cart_version,address_id,address_version,settings_version,recipient,phone,locality,address_detail,lines,subtotal_vnd,shipping_fee_vnd,total_vnd,fingerprint,issued_at,expires_at) SELECT $1,$2,$3,1,$4,1,1,'Synthetic','12345678','Local','Synthetic','[{}]',100,0,100,$5,t,t+interval '10 minutes' FROM (SELECT clock_timestamp() t) c",
      [quote, administrator.accountId, cart, address, 'a'.repeat(64)],
    );
    await admin.query(
      "INSERT INTO merchant.orders(id,code,account_id,quote_id,recipient,phone,locality,address_detail,subtotal_vnd,shipping_fee_vnd,total_vnd,created_at,updated_at,payment_deadline) SELECT $1,$2,$3,$4,'Synthetic','12345678','Local','Synthetic',100,0,100,t,t,t+interval '15 minutes' FROM (SELECT clock_timestamp()-interval '20 minutes' t) c",
      [order, randomUUID(), administrator.accountId, quote],
    );
    const obligation = (
      await admin.query(
        'INSERT INTO merchant.payment_obligations(order_id,amount_vnd) VALUES ($1,100) RETURNING id',
        [order],
      )
    ).rows[0].id;
    await admin.query(
      'INSERT INTO merchant.payment_attempts(obligation_id,attempt_ref,idempotency_key,provider_transaction_ref) VALUES ($1,$2,$3,$4)',
      [obligation, attempt, randomUUID(), tx],
    );
    await admin.query(
      "INSERT INTO mock_payment.transactions(id,merchant_id,order_ref,attempt_ref,idempotency_key,request_hash,amount_vnd,currency,expires_at,return_destination,state) VALUES ($1,'mec-demo',$2,$3,$4,$5,100,'VND',now()+interval '1 hour','PAYMENT_RESULT','SUCCEEDED')",
      [tx, order, attempt, randomUUID(), 'a'.repeat(64)],
    );
    await admin.query(
      "INSERT INTO mock_payment.receipts(id,transaction_id,amount_vnd,currency,provider_event_at) VALUES ($1,$2,100,'VND',now())",
      [receipt, tx],
    );
    const result = await capture.accept(
      {
        merchantId: 'mec-demo',
        orderRef: order,
        attemptRef: attempt,
        transactionId: tx,
        receiptId: receipt,
        amount: '100',
        currency: 'VND',
        providerEventAt: new Date().toISOString(),
      },
      { kind: 'QUERY' },
    );
    assert.equal(result.disposition, 'LATE');
    const refund = (
      await admin.query(
        'SELECT id FROM merchant.refund_obligations WHERE receipt_id=$1',
        [result.receiptId],
      )
    ).rows[0].id;
    return { refund, order, tx, receipt, merchantReceipt: result.receiptId };
  }
  // Hold the same order row used by the command lock hierarchy until both
  // distinct operations are waiting, rather than relying on request timing.
  async function raceCommands(target, refundService, action, commandBody) {
    const barrier = new pg.Client({ connectionString: url('postgres', port) });
    await barrier.connect();
    let operations;
    try {
      await barrier.query('BEGIN');
      await barrier.query(
        'SELECT id FROM merchant.orders WHERE id=$1 FOR UPDATE',
        [target.order],
      );
      operations = Promise.allSettled(
        [administrator, rivalAdministrator].map((actor) =>
          refundService.command(
            actor,
            target.refund,
            randomUUID(),
            action,
            commandBody,
          ),
        ),
      );
      const deadline = Date.now() + 10000;
      for (;;) {
        const waiting = await admin.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT id FROM merchant.orders WHERE id=%FOR UPDATE'",
        );
        if (waiting.rows[0].n >= 2) break;
        if (Date.now() >= deadline)
          throw new Error(
            'Refund commands did not reach the order lock barrier',
          );
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      await barrier.query('ROLLBACK');
      await barrier.end();
    }
    return operations;
  }
  async function assertConfirmedIdentity(target, result) {
    const state = await admin.query(
      `SELECT
        (SELECT count(*)::int FROM merchant.refund_obligations WHERE receipt_id=$2) AS obligations,
        (SELECT count(*)::int FROM merchant.refund_attempts WHERE refund_id=$1 AND status IN ('CREATED','PENDING','VERIFYING')) AS unresolved,
        c.amount_vnd::text AS amount, c.attempt_id, c.provider_refund_ref,
        a.attempt_ref, a.provider_ref, f.receipt_id, r.provider_receipt_ref,
        pr.receipt_id AS provider_receipt, pr.merchant_refund_ref,
        pr.amount_vnd::text AS provider_amount, pr.state AS provider_state,
        pt.id AS provider_transaction
       FROM merchant.confirmed_refunds c
       JOIN merchant.refund_obligations f ON f.id=c.refund_id
       JOIN merchant.receipts r ON r.id=f.receipt_id
       JOIN merchant.refund_attempts a ON a.id=c.attempt_id
       JOIN mock_payment.refunds pr ON pr.id::text=c.provider_refund_ref
       JOIN mock_payment.receipts mr ON mr.id=pr.receipt_id
       JOIN mock_payment.transactions pt ON pt.id=mr.transaction_id
       WHERE c.refund_id=$1`,
      [target.refund, target.merchantReceipt],
    );
    assert.equal(state.rowCount, 1);
    assert.deepEqual(state.rows[0], {
      obligations: 1,
      unresolved: 0,
      amount: '100',
      attempt_id: result.attemptId,
      provider_refund_ref: state.rows[0].provider_ref,
      attempt_ref: state.rows[0].merchant_refund_ref,
      provider_ref: state.rows[0].provider_ref,
      receipt_id: target.merchantReceipt,
      provider_receipt_ref: target.receipt,
      provider_receipt: target.receipt,
      merchant_refund_ref: state.rows[0].merchant_refund_ref,
      provider_amount: '100',
      provider_state: 'SUCCEEDED',
      provider_transaction: target.tx,
    });
    assert.ok(state.rows[0].provider_ref);
    assert.ok(state.rows[0].attempt_ref);
    assert.equal(
      (
        await admin.query(
          "SELECT count(*)::int AS n FROM merchant.change_journal WHERE entity='refund' AND entity_key=(SELECT id::text FROM merchant.confirmed_refunds WHERE refund_id=$1)",
          [target.refund],
        )
      ).rows[0].n,
      1,
    );
  }
  function raceWinner(results) {
    const winners = results.filter((result) => result.status === 'fulfilled');
    const losers = results.filter((result) => result.status === 'rejected');
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(losers[0].reason.getStatus(), 409);
    return winners[0].value;
  }
  // PG-18: the adapter loses only the response after the provider transaction
  // and its outbox event have committed; the merchant must query that identity.
  const lost = await fixture();
  provider.loseResponse = true;
  const lostKey = randomUUID();
  const lostResponse = await fetch(
    `${base}/api/v1/admin/refunds/${lost.refund}/actions/approve`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminToken}`,
        'content-type': 'application/json',
        'idempotency-key': lostKey,
      },
      body: JSON.stringify({
        expectedVersion: '1',
        reason: 'Synthetic response loss',
      }),
    },
  );
  assert.equal(lostResponse.status, 200);
  const lostResult = await lostResponse.json();
  const committed = await admin.query(
    `SELECT a.id AS attempt_id,a.attempt_ref,a.idempotency_key,a.status AS attempt_status,
       f.status AS obligation_status,p.id AS provider_ref,p.merchant_refund_ref,
       p.idempotency_key AS provider_key,p.receipt_id,p.amount_vnd::text,p.state,
       e.id AS event_id,e.payload,d.state AS delivery_state,
       (SELECT count(*)::int FROM merchant.confirmed_refunds WHERE refund_id=f.id) AS confirmations
     FROM merchant.refund_obligations f
     JOIN merchant.refund_attempts a ON a.refund_id=f.id
     JOIN mock_payment.refunds p ON p.merchant_refund_ref=a.attempt_ref::text
     JOIN mock_payment.events e ON e.transaction_id=$2
     JOIN mock_payment.deliveries d ON d.event_id=e.id
     WHERE f.id=$1`,
    [lost.refund, lost.tx],
  );
  assert.equal(committed.rowCount, 1);
  const original = committed.rows[0];
  assert.equal(original.attempt_id, lostResult.attemptId);
  assert.equal(original.attempt_status, 'VERIFYING');
  assert.equal(original.obligation_status, 'VERIFYING');
  assert.equal(original.confirmations, 0);
  assert.equal(original.state, 'SUCCEEDED');
  assert.equal(original.amount_vnd, '100');
  assert.equal(original.receipt_id, lost.receipt);
  assert.equal(original.attempt_ref, original.merchant_refund_ref);
  assert.equal(original.idempotency_key, original.provider_key);
  assert.equal(original.delivery_state, 'PENDING');
  assert.deepEqual(provider.requests, [
    {
      input: {
        merchantRefundRef: original.attempt_ref,
        receiptId: lost.receipt,
        amount: '100',
        currency: 'VND',
      },
      key: original.idempotency_key,
      merchantId: 'mec-demo',
    },
  ]);
  provider.lookups = [];
  provider.evidenceQueries = [];
  provider.authorizations = [];
  await service.recover(lostResult.attemptId);
  assert.deepEqual(provider.authorizations, [
    { scope: 'payment.refund.read', authorized: true },
  ]);
  assert.deepEqual(provider.lookups, [
    {
      ref: original.attempt_ref,
      merchantId: 'mec-demo',
      refundId: original.provider_ref,
    },
  ]);
  assert.deepEqual(provider.evidenceQueries, [
    {
      refundId: original.provider_ref,
      merchantId: 'mec-demo',
    },
  ]);
  assert.equal(provider.requests.length, 1);
  await assertConfirmedIdentity(lost, lostResult);

  // Forward the real signed callback to the mounted verifier, but lose its
  // first successful acknowledgement so the dispatcher redelivers the event.
  process.env.MOCK_WEBHOOK_KEY_ID = 'pg18-test';
  process.env.MOCK_WEBHOOK_SIGNING_SECRET = randomBytes(32).toString('hex');
  const callbackPath = '/api/v1/integrations/mock/webhooks';
  const deliveries = [];
  relay = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== callbackPath) {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 65_536) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks, bytes);
      const { eventId } = JSON.parse(raw.toString('utf8'));
      if (eventId !== original.event_id) {
        res.writeHead(404).end();
        return;
      }
      const headers = Object.fromEntries(
        [
          'content-type',
          'x-mock-key-id',
          'x-mock-timestamp',
          'x-mock-signature',
        ]
          .map((name) => [name, req.headers[name]])
          .filter(([, value]) => typeof value === 'string'),
      );
      const response = await fetch(base + callbackPath, {
        method: 'POST',
        headers,
        body: raw,
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      deliveries.push({
        eventId,
        digest: createHash('sha256').update(raw).digest('hex'),
        status: response.status,
      });
      res
        .writeHead(
          deliveries.length === 1 && response.status === 204
            ? 503
            : response.status,
        )
        .end();
    } catch {
      res.writeHead(500).end();
    }
  });
  await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));
  process.env.MOCK_WEBHOOK_ORIGIN = `http://127.0.0.1:${relay.address().port}`;
  const unsigned = await fetch(base + callbackPath, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: original.payload,
  });
  assert.equal(unsigned.status, 403);
  const dispatcher = new MockPaymentDispatcher(database);
  assert.equal(await dispatcher.dispatchDueOnce(), 0);
  const failedDelivery = await admin.query(
    'SELECT state,attempts,last_status FROM mock_payment.deliveries WHERE event_id=$1',
    [original.event_id],
  );
  assert.deepEqual(failedDelivery.rows[0], {
    state: 'PENDING',
    attempts: 1,
    last_status: 503,
  });
  await assertConfirmedIdentity(lost, lostResult);
  // Accelerate only this observed retry, without modifying its event.
  await admin.query(
    "UPDATE mock_payment.deliveries SET next_attempt_at=clock_timestamp() WHERE event_id=$1 AND state='PENDING'",
    [original.event_id],
  );
  assert.equal(await dispatcher.dispatchDueOnce(), 1);
  assert.deepEqual(deliveries, [
    {
      eventId: original.event_id,
      digest: createHash('sha256').update(original.payload).digest('hex'),
      status: 204,
    },
    {
      eventId: original.event_id,
      digest: createHash('sha256').update(original.payload).digest('hex'),
      status: 204,
    },
  ]);
  const delivered = await admin.query(
    `SELECT d.state,d.attempts,d.last_status,
       (SELECT count(*)::int FROM mock_payment.refunds WHERE receipt_id=$2) AS refunds,
       (SELECT count(*)::int FROM mock_payment.events WHERE transaction_id=$3) AS events,
       (SELECT count(*)::int FROM merchant.refund_attempts WHERE refund_id=$4) AS attempts_merchant
     FROM mock_payment.deliveries d WHERE d.event_id=$1`,
    [original.event_id, lost.receipt, lost.tx, lost.refund],
  );
  assert.deepEqual(delivered.rows[0], {
    state: 'DELIVERED',
    attempts: 2,
    last_status: 204,
    refunds: 1,
    events: 1,
    attempts_merchant: 1,
  });
  await assertConfirmedIdentity(lost, lostResult);
  console.log(
    'PASS PG-18: post-commit response loss, authenticated recovery and signed callback redelivery',
  );
  const first = await fixture(),
    key = randomUUID(),
    body = { expectedVersion: '1', reason: 'Approved synthetic refund' };
  const otherReceipt = await fixture();
  for (const invalid of [
    { amount: '99' },
    { amount: '101' },
    { receiptId: otherReceipt.receipt },
  ]) {
    const rejected = await fetch(
      `${base}/api/v1/admin/refunds/${first.refund}/actions/approve`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminToken}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({ ...body, ...invalid }),
      },
    );
    assert.equal(rejected.status, 400);
    const movement = await admin.query(
      `SELECT f.status,
        (SELECT count(*)::int FROM merchant.refund_attempts WHERE refund_id=f.id) AS attempts,
        (SELECT count(*)::int FROM merchant.confirmed_refunds WHERE refund_id=f.id) AS confirmations,
        (SELECT count(*)::int FROM mock_payment.refunds WHERE receipt_id IN ($2,$3)) AS provider_refunds,
        (SELECT count(*)::int FROM merchant.change_journal WHERE entity='refund') AS journal
       FROM merchant.refund_obligations f WHERE f.id=$1`,
      [first.refund, first.receipt, otherReceipt.receipt],
    );
    assert.deepEqual(movement.rows[0], {
      status: 'REQUIRED',
      attempts: 0,
      confirmations: 0,
      provider_refunds: 0,
      journal: 1,
    });
  }
  await assert.rejects(
    () => service.list(operator),
    (e) => e.getStatus() === 403,
  );
  await assert.rejects(
    () =>
      service.command(operator, first.refund, randomUUID(), 'approve', body),
    (e) => e.getStatus() === 403,
  );
  const request = () =>
    fetch(`${base}/api/v1/admin/refunds/${first.refund}/actions/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminToken}`,
        'content-type': 'application/json',
        'idempotency-key': key,
      },
      body: JSON.stringify(body),
    });
  const [response, one] = await Promise.all([
    request(),
    service.command(administrator, first.refund, key, 'approve', body),
  ]);
  assert.equal(response.status, 200);
  const two = await response.json();
  assert.deepEqual(one, two);
  await assert.rejects(
    () =>
      service.command(administrator, first.refund, key, 'approve', {
        ...body,
        reason: 'Different',
      }),
    (e) => e.getStatus() === 409,
  );
  const rows = await admin.query(
    'SELECT f.status,p.status AS payment_status,(SELECT count(*)::int FROM merchant.confirmed_refunds c WHERE c.refund_id=f.id) AS confirmations,(SELECT count(*)::int FROM merchant.refund_attempts a WHERE a.refund_id=f.id) AS attempts FROM merchant.refund_obligations f JOIN merchant.receipts r ON r.id=f.receipt_id JOIN merchant.payment_obligations p ON p.id=r.obligation_id WHERE f.id=$1',
    [first.refund],
  );
  assert.deepEqual(rows.rows[0], {
    status: 'CONFIRMED',
    payment_status: 'UNPAID',
    confirmations: 1,
    attempts: 1,
  });
  const a = (
    await admin.query(
      'SELECT attempt_ref,provider_ref FROM merchant.refund_attempts WHERE id=$1',
      [one.attemptId],
    )
  ).rows[0];
  const evidence = await provider.getRefundEvidence(a.provider_ref, 'mec-demo');
  await service.acceptVerifiedEvidence(evidence);
  await assert.rejects(
    () => service.acceptVerifiedEvidence({ ...evidence, amount: '99' }),
    (e) => e.getStatus() === 400,
  );
  assert.equal(
    (
      await admin.query(
        "SELECT count(*)::int n FROM merchant.change_journal WHERE entity='refund'",
      )
    ).rows[0].n,
    2,
  );
  const approvalRace = await fixture();
  const approved = raceWinner(
    await raceCommands(approvalRace, service, 'approve', body),
  );
  await assertConfirmedIdentity(approvalRace, approved);
  const second = await fixture();
  const readToken = process.env.MOCK_WORKER_REFUND_READ_TOKEN;
  delete process.env.MOCK_WORKER_REFUND_READ_TOKEN;
  const pending = await service.command(
    administrator,
    second.refund,
    randomUUID(),
    'approve',
    body,
  );
  assert.equal(
    (
      await admin.query(
        'SELECT status FROM merchant.refund_obligations WHERE id=$1',
        [second.refund],
      )
    ).rows[0].status,
    'VERIFYING',
  );
  const pendingVersion = (
    await admin.query(
      'SELECT version::text FROM merchant.refund_obligations WHERE id=$1',
      [second.refund],
    )
  ).rows[0].version;
  const blocked = await raceCommands(second, service, 'retry', {
    expectedVersion: pendingVersion,
    reason: 'Retry',
  });
  for (const result of blocked) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.getStatus(), 409);
  }
  const pendingMovement = await admin.query(
    `SELECT
      (SELECT count(*)::int FROM merchant.refund_obligations WHERE receipt_id=$2) AS obligations,
      (SELECT count(*)::int FROM merchant.refund_attempts WHERE refund_id=$1) AS attempts,
      (SELECT count(*)::int FROM merchant.refund_attempts WHERE refund_id=$1 AND status IN ('CREATED','PENDING','VERIFYING')) AS unresolved,
      (SELECT count(*)::int FROM merchant.confirmed_refunds WHERE refund_id=$1) AS confirmations`,
    [second.refund, second.merchantReceipt],
  );
  assert.deepEqual(pendingMovement.rows[0], {
    obligations: 1,
    attempts: 1,
    unresolved: 1,
    confirmations: 0,
  });
  process.env.MOCK_WORKER_REFUND_READ_TOKEN = readToken;
  await service.recover(pending.attemptId);
  assert.equal(
    (
      await admin.query(
        'SELECT count(*)::int n FROM merchant.refund_attempts WHERE refund_id=$1',
        [second.refund],
      )
    ).rows[0].n,
    1,
  );
  class FaultProvider extends ProviderRefundService {
    state = 'FAILED';
    initialState() {
      return this.state;
    }
  }
  const faultProvider = new FaultProvider(database),
    retryService = new RefundsService(pool, faultProvider),
    third = await fixture();
  await retryService.command(
    administrator,
    third.refund,
    randomUUID(),
    'approve',
    body,
  );
  const failed = (
    await admin.query(
      `SELECT status,version::text,amount_vnd::text,
        (SELECT count(*)::int FROM merchant.confirmed_refunds WHERE refund_id=$1) AS confirmations
       FROM merchant.refund_obligations WHERE id=$1`,
      [third.refund],
    )
  ).rows[0];
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.amount_vnd, '100');
  assert.equal(failed.confirmations, 0);
  faultProvider.state = 'SUCCEEDED';
  const retriedResult = raceWinner(
    await raceCommands(third, retryService, 'retry', {
      expectedVersion: failed.version,
      reason: 'Retry after verified failure',
    }),
  );
  await assertConfirmedIdentity(third, retriedResult);
  const { version: confirmedVersion, ...retried } = (
    await admin.query(
      'SELECT f.status,f.version::text,(SELECT count(*)::int FROM merchant.refund_attempts a WHERE a.refund_id=f.id) AS attempts,(SELECT count(*)::int FROM merchant.confirmed_refunds c WHERE c.refund_id=f.id) AS confirmations FROM merchant.refund_obligations f WHERE f.id=$1',
      [third.refund],
    )
  ).rows[0];
  assert.deepEqual(retried, {
    status: 'CONFIRMED',
    attempts: 2,
    confirmations: 1,
  });
  await assert.rejects(
    () =>
      retryService.command(administrator, third.refund, randomUUID(), 'retry', {
        expectedVersion: confirmedVersion,
        reason: 'Fixture rejects retry after full confirmation',
      }),
    (error) => error.getStatus() === 409,
  );
  await assertConfirmedIdentity(third, retriedResult);
  const fourth = await fixture();
  faultProvider.state = 'PENDING';
  const processing = await retryService.command(
    administrator,
    fourth.refund,
    randomUUID(),
    'approve',
    body,
  );
  const beforeEvidence = await admin.query(
    `SELECT f.status AS obligation, a.status AS attempt, a.provider_ref,
       p.state AS provider_status,
       (SELECT count(*)::int FROM merchant.confirmed_refunds WHERE refund_id=f.id) AS confirmations
      FROM merchant.refund_obligations f JOIN merchant.refund_attempts a ON a.refund_id=f.id
      JOIN mock_payment.refunds p ON p.id::text=a.provider_ref WHERE f.id=$1`,
    [fourth.refund],
  );
  assert.equal(beforeEvidence.rowCount, 1);
  const { provider_ref: pendingRef, ...pendingState } = beforeEvidence.rows[0];
  assert.deepEqual(pendingState, {
    obligation: 'PROCESSING',
    attempt: 'PENDING',
    provider_status: 'PENDING',
    confirmations: 0,
  });
  const confirmed = await faultProvider.resolvePending(
    pendingRef,
    'mec-demo',
    'SUCCEEDED',
  );
  assert.equal(confirmed.state, 'SUCCEEDED');
  await retryService.recover(processing.attemptId);
  await retryService.recover(processing.attemptId);
  await assertConfirmedIdentity(fourth, processing);
  console.log(
    'PASS PG-17/19: pending and definitive failure precede verified full confirmation',
  );
  console.log(
    'PASS merchant refunds: authorization, replay/race, query-confirmed full refund, conflict, unknown blocks retry',
  );
} finally {
  if (relay) await new Promise((resolve) => relay.close(resolve));
  await app?.close();
  await pool?.end();
  await database?.onApplicationShutdown();
  await admin?.end();
  if (started) docker('rm', '-f', container);
}
