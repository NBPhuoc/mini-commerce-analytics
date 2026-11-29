import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };
import pg from '../../../apps/merchant-api/node_modules/pg/lib/index.js';
import { verifyAmbiguousNotification } from './notification.mjs';
import { verifyWorkerOtlp } from './worker-otlp.mjs';

const sdkRequire = createRequire(
  new URL(
    '../../../apps/merchant-api/node_modules/@opentelemetry/sdk-node/package.json',
    import.meta.url,
  ),
);
const { NodeSDK } = sdkRequire('@opentelemetry/sdk-node');
const sdkDependencyRequire = createRequire(
  realpathSync(sdkRequire.resolve('@opentelemetry/sdk-node')),
);
const { InMemorySpanExporter, SimpleSpanProcessor } = sdkDependencyRequire(
  '@opentelemetry/sdk-trace-base',
);
const exporter = new InMemorySpanExporter();
const sdk = new NodeSDK({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
sdk.start();
const traceId = '1234567890abcdef1234567890abcdef';
const incomingParent = '1234567890abcdef';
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
const fixtureId = randomBytes(12).toString('hex');
const container = 'mec-m3-placement-' + fixtureId;
const redisName = 'mec-m3-redis-' + fixtureId;
const redisLabel = 'com.mec.ax03-run';
let redisContainer;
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
function fixtureRedis(...args) {
  assert.match(redisContainer, /^[a-f0-9]{64}$/u);
  assert.equal(
    docker(
      'inspect',
      '--type',
      'container',
      '--format',
      '{{index .Config.Labels "com.mec.ax03-run"}}',
      redisContainer,
    ),
    fixtureId,
  );
  return args[0] === 'rm'
    ? docker('rm', '-f', '-v', redisContainer)
    : docker(args[0], redisContainer, ...args.slice(1));
}
async function waitRedis() {
  for (let i = 0; i < 20; i++) {
    try {
      if (fixtureRedis('exec', 'redis-cli', 'PING') === 'PONG') return;
    } catch {
      // The owned fixture is still starting.
    }
    await delay(150);
  }
  assert.fail('Fixture Redis did not start');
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
  cartApp;
try {
  const listener = createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const redisPort = String(listener.address().port);
  await new Promise((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  const redisImage = pins.images.redis;
  redisContainer = docker(
    'run',
    '-d',
    '--name',
    redisName,
    '--label',
    redisLabel + '=' + fixtureId,
    '--tmpfs',
    '/data',
    '-p',
    '127.0.0.1:' + redisPort + ':6379',
    `${redisImage.repository}:${redisImage.tag}@${redisImage.digest}`,
  );
  await waitRedis();
  assert.equal(fixtureRedis('port', '6379/tcp').split(':').at(-1), redisPort);
  const lostKey = 'mec:ax03:volatile-marker';
  assert.equal(
    fixtureRedis('exec', 'redis-cli', 'SET', lostKey, 'pending'),
    'OK',
  );
  fixtureRedis('stop');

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
  process.env.APP_ENV = 'test';
  process.env.MERCHANT_DATABASE_URL = url('merchant_runtime', port);
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.JWT_ISSUER = 'm3-placement';
  process.env.JWT_AUDIENCE = 'm3-placement';
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { CartModule } =
    await import('../../../apps/merchant-api/dist/modules/cart/cart.module.js');
  const { CheckoutModule } =
    await import('../../../apps/merchant-api/dist/modules/checkout/checkout.module.js');
  const { OrderPlacementModule } =
    await import('../../../apps/merchant-api/dist/modules/orders/order-placement.module.js');
  const { traceRequests } =
    await import('../../../apps/merchant-api/dist/telemetry.js');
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
    'INSERT INTO merchant.inventory_balances (sku_id,physical,reserved) VALUES ($1,1,0)',
    [sku],
  );
  async function customer(index) {
    const account = randomUUID(),
      address = randomUUID(),
      cart = randomUUID();
    await admin.query(
      "INSERT INTO merchant.accounts (id,email_normalized,password_hash,display_name) VALUES ($1,$2,'synthetic','Synthetic')",
      [account, `placement${index}@example.invalid`],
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
    return {
      account,
      address,
      cart,
      session,
      token: signAccessToken(account, session),
    };
  }
  const customers = await Promise.all([customer(1), customer(2)]);
  quoteApp = await NestFactory.create(CheckoutModule, { logger: false });
  await quoteApp.listen(0, '127.0.0.1');
  orderApp = await NestFactory.create(OrderPlacementModule, { logger: false });
  orderApp.use(traceRequests);
  await orderApp.listen(0, '127.0.0.1');
  cartApp = await NestFactory.create(CartModule, { logger: false });
  await cartApp.listen(0, '127.0.0.1');
  const cartUrl = `http://127.0.0.1:${cartApp.getHttpServer().address().port}/api/v1/cart`;
  async function putCartLine(customer, skuId, body) {
    const response = await fetch(`${cartUrl}/lines/${skuId}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${customer.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  const quoteUrl = `http://127.0.0.1:${quoteApp.getHttpServer().address().port}/api/v1/checkout/quotes`;
  const orderUrl = `http://127.0.0.1:${orderApp.getHttpServer().address().port}/api/v1/orders`;
  async function request(url, customer, body, key) {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: {
        traceparent: `00-${traceId}-${incomingParent}-01`,
        tracestate: 'test=private',
        baggage: 'private=synthetic-secret',
        authorization: `Bearer ${customer.token}`,
        ...(body
          ? { 'content-type': 'application/json', 'idempotency-key': key }
          : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  }
  const quotes = await Promise.all(
    customers.map((c) =>
      request(
        quoteUrl,
        c,
        {
          cartVersion: '1',
          addressId: c.address,
          addressVersion: '1',
          orderNote: 'synthetic note',
        },
        randomUUID(),
      ),
    ),
  );
  for (const quote of quotes)
    assert.equal(quote.status, 201, JSON.stringify(quote.body));
  const keys = [randomUUID(), randomUUID()];
  const bodies = quotes.map(({ body }) => ({
    quoteId: body.id,
    quoteVersion: '1',
    confirmFingerprint: body.fingerprint,
  }));
  const unsupported = await request(
    orderUrl,
    customers[0],
    { ...bodies[0], paymentMethod: 'COD' },
    randomUUID(),
  );
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.body.code, 'INVALID_INPUT');
  const rejected = await admin.query(
    `SELECT (SELECT count(*)::int FROM merchant.orders) AS orders,
       (SELECT count(*)::int FROM merchant.reservations) AS reservations,
       (SELECT count(*)::int FROM merchant.stock_movements) AS movements,
       (SELECT count(*)::int FROM merchant.payment_obligations) AS obligations,
       (SELECT count(*)::int FROM mock_payment.transactions) AS provider_transactions`,
  );
  assert.deepEqual(rejected.rows[0], {
    orders: 0,
    reservations: 0,
    movements: 0,
    obligations: 0,
    provider_transactions: 0,
  });
  const results = await Promise.all(
    customers.map((c, i) => request(orderUrl, c, bodies[i], keys[i])),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  const winner = results.findIndex((r) => r.status === 201),
    loser = 1 - winner;
  const created = results[winner].body;
  assert.equal(created.total, '110');
  assert.equal(created.orderNote, 'synthetic note');
  assert.equal(created.status, 'AWAITING_PAYMENT');
  assert.equal(
    Date.parse(created.paymentDeadline) - Date.parse(created.createdAt),
    900000,
  );
  const replay = await request(
    orderUrl,
    customers[winner],
    { ...bodies[winner], paymentMethod: 'ONLINE_MOCK' },
    keys[winner],
  );
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, created);
  const lookup = await request(
    `${orderUrl}/operations/${keys[winner]}`,
    customers[winner],
  );
  assert.deepEqual(lookup.body, { status: 'COMPLETED', order: created });
  assert.equal(
    (await request(`${orderUrl}/operations/${keys[winner]}`, customers[loser]))
      .status,
    404,
  );
  const conflict = await request(
    orderUrl,
    customers[winner],
    { ...bodies[winner], confirmFingerprint: '0'.repeat(64) },
    keys[winner],
  );
  assert.equal(conflict.body.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(
    (await request(orderUrl, customers[loser], bodies[loser], keys[loser])).body
      .code,
    results[loser].body.code,
  );
  const state = await admin.query(
    `SELECT (SELECT reserved FROM merchant.inventory_balances WHERE sku_id=$1) AS reserved,
    (SELECT count(*)::int FROM merchant.orders) AS orders, (SELECT count(*)::int FROM merchant.reservations) AS reservations,
    (SELECT count(*)::int FROM merchant.stock_movements) AS movements, (SELECT count(*)::int FROM merchant.payment_obligations) AS obligations,
    (SELECT count(*)::int FROM merchant.business_events WHERE event_type='OrderPlaced') AS events,
    (SELECT count(*)::int FROM merchant.business_event_deliveries) AS deliveries,
    (SELECT count(*)::int FROM merchant.cart_lines WHERE cart_id=$2) AS winner_lines,
    (SELECT count(*)::int FROM merchant.cart_lines WHERE cart_id=$3) AS loser_lines`,
    [sku, customers[winner].cart, customers[loser].cart],
  );
  assert.deepEqual(state.rows[0], {
    reserved: 1,
    orders: 1,
    reservations: 1,
    movements: 1,
    obligations: 1,
    events: 1,
    deliveries: 1,
    winner_lines: 0,
    loser_lines: 1,
  });
  const acceptedCustomer = customers[winner];
  const acceptedAddress = await admin.query(
    'SELECT recipient, phone, locality, detail FROM merchant.addresses WHERE id=$1',
    [acceptedCustomer.address],
  );
  await admin.query(
    "UPDATE merchant.skus SET code='SKU-1-EDITED', price_vnd=777, version=version+1 WHERE id=$1",
    [sku],
  );
  await admin.query(
    "UPDATE merchant.products SET name='Edited product after acceptance', version=version+1 WHERE id=$1",
    [product],
  );
  await admin.query(
    "UPDATE merchant.addresses SET recipient='Edited after acceptance', detail='Edited detail' WHERE id=$1",
    [acceptedCustomer.address],
  );
  const acceptedSnapshot = await admin.query(
    `SELECT o.recipient, o.phone, o.locality, o.address_detail,
            l.sku_code, l.product_name, l.unit_price_vnd::text AS unit_price,
            l.line_total_vnd::text AS line_total
     FROM merchant.orders o
     JOIN merchant.order_lines l ON l.order_id=o.id
     WHERE o.id=$1 AND l.sku_id=$2`,
    [created.id, sku],
  );
  assert.deepEqual(acceptedSnapshot.rows[0], {
    recipient: acceptedAddress.rows[0].recipient,
    phone: acceptedAddress.rows[0].phone,
    locality: acceptedAddress.rows[0].locality,
    address_detail: acceptedAddress.rows[0].detail,
    sku_code: 'SKU-1',
    product_name: 'Product',
    unit_price: '100',
    line_total: '100',
  });
  const acceptedApiSnapshot = await request(
    `${orderUrl}/operations/${keys[winner]}`,
    acceptedCustomer,
  );
  assert.equal(acceptedApiSnapshot.status, 200);
  assert.deepEqual(acceptedApiSnapshot.body.order.address, created.address);
  assert.deepEqual(acceptedApiSnapshot.body.order.lines, created.lines);

  const shortageSkus = [randomUUID(), randomUUID()];
  for (const [index, id] of shortageSkus.entries()) {
    await admin.query(
      "INSERT INTO merchant.skus (id,product_id,code,attributes,price_vnd,status) VALUES ($1,$2,$3,$4::jsonb,100,'ACTIVE')",
      [
        id,
        product,
        `FR06E-${index}`,
        JSON.stringify({ variant: `fr06e-${index}` }),
      ],
    );
    await admin.query(
      'INSERT INTO merchant.inventory_balances (sku_id,physical,reserved) VALUES ($1,2,0)',
      [id],
    );
  }
  const shortageCustomer = await customer(5);
  await admin.query('DELETE FROM merchant.cart_lines WHERE cart_id=$1', [
    shortageCustomer.cart,
  ]);
  for (const [index, id] of shortageSkus.entries()) {
    await admin.query(
      'INSERT INTO merchant.cart_lines (cart_id,sku_id,slot,quantity,observed_price_vnd) VALUES ($1,$2,$3,1,100)',
      [shortageCustomer.cart, id, index + 1],
    );
  }
  const shortageQuote = await request(
    quoteUrl,
    shortageCustomer,
    {
      cartVersion: '1',
      addressId: shortageCustomer.address,
      addressVersion: '1',
      orderNote: 'FR-06.E shortage',
    },
    randomUUID(),
  );
  assert.equal(shortageQuote.body.lines.length, 2);
  assert.equal(shortageQuote.status, 201, JSON.stringify(shortageQuote.body));
  await admin.query(
    'UPDATE merchant.inventory_balances SET physical=0 WHERE sku_id=$1',
    [shortageSkus[1]],
  );
  const shortageKey = randomUUID();
  const shortagePlacement = await request(
    orderUrl,
    shortageCustomer,
    {
      quoteId: shortageQuote.body.id,
      quoteVersion: '1',
      confirmFingerprint: shortageQuote.body.fingerprint,
    },
    shortageKey,
  );
  assert.equal(shortagePlacement.status, 409);
  assert.equal(shortagePlacement.body.code, 'OUT_OF_STOCK');
  const shortageState = await admin.query(
    `SELECT
       (SELECT count(*)::int FROM merchant.orders WHERE account_id=$1) AS orders,
       (SELECT count(*)::int FROM merchant.reservations r JOIN merchant.order_lines l ON l.id=r.order_line_id JOIN merchant.orders o ON o.id=l.order_id WHERE o.account_id=$1) AS reservations,
       (SELECT count(*)::int FROM merchant.stock_movements WHERE sku_id=ANY($2::uuid[])) AS movements,
       (SELECT count(*)::int FROM merchant.payment_obligations po JOIN merchant.orders o ON o.id=po.order_id WHERE o.account_id=$1) AS obligations,
       (SELECT count(*)::int FROM merchant.operation_keys WHERE actor_id=$1 AND action='checkout.place' AND key=$3 AND outcome='SUCCESS') AS successful_operations,
       (SELECT sum(reserved)::int FROM merchant.inventory_balances WHERE sku_id=ANY($2::uuid[])) AS reserved`,
    [shortageCustomer.account, shortageSkus, shortageKey],
  );
  assert.deepEqual(shortageState.rows[0], {
    orders: 0,
    reservations: 0,
    movements: 0,
    obligations: 0,
    successful_operations: 0,
    reserved: 0,
  });
  const remainingCartLines = await admin.query(
    'SELECT sku_id, quantity FROM merchant.cart_lines WHERE cart_id=$1 ORDER BY slot',
    [shortageCustomer.cart],
  );
  assert.deepEqual(remainingCartLines.rows, [
    { sku_id: shortageSkus[0], quantity: 1 },
    { sku_id: shortageSkus[1], quantity: 1 },
  ]);

  const journal = await admin.query(
    'SELECT entity FROM merchant.change_journal WHERE revision=(SELECT max(revision) FROM merchant.change_journal) ORDER BY entity',
  );
  assert.deepEqual(
    journal.rows.map((r) => r.entity),
    ['inventory_balance', 'order', 'order_line', 'stock_movement'],
  );
  const saved = await admin.query(
    "SELECT result_body FROM merchant.operation_keys WHERE actor_id=$1 AND action='checkout.place' AND key=$2",
    [customers[winner].account, keys[winner]],
  );
  const deadlineMatch = await admin.query(
    'SELECT r.expires_at = o.payment_deadline AS matches FROM merchant.reservations r JOIN merchant.order_lines l ON l.id=r.order_line_id JOIN merchant.orders o ON o.id=l.order_id',
  );
  assert.equal(deadlineMatch.rows[0].matches, true);
  assert.equal(saved.rows[0].result_body, null);
  assert.equal(
    docker('inspect', '--format', '{{.State.Running}}', redisContainer),
    'false',
  );
  await verifyAmbiguousNotification(admin, created.id, {
    redisUrl: 'redis://127.0.0.1:' + redisPort,
    async restartRedis() {
      fixtureRedis('start');
      await waitRedis();
      assert.equal(
        fixtureRedis('port', '6379/tcp').split(':').at(-1),
        redisPort,
      );
      assert.equal(fixtureRedis('exec', 'redis-cli', 'GET', lostKey), '');
    },
  });
  const traceRow = await admin.query(
    "SELECT traceparent, payload FROM merchant.business_events WHERE event_type='OrderPlaced' AND order_id=$1",
    [created.id],
  );
  const persisted = traceRow.rows[0].traceparent;
  assert.match(persisted, new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
  assert.deepEqual(traceRow.rows[0].payload, {});
  const consumerSpans = exporter
    .getFinishedSpans()
    .filter((span) => span.name === 'OrderPlaced notification');
  assert.equal(consumerSpans.length, 2);
  for (const span of consumerSpans) {
    assert.equal(span.spanContext().traceId, traceId);
    assert.equal(span.parentSpanContext?.spanId, persisted.slice(36, 52));
    assert.deepEqual(span.attributes, {});
  }
  const apiSpan = exporter
    .getFinishedSpans()
    .find((span) => span.spanContext().spanId === persisted.slice(36, 52));
  assert.equal(apiSpan?.parentSpanContext?.spanId, incomingParent);
  assert.equal(apiSpan?.spanContext().traceId, traceId);
  console.log(
    'PASS OrderPlaced trace: API parent persisted and consumed by PostgreSQL fallback and BullMQ',
  );
  await verifyWorkerOtlp(admin, created.id, {
    databaseUrl: url('merchant_runtime', port),
    traceparent: persisted,
  });
  // A fixture-only server error after stock and audit writes forces a real
  // transaction rollback; the sequence survives rollback to fault only once.
  const retrySkus = [randomUUID(), randomUUID()].sort();
  for (const [index, id] of retrySkus.entries()) {
    await admin.query(
      "INSERT INTO merchant.skus (id,product_id,code,attributes,price_vnd,status) VALUES ($1,$2,$3,$4::jsonb,100,'ACTIVE')",
      [
        id,
        product,
        `AX01-${index}`,
        JSON.stringify({ variant: `ax01-${index}` }),
      ],
    );
    await admin.query(
      'INSERT INTO merchant.inventory_balances (sku_id,physical,reserved) VALUES ($1,2,0)',
      [id],
    );
  }
  const retryCustomer = await customer(3);
  await admin.query('DELETE FROM merchant.cart_lines WHERE cart_id=$1', [
    retryCustomer.cart,
  ]);
  for (const [index, id] of [...retrySkus].reverse().entries()) {
    await admin.query(
      'INSERT INTO merchant.cart_lines (cart_id,sku_id,slot,quantity,observed_price_vnd) VALUES ($1,$2,$3,1,100)',
      [retryCustomer.cart, id, index + 1],
    );
  }
  const retryQuote = await request(
    quoteUrl,
    retryCustomer,
    {
      cartVersion: '1',
      addressId: retryCustomer.address,
      addressVersion: '1',
      orderNote: 'retry fixture',
    },
    randomUUID(),
  );
  assert.equal(retryQuote.status, 201, JSON.stringify(retryQuote.body));
  await admin.query(`
    CREATE SEQUENCE public.ax01_fault;
    CREATE TABLE public.ax01_lock_order (id bigint GENERATED ALWAYS AS IDENTITY, sku_id uuid);
    CREATE FUNCTION public.ax01_record_order() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN
      INSERT INTO public.ax01_lock_order (sku_id) VALUES (NEW.sku_id);
      RETURN NEW;
    END $$;
    CREATE TRIGGER ax01_record_order BEFORE UPDATE ON merchant.inventory_balances
      FOR EACH ROW EXECUTE FUNCTION public.ax01_record_order();
    CREATE FUNCTION public.ax01_fail_once() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN
      IF nextval('public.ax01_fault') = 1 THEN
        RAISE EXCEPTION 'synthetic serialization failure' USING ERRCODE = '40001';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER ax01_fail_once BEFORE INSERT ON merchant.business_events
      FOR EACH ROW EXECUTE FUNCTION public.ax01_fail_once();
  `);
  const retryKey = randomUUID();
  const retryBody = {
    quoteId: retryQuote.body.id,
    quoteVersion: '1',
    confirmFingerprint: retryQuote.body.fingerprint,
  };
  const deadlocks = async () =>
    (
      await admin.query(
        'SELECT deadlocks::int AS count FROM pg_stat_database WHERE datname=current_database()',
      )
    ).rows[0].count;
  const beforeDeadlocks = await deadlocks();
  const blocker = new pg.Client({ connectionString: url('postgres', port) });
  const stockLock =
    'SELECT sku_id FROM merchant.inventory_balances WHERE sku_id=$1 FOR UPDATE';
  const [firstSku, secondSku] = retrySkus;
  let placement;
  await blocker.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query("SET LOCAL deadlock_timeout='8s'");
    const blockerPid = (await blocker.query('SELECT pg_backend_pid() AS pid'))
      .rows[0].pid;
    await blocker.query(stockLock, [secondSku]);
    placement = request(orderUrl, retryCustomer, retryBody, retryKey);
    let waiting = false;
    for (let i = 0; i < 40; i++) {
      const result = await admin.query(
        `SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE usename='merchant_runtime' AND $1=ANY(pg_blocking_pids(pid))
      ) AS blocked`,
        [blockerPid],
      );
      waiting = result.rows[0].blocked;
      if (waiting) break;
      await delay(50);
    }
    assert(waiting, 'checkout did not reach the second SKU lock');
    await assert.rejects(
      admin.query(stockLock + ' NOWAIT', [firstSku]),
      { code: '55P03' },
      'checkout must acquire the first UUID before waiting on the second',
    );
    // Blocker waits on the first row while checkout waits on the second.
    await blocker.query(stockLock, [firstSku]);
  } finally {
    try {
      await blocker.query('ROLLBACK');
    } finally {
      await blocker.end();
    }
  }
  const retried = await placement;
  for (let i = 0; i < 20 && (await deadlocks()) === beforeDeadlocks; i++)
    await delay(100);
  assert.equal(await deadlocks(), beforeDeadlocks + 1);
  assert.equal(retried.status, 201, JSON.stringify(retried.body));
  const retryReplay = await request(
    orderUrl,
    retryCustomer,
    retryBody,
    retryKey,
  );
  assert.equal(retryReplay.status, 200);
  assert.deepEqual(retryReplay.body, retried.body);
  assert.equal(
    (await admin.query('SELECT last_value::int AS n FROM public.ax01_fault'))
      .rows[0].n,
    2,
  );
  assert.deepEqual(
    (
      await admin.query('SELECT sku_id FROM public.ax01_lock_order ORDER BY id')
    ).rows.map((row) => row.sku_id),
    retrySkus,
  );
  const retryState = await admin.query(
    `
    SELECT
      (SELECT count(*)::int FROM merchant.orders WHERE account_id=$1) AS orders,
      (SELECT count(*)::int FROM merchant.reservations r JOIN merchant.order_lines l ON l.id=r.order_line_id WHERE l.order_id=$2) AS reservations,
      (SELECT count(*)::int FROM merchant.stock_movements WHERE sku_id=ANY($3::uuid[]) AND effect_type='RESERVE') AS movements,
      (SELECT count(*)::int FROM merchant.audit_events WHERE entity_id=$2 AND action='checkout.place') AS audits,
      (SELECT count(*)::int FROM merchant.business_events WHERE order_id=$2 AND event_type='OrderPlaced') AS events,
      (SELECT count(*)::int FROM merchant.business_event_deliveries d JOIN merchant.business_events e ON e.id=d.event_id WHERE e.order_id=$2) AS deliveries,
      (SELECT count(*)::int FROM merchant.operation_keys WHERE actor_id=$1 AND action='checkout.place' AND key=$4 AND outcome='SUCCESS') AS outcomes,
      (SELECT sum(reserved)::int FROM merchant.inventory_balances WHERE sku_id=ANY($3::uuid[])) AS reserved
  `,
    [retryCustomer.account, retried.body.id, retrySkus, retryKey],
  );
  assert.deepEqual(retryState.rows[0], {
    orders: 1,
    reservations: 2,
    movements: 2,
    audits: 1,
    events: 1,
    deliveries: 1,
    outcomes: 1,
    reserved: 2,
  });
  await admin.query(`
    DROP TRIGGER ax01_fail_once ON merchant.business_events;
    DROP TRIGGER ax01_record_order ON merchant.inventory_balances;
    DROP FUNCTION public.ax01_fail_once();
    DROP FUNCTION public.ax01_record_order();
    DROP TABLE public.ax01_lock_order;
    DROP SEQUENCE public.ax01_fault;
  `);
  const raceSku = randomUUID();
  await admin.query(
    "INSERT INTO merchant.skus (id,product_id,code,attributes,price_vnd,status) VALUES ($1,$2,'T48-RACE',$3::jsonb,100,'ACTIVE')",
    [raceSku, product, JSON.stringify({ variant: 't48-race' })],
  );
  await admin.query(
    'INSERT INTO merchant.inventory_balances (sku_id,physical,reserved) VALUES ($1,5,0)',
    [raceSku],
  );
  const raceCustomer = await customer(4);
  await admin.query('DELETE FROM merchant.cart_lines WHERE cart_id=$1', [
    raceCustomer.cart,
  ]);
  await admin.query(
    'INSERT INTO merchant.cart_lines (cart_id,sku_id,slot,quantity,observed_price_vnd) VALUES ($1,$2,1,1,100)',
    [raceCustomer.cart, raceSku],
  );
  const raceQuote = await request(
    quoteUrl,
    raceCustomer,
    {
      cartVersion: '1',
      addressId: raceCustomer.address,
      addressVersion: '1',
      orderNote: 'T48 serialized cart write',
    },
    randomUUID(),
  );
  assert.equal(raceQuote.status, 201, JSON.stringify(raceQuote.body));
  const raceOrderBody = {
    quoteId: raceQuote.body.id,
    quoteVersion: '1',
    confirmFingerprint: raceQuote.body.fingerprint,
  };
  const raceKey = randomUUID();
  const raceBlocker = new pg.Client({
    connectionString: url('postgres', port),
  });
  await raceBlocker.connect();
  let racePlacement;
  let raceCartWrite;
  try {
    await raceBlocker.query('BEGIN');
    await raceBlocker.query(
      'SELECT id FROM merchant.accounts WHERE id=$1 FOR UPDATE',
      [raceCustomer.account],
    );
    const blockerPid = (
      await raceBlocker.query('SELECT pg_backend_pid() AS pid')
    ).rows[0].pid;
    racePlacement = request(orderUrl, raceCustomer, raceOrderBody, raceKey);
    let checkoutWaiting = false;
    for (let i = 0; i < 40; i++) {
      checkoutWaiting = (
        await admin.query(
          `SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE usename='merchant_runtime' AND $1=ANY(pg_blocking_pids(pid))
          ) AS blocked`,
          [blockerPid],
        )
      ).rows[0].blocked;
      if (checkoutWaiting) break;
      await delay(50);
    }
    assert(checkoutWaiting, 'checkout did not queue on the account row lock');
    raceCartWrite = putCartLine(raceCustomer, raceSku, {
      expectedVersion: '1',
      quantity: 2,
    });
    let bothWaiting = false;
    for (let i = 0; i < 40; i++) {
      bothWaiting =
        (
          await admin.query(
            `SELECT count(*)::int AS count FROM pg_stat_activity
             WHERE usename='merchant_runtime' AND wait_event_type='Lock'
               AND lower(query) LIKE '%merchant.accounts%for update%'`,
          )
        ).rows[0].count === 2;
      if (bothWaiting) break;
      await delay(50);
    }
    assert(bothWaiting, 'cart write did not queue behind checkout');
    await raceBlocker.query('COMMIT');
  } finally {
    await raceBlocker.query('ROLLBACK').catch(() => undefined);
    await raceBlocker.end();
  }
  const [raceOrder, raceCart] = await Promise.all([
    racePlacement,
    raceCartWrite,
  ]);
  assert.equal(raceOrder.status, 201, JSON.stringify(raceOrder.body));
  assert.equal(raceCart.status, 409, JSON.stringify(raceCart.body));
  assert.equal(raceCart.body.code, 'CONFLICT');
  assert.deepEqual(raceCart.body.currentCart.lines, []);
  assert.equal(raceCart.body.currentCart.version, '2');
  assert.equal(raceOrder.body.total, '110');
  const retained = await putCartLine(raceCustomer, raceSku, {
    expectedVersion: raceCart.body.currentCart.version,
    quantity: 2,
  });
  assert.equal(retained.status, 200, JSON.stringify(retained.body));
  assert.deepEqual(
    retained.body.lines.map(({ skuId, quantity }) => [skuId, quantity]),
    [[raceSku, 2]],
  );
  const raceState = await admin.query(
    `SELECT
       (SELECT count(*)::int FROM merchant.orders WHERE account_id=$1) AS orders,
       (SELECT count(*)::int FROM merchant.order_lines l JOIN merchant.orders o ON o.id=l.order_id WHERE o.account_id=$1 AND l.sku_id=$2 AND l.quantity=1) AS ordered_old_quantity,
       (SELECT count(*)::int FROM merchant.reservations r JOIN merchant.order_lines l ON l.id=r.order_line_id JOIN merchant.orders o ON o.id=l.order_id WHERE o.account_id=$1 AND l.sku_id=$2 AND r.quantity=1) AS reservations,
       (SELECT quantity FROM merchant.cart_lines WHERE cart_id=$3 AND sku_id=$2) AS retained_cart_quantity,
       (SELECT reserved FROM merchant.inventory_balances WHERE sku_id=$2) AS reserved`,
    [raceCustomer.account, raceSku, raceCustomer.cart],
  );
  assert.deepEqual(raceState.rows[0], {
    orders: 1,
    ordered_old_quantity: 1,
    reservations: 1,
    retained_cart_quantity: 2,
    reserved: 1,
  });
  const freshRaceCart = await fetch(cartUrl, {
    headers: { authorization: `Bearer ${raceCustomer.token}` },
  });
  assert.equal(freshRaceCart.status, 200);
  const freshRaceCartBody = await freshRaceCart.json();
  assert.deepEqual(
    freshRaceCartBody.lines.map(({ skuId, quantity }) => ({ skuId, quantity })),
    [{ skuId: raceSku, quantity: 2 }],
  );
  console.log(
    'PASS T48 serialized checkout-before-cart-write preserved the quoted order and later cart quantity',
  );
  console.log(
    'PASS AX-01 PostgreSQL deadlock and serialization rollback preserved sorted locks and one same-key checkout',
  );
  console.log('M3 order placement PostgreSQL acceptance passed');
} finally {
  if (cartApp) await cartApp.close();
  if (quoteApp) await quoteApp.close();
  if (orderApp) await orderApp.close();
  if (admin) await admin.end();
  try {
    if (started) docker('rm', '-f', '-v', container);
  } finally {
    if (redisContainer) fixtureRedis('rm');
    await sdk.shutdown();
  }
}
