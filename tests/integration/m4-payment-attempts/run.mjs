import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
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
const container = `mec-m4-attempts-${randomBytes(8).toString('hex')}`;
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
  quoteApp,
  orderApp,
  paymentApp;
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
  Object.assign(process.env, {
    APP_ENV: 'test',
    MERCHANT_DATABASE_URL: url('merchant_runtime', port),
    MOCK_RUNTIME_DATABASE_URL: url('mock_runtime', port),
    MOCK_SESSION_HMAC_SECRET: randomBytes(32).toString('hex'),
    MOCK_WORKER_SESSION_WRITE_TOKEN: randomBytes(32).toString('hex'),
    MOCK_WORKER_TRANSACTION_READ_TOKEN: randomBytes(32).toString('hex'),
    MOCK_HOSTED_ORIGIN: 'http://127.0.0.1:3333',
    MOCK_MERCHANT_ID: 'm4-test',
    JWT_SECRET: randomBytes(32).toString('hex'),
    JWT_ISSUER: 'm4-test',
    JWT_AUDIENCE: 'm4-test',
  });
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { CheckoutModule } =
    await import('../../../apps/merchant-api/dist/modules/checkout/checkout.module.js');
  const { OrderPlacementModule } =
    await import('../../../apps/merchant-api/dist/modules/orders/order-placement.module.js');
  const { PaymentAttemptsModule } =
    await import('../../../apps/merchant-api/dist/modules/payment-attempts/payment-attempts.module.js');
  const { MockPaymentGatewayService } =
    await import('../../../apps/merchant-api/dist/modules/mock-payment-gateway/mock-payment-gateway.service.js');
  const { signAccessToken } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-token.js');
  const category = randomUUID(),
    product = randomUUID(),
    sku = randomUUID();
  await admin.query(
    "INSERT INTO merchant.store_settings (locality,shipping_fee_vnd) VALUES ('TP.HCM',10)",
  );
  await admin.query(
    "INSERT INTO merchant.categories (id,name,status) VALUES ($1,'Category','ACTIVE')",
    [category],
  );
  await admin.query(
    "INSERT INTO merchant.products (id,category_id,name,description,status) VALUES ($1,$2,'Product','','ACTIVE')",
    [product, category],
  );
  await admin.query(
    "INSERT INTO merchant.skus (id,product_id,code,attributes,price_vnd,status) VALUES ($1,$2,'SKU-1','{}',100,'ACTIVE')",
    [sku, product],
  );
  await admin.query(
    'INSERT INTO merchant.inventory_balances (sku_id,physical,reserved) VALUES ($1,10,0)',
    [sku],
  );
  async function customer(index) {
    const account = randomUUID(),
      address = randomUUID(),
      cart = randomUUID();
    await admin.query(
      "INSERT INTO merchant.accounts (id,email_normalized,password_hash,display_name) VALUES ($1,$2,'synthetic','Synthetic')",
      [account, `payment${index}@example.invalid`],
    );
    await admin.query(
      "INSERT INTO merchant.account_roles (account_id,role_code) VALUES ($1,'CUSTOMER')",
      [account],
    );
    const session = (
      await admin.query(
        "INSERT INTO merchant.sessions (account_id,expires_at) VALUES ($1,clock_timestamp()+interval '1 day') RETURNING id",
        [account],
      )
    ).rows[0].id;
    await admin.query(
      "INSERT INTO merchant.addresses (id,account_id,recipient,phone,locality,detail) VALUES ($1,$2,'Synthetic','12345678','TP.HCM','Synthetic')",
      [address, account],
    );
    await admin.query(
      'INSERT INTO merchant.carts (id,account_id) VALUES ($1,$2)',
      [cart, account],
    );
    await admin.query(
      'INSERT INTO merchant.cart_lines (cart_id,sku_id,slot,quantity,observed_price_vnd) VALUES ($1,$2,1,1,100)',
      [cart, sku],
    );
    return { account, address, token: signAccessToken(account, session) };
  }
  const [owner, foreign] = await Promise.all([customer(1), customer(2)]);
  quoteApp = await NestFactory.create(CheckoutModule, { logger: false });
  await quoteApp.listen(0, '127.0.0.1');
  orderApp = await NestFactory.create(OrderPlacementModule, { logger: false });
  await orderApp.listen(0, '127.0.0.1');
  paymentApp = await NestFactory.create(PaymentAttemptsModule, {
    logger: false,
  });
  await paymentApp.listen(0, '127.0.0.1');
  const base = (app) =>
    `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
  async function request(path, who, body, key) {
    const response = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${who.token}`,
        ...(body
          ? { 'content-type': 'application/json', 'idempotency-key': key }
          : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return {
      status: response.status,
      body: await response.json(),
      cache: response.headers.get('cache-control'),
    };
  }
  const quote = await request(
    `${base(quoteApp)}/checkout/quotes`,
    owner,
    { cartVersion: '1', addressId: owner.address, addressVersion: '1' },
    randomUUID(),
  );
  assert.equal(quote.status, 201);
  const placed = await request(
    `${base(orderApp)}/orders`,
    owner,
    {
      quoteId: quote.body.id,
      quoteVersion: '1',
      confirmFingerprint: quote.body.fingerprint,
    },
    randomUUID(),
  );
  assert.equal(placed.status, 201);
  const path = `${base(paymentApp)}/orders/${placed.body.id}`;
  assert.equal((await request(`${path}/payment-status`, foreign)).status, 404);
  const key = randomUUID();
  const startedResults = await Promise.all(
    Array.from({ length: 4 }, () =>
      request(`${path}/payment-attempts`, owner, { expectedVersion: '1' }, key),
    ),
  );
  for (const result of startedResults) {
    assert.equal(result.status, 201);
    assert.equal(result.body.attempt.id, startedResults[0].body.attempt.id);
    assert.ok(
      typeof result.body.attempt.checkoutUrl === 'string' &&
        result.body.attempt.checkoutUrl ===
          startedResults[0].body.attempt.checkoutUrl,
    );
    assert.equal(result.body.paymentStatus, 'UNPAID');
    assert.equal(result.cache, 'no-store');
  }
  assert.equal(
    (
      await request(
        `${path}/payment-attempts`,
        owner,
        { expectedVersion: '2' },
        key,
      )
    ).body.code,
    'IDEMPOTENCY_CONFLICT',
  );
  const state = await admin.query(
    'SELECT id,idempotency_key,attempt_ref,provider_transaction_ref FROM merchant.payment_attempts',
  );
  assert.equal(state.rowCount, 1);
  assert.equal(
    (
      await admin.query(
        'SELECT count(*)::int AS n FROM mock_payment.transactions',
      )
    ).rows[0].n,
    1,
  );
  assert.equal(
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM merchant.operation_keys WHERE action='payment.startOwn' AND result_ref=$1",
        [state.rows[0].id],
      )
    ).rows[0].n,
    1,
  );
  const status = await request(`${path}/payment-status`, owner);
  assert.equal(status.body.attempt.id, startedResults[0].body.attempt.id);
  assert.ok(!('checkoutUrl' in status.body.attempt));
  assert.equal(
    (await admin.query('SELECT count(*)::int AS n FROM merchant.receipts'))
      .rows[0].n,
    0,
  );
  const currentVersion = async () =>
    (
      await admin.query(
        'SELECT version::text FROM merchant.orders WHERE id=$1',
        [placed.body.id],
      )
    ).rows[0].version;
  async function makeProviderPending(transactionId) {
    const changed = await admin.query(
      "UPDATE mock_payment.transactions SET state='PENDING' WHERE id=$1 AND state IN ('CREATED','PENDING') RETURNING state",
      [transactionId],
    );
    assert.deepEqual(changed.rows, [{ state: 'PENDING' }]);
  }
  await makeProviderPending(state.rows[0].provider_transaction_ref);
  const pendingBeforeDecline = await request(`${path}/payment-status`, owner);
  assert.equal(pendingBeforeDecline.body.attempt.status, 'PENDING');
  assert.equal(pendingBeforeDecline.body.paymentStatus, 'UNPAID');
  const blocked = await request(
    `${path}/payment-attempts`,
    owner,
    { expectedVersion: await currentVersion() },
    randomUUID(),
  );
  assert.equal(blocked.body.code, 'PAYMENT_PENDING');
  const hosted = new URL(startedResults[0].body.attempt.checkoutUrl);
  const hostedPath = `${base(paymentApp).replace('/api/v1', '')}${hosted.pathname}`;
  const originalDeadline = status.body.paymentDeadline;
  assert(Date.parse(originalDeadline) > Date.now());
  const decline = await fetch(hostedPath, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'DECLINE' }),
  });
  assert.equal(decline.status, 202);
  const declined = await request(`${path}/payment-status`, owner);
  assert.equal(declined.body.attempt.status, 'FAILED');
  assert.equal(declined.body.paymentStatus, 'UNPAID');
  assert.equal(declined.body.paymentDeadline, originalDeadline);
  assert.equal(
    (await admin.query('SELECT count(*)::int AS n FROM merchant.receipts'))
      .rows[0].n,
    0,
  );
  assert.equal(
    (
      await admin.query(
        'SELECT reserved FROM merchant.inventory_balances WHERE sku_id=$1',
        [sku],
      )
    ).rows[0].reserved,
    1,
  );
  const provider = paymentApp.get(MockPaymentGatewayService);
  const createSession = provider.createSession.bind(provider);
  const declineRetry = await request(
    `${path}/payment-attempts`,
    owner,
    { expectedVersion: await currentVersion() },
    randomUUID(),
  );
  assert.equal(declineRetry.status, 201);
  assert.equal(declineRetry.body.paymentDeadline, originalDeadline);
  console.log(
    'PASS PG-03 definitive decline preserves the original deadline and permits retry without a receipt',
  );
  const priorCheckout = new URL(declineRetry.body.attempt.checkoutUrl);
  const hostedCancel = await fetch(
    `${base(paymentApp).replace('/api/v1', '')}${priorCheckout.pathname}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'CANCEL' }),
    },
  );
  assert.equal(hostedCancel.status, 202);
  const cancelledAttempt = await request(`${path}/payment-status`, owner);
  assert.equal(cancelledAttempt.body.attempt.status, 'CANCELLED');
  assert.equal(cancelledAttempt.body.orderStatus, 'AWAITING_PAYMENT');
  assert.equal(cancelledAttempt.body.paymentStatus, 'UNPAID');
  assert.equal(cancelledAttempt.body.paymentDeadline, originalDeadline);
  assert.equal(
    (
      await admin.query(
        'SELECT reserved FROM merchant.inventory_balances WHERE sku_id=$1',
        [sku],
      )
    ).rows[0].reserved,
    1,
  );
  assert.equal(
    (await admin.query('SELECT count(*)::int AS n FROM merchant.receipts'))
      .rows[0].n,
    0,
  );
  const beforeCommitVersion = await currentVersion();
  const beforeCommitKey = randomUUID();
  provider.createSession = async () => {
    throw new Error('synthetic timeout before provider commit');
  };
  const missing = await request(
    `${path}/payment-attempts`,
    owner,
    { expectedVersion: beforeCommitVersion },
    beforeCommitKey,
  );
  assert.equal(missing.status, 201);
  assert.equal(missing.body.attempt.status, 'VERIFYING');
  assert.equal(missing.body.paymentStatus, 'UNPAID');
  assert.notEqual(missing.body.attempt.id, cancelledAttempt.body.attempt.id);
  assert.equal(missing.body.paymentDeadline, originalDeadline);
  console.log(
    'PASS PG-04 hosted cancel preserves the unpaid order and hold and permits a new attempt before deadline',
  );
  assert(!('checkoutUrl' in missing.body.attempt));
  const beforeCommit = (
    await admin.query(
      'SELECT attempt_ref,idempotency_key FROM merchant.payment_attempts WHERE id=$1',
      [missing.body.attempt.id],
    )
  ).rows[0];
  assert.equal(
    await provider.getTransactionByAttempt(beforeCommit.attempt_ref),
    null,
  );
  const lookup = await request(`${path}/payment-status`, owner);
  assert.equal(lookup.body.attempt.status, 'VERIFYING');
  assert.equal(lookup.body.attempt.id, missing.body.attempt.id);
  const newKey = await request(
    `${path}/payment-attempts`,
    owner,
    { expectedVersion: await currentVersion() },
    randomUUID(),
  );
  assert.equal(newKey.body.code, 'PAYMENT_PENDING');
  assert.equal(
    (
      await admin.query(
        'SELECT count(*)::int AS n FROM merchant.payment_attempts',
      )
    ).rows[0].n,
    3,
  );
  provider.createSession = createSession;
  const exactRetry = await request(
    `${path}/payment-attempts`,
    owner,
    { expectedVersion: beforeCommitVersion },
    beforeCommitKey,
  );
  assert.equal(exactRetry.status, 201);
  assert.equal(exactRetry.body.attempt.id, missing.body.attempt.id);
  const providerRows = await admin.query(
    'SELECT attempt_ref,idempotency_key FROM mock_payment.transactions WHERE order_ref=$1 AND attempt_ref=$2',
    [placed.body.id, beforeCommit.attempt_ref],
  );
  assert.deepEqual(providerRows.rows, [beforeCommit]);
  const recoveredCheckout = new URL(exactRetry.body.attempt.checkoutUrl);
  const recoveredDecline = await fetch(
    `${base(paymentApp).replace('/api/v1', '')}${recoveredCheckout.pathname}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'DECLINE' }),
    },
  );
  assert.equal(recoveredDecline.status, 202);
  const definitive = await request(`${path}/payment-status`, owner);
  assert.equal(definitive.body.attempt.status, 'FAILED');
  console.log(
    'PASS PG-29 create timeout NOT_FOUND retries only the same attempt reference and key',
  );
  provider.createSession = async (...args) => {
    await createSession(...args);
    throw new Error('synthetic lost response');
  };
  const secondVersion = await currentVersion(),
    secondKey = randomUUID();
  const paymentWarnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => paymentWarnings.push(message);
  const unknown = await request(
    `${path}/payment-attempts`,
    owner,
    { expectedVersion: secondVersion },
    secondKey,
  );
  assert.equal(unknown.body.attempt.status, 'VERIFYING');
  assert.ok(!('checkoutUrl' in unknown.body.attempt));
  const getTransaction = provider.getTransactionByAttempt;
  provider.getTransactionByAttempt = async () => {
    throw new Error('synthetic secret https://provider.invalid/private');
  };
  const responseLookup = await request(`${path}/payment-status`, owner);
  provider.getTransactionByAttempt = getTransaction;
  console.warn = originalWarn;
  assert.equal(responseLookup.body.attempt.status, 'VERIFYING');
  assert.equal(responseLookup.body.attempt.id, unknown.body.attempt.id);
  assert.equal(responseLookup.body.paymentStatus, 'UNPAID');
  assert.equal(responseLookup.body.paymentDeadline, originalDeadline);
  assert.deepEqual(
    paymentWarnings.map((message) => JSON.parse(message)),
    [
      {
        event: 'payment.outcome_unknown',
        orderId: placed.body.id,
        attemptId: unknown.body.attempt.id,
      },
    ],
  );
  const lostResponseAttempt = (
    await admin.query(
      'SELECT attempt_ref,idempotency_key FROM merchant.payment_attempts WHERE id=$1',
      [unknown.body.attempt.id],
    )
  ).rows[0];
  const providerIdentity = async () =>
    (
      await admin.query(
        'SELECT id,attempt_ref,idempotency_key FROM mock_payment.transactions WHERE order_ref=$1 AND attempt_ref=$2',
        [placed.body.id, lostResponseAttempt.attempt_ref],
      )
    ).rows;
  const afterLoss = await providerIdentity();
  assert.equal(afterLoss.length, 1);
  assert.equal(
    afterLoss[0].idempotency_key,
    lostResponseAttempt.idempotency_key,
  );
  const verifiedLookup = await request(`${path}/payment-status`, owner);
  assert.equal(verifiedLookup.status, 200);
  assert.equal(verifiedLookup.body.attempt.id, unknown.body.attempt.id);
  assert.equal(verifiedLookup.body.paymentStatus, 'UNPAID');
  const transactionAfterQuery = await provider.getTransactionByAttempt(
    lostResponseAttempt.attempt_ref,
  );
  assert.ok(transactionAfterQuery);
  assert.equal(transactionAfterQuery.transactionId, afterLoss[0].id);
  assert.equal(
    transactionAfterQuery.attemptRef,
    lostResponseAttempt.attempt_ref,
  );
  assert.deepEqual(await providerIdentity(), afterLoss);
  provider.createSession = createSession;
  const second = await request(
    `${path}/payment-attempts`,
    owner,
    { expectedVersion: secondVersion },
    secondKey,
  );
  assert.equal(second.body.attempt.id, unknown.body.attempt.id);
  const retryIdentity = (
    await admin.query(
      'SELECT attempt_ref,idempotency_key FROM merchant.payment_attempts WHERE id=$1',
      [unknown.body.attempt.id],
    )
  ).rows[0];
  assert.deepEqual(retryIdentity, lostResponseAttempt);
  assert.deepEqual(await providerIdentity(), afterLoss);
  assert.equal(second.status, 201);
  console.log(
    'PASS PG-06 persisted response loss retains ref/key/transaction identity and one transaction per ref',
  );
  assert.notEqual(second.body.attempt.id, startedResults[0].body.attempt.id);
  await makeProviderPending(afterLoss[0].id);
  const pendingBeforeCapture = await request(`${path}/payment-status`, owner);
  assert.equal(pendingBeforeCapture.body.attempt.id, second.body.attempt.id);
  assert.equal(pendingBeforeCapture.body.paymentStatus, 'UNPAID');
  assert.equal(
    (
      await request(
        `${path}/payment-attempts`,
        owner,
        { expectedVersion: await currentVersion() },
        randomUUID(),
      )
    ).body.code,
    'PAYMENT_PENDING',
  );
  const secondHosted = new URL(second.body.attempt.checkoutUrl);
  const paid = await fetch(
    `${base(paymentApp).replace('/api/v1', '')}${secondHosted.pathname}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'PAY' }),
    },
  );
  assert.equal(paid.status, 202);
  assert.equal(
    (await provider.getTransactionByAttempt(retryIdentity.attempt_ref)).state,
    'SUCCEEDED',
  );
  const verifying = await request(`${path}/payment-status`, owner);
  assert.equal(verifying.body.attempt.status, 'VERIFYING');
  assert.equal(verifying.body.paymentStatus, 'UNPAID');
  assert.equal(
    (await admin.query('SELECT count(*)::int AS n FROM merchant.receipts'))
      .rows[0].n,
    0,
  );
  const captureBlocked = await request(
    `${path}/payment-attempts`,
    owner,
    { expectedVersion: await currentVersion() },
    randomUUID(),
  );
  assert.equal(captureBlocked.body.code, 'PAYMENT_PENDING');
  console.log(
    'PASS PG-05: pending provider state blocks a new key, decline permits retry and capture waits for verified settlement',
  );
  console.log(
    'PASS M4 payment attempt replay, ownership, provider isolation and unpaid status',
  );
} finally {
  if (quoteApp) await quoteApp.close();
  if (orderApp) await orderApp.close();
  if (paymentApp) await paymentApp.close();
  if (admin) await admin.end();
  if (started) docker('rm', '-f', '-v', container);
}
