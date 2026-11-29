import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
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
const container = `mec-m3-merge-${randomBytes(8).toString('hex')}`;
const docker = (...args) => {
  const result = spawnSync('docker', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: passwords.postgres },
  });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
};
const run = (file, env) => {
  const result = spawnSync(process.execPath, [file], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) throw new Error(`${file} failed: ${result.stderr}`);
};
const url = (role, port) =>
  `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/postgres`;
let started = false,
  admin,
  app;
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
  const adminUrl = url('postgres', port);
  for (let attempt = 0; attempt < 60; attempt++) {
    admin = new pg.Client({ connectionString: adminUrl });
    try {
      await admin.connect();
      break;
    } catch (error) {
      await admin.end().catch(() => {});
      admin = undefined;
      if (attempt === 59) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  const env = {
    APP_ENV: 'test',
    BOOTSTRAP_ADMIN_DATABASE_URL: adminUrl,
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
  process.env.JWT_ISSUER = 'm3-merge-fixture';
  process.env.JWT_AUDIENCE = 'm3-merge-fixture';
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { CartModule } =
    await import('../../../apps/merchant-api/dist/modules/cart/cart.module.js');
  const { signAccessToken } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-token.js');
  const makeActor = async () => {
    const id = randomUUID();
    await admin.query(
      "insert into merchant.accounts(id,email_normalized,password_hash,display_name) values ($1,$2,'synthetic','Synthetic')",
      [id, `${id}@example.invalid`],
    );
    await admin.query(
      "insert into merchant.account_roles(account_id,role_code) values ($1,'CUSTOMER')",
      [id],
    );
    const session = await admin.query(
      "insert into merchant.sessions(account_id,expires_at) values ($1,clock_timestamp()+interval '1 day') returning id",
      [id],
    );
    return { id, session: session.rows[0].id };
  };
  const actor = await makeActor();
  const foreign = await makeActor();
  const category = randomUUID(),
    product = randomUUID(),
    sku = randomUUID();
  await admin.query(
    "insert into merchant.categories(id,name,status) values ($1,'Synthetic','ACTIVE')",
    [category],
  );
  await admin.query(
    "insert into merchant.products(id,category_id,name,description,status) values ($1,$2,'Synthetic','','ACTIVE')",
    [product, category],
  );
  await admin.query(
    "insert into merchant.skus(id,product_id,code,attributes,price_vnd,status) values ($1,$2,'SYNTHETIC','{}',100,'ACTIVE')",
    [sku, product],
  );
  await admin.query(
    'insert into merchant.inventory_balances(sku_id,physical,reserved) values ($1,200,0)',
    [sku],
  );
  const boundarySku = randomUUID();
  await admin.query(
    "insert into merchant.skus(id,product_id,code,attributes,price_vnd,status) values ($1,$2,'BOUNDARY','{\"boundary\":\"yes\"}',100,'ACTIVE')",
    [boundarySku, product],
  );
  await admin.query(
    'insert into merchant.inventory_balances(sku_id,physical,reserved) values ($1,100,0)',
    [boundarySku],
  );
  const token = randomBytes(32).toString('base64url');
  const guest = randomUUID(),
    customer = randomUUID();
  await admin.query(
    "insert into merchant.carts(id,guest_token_hash,expires_at) values ($1,$2,clock_timestamp()+interval '1 day')",
    [guest, createHash('sha256').update(token).digest('hex')],
  );
  await admin.query(
    'insert into merchant.carts(id,account_id) values ($1,$2)',
    [customer, actor.id],
  );
  await admin.query(
    'insert into merchant.cart_lines(cart_id,sku_id,slot,quantity,observed_price_vnd) values ($1,$3,1,20,90),($2,$3,1,90,100)',
    [guest, customer, sku],
  );
  app = await NestFactory.create(CartModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const cartOrigin = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1/cart`;
  const origin = `${cartOrigin}/merge`;
  const request = async (who, path, method, body, key) => {
    const response = await fetch(origin + path, {
      method,
      headers: {
        authorization: `Bearer ${signAccessToken(who.id, who.session)}`,
        cookie: `guestCart=${token}`,
        'content-type': 'application/json',
        'idempotency-key': key,
      },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: await response.json(),
      cookie: response.headers.get('set-cookie'),
    };
  };
  const cartRead = async (who = actor) => {
    const response = await fetch(cartOrigin, {
      headers: {
        authorization: `Bearer ${signAccessToken(who.id, who.session)}`,
      },
    });
    return { status: response.status, body: await response.json() };
  };
  const putCartLine = async (
    who,
    skuId,
    quantity,
    expectedVersion,
    acknowledgeWarnings,
  ) => {
    const response = await fetch(`${cartOrigin}/lines/${skuId}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${signAccessToken(who.id, who.session)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        quantity,
        expectedVersion,
        ...(acknowledgeWarnings === undefined ? {} : { acknowledgeWarnings }),
      }),
    });
    return { status: response.status, body: await response.json() };
  };
  const initialLineCart = await cartRead(foreign);
  assert.equal(initialLineCart.status, 200);
  assert.deepEqual(initialLineCart.body.lines, []);
  await admin.query('UPDATE merchant.skus SET price_vnd=101 WHERE id=$1', [
    boundarySku,
  ]);
  const addAtLimit = await putCartLine(
    foreign,
    boundarySku,
    99,
    initialLineCart.body.version,
  );
  assert.equal(addAtLimit.status, 200, JSON.stringify(addAtLimit.body));
  assert.equal(addAtLimit.body.lines[0].quantity, 99);
  assert.deepEqual(addAtLimit.body.lines[0].warnings, []);
  const beforeInvalidQuantity = addAtLimit.body;
  for (const quantity of [0, 100, 1.5, '2']) {
    const invalidQuantity = await putCartLine(
      foreign,
      boundarySku,
      quantity,
      beforeInvalidQuantity.version,
    );
    assert.equal(invalidQuantity.status, 400);
    assert.deepEqual((await cartRead(foreign)).body, beforeInvalidQuantity);
  }
  await admin.query('UPDATE merchant.skus SET price_vnd=102 WHERE id=$1', [
    boundarySku,
  ]);
  await admin.query(
    'UPDATE merchant.inventory_balances SET physical=98 WHERE sku_id=$1',
    [boundarySku],
  );
  const warningCart = await cartRead(foreign);
  assert.deepEqual(warningCart.body.lines[0].warnings, [
    'OUT_OF_STOCK',
    'PRICE_CHANGED',
  ]);
  await admin.query(
    'UPDATE merchant.inventory_balances SET physical=100 WHERE sku_id=$1',
    [boundarySku],
  );
  const priceWarningCart = await cartRead(foreign);
  assert.deepEqual(priceWarningCart.body.lines[0].warnings, ['PRICE_CHANGED']);
  const rejectedWarningWrite = await putCartLine(
    foreign,
    boundarySku,
    99,
    priceWarningCart.body.version,
  );
  assert.equal(rejectedWarningWrite.status, 409);
  assert.equal(rejectedWarningWrite.body.code, 'PRICE_CHANGED');
  assert.deepEqual((await cartRead(foreign)).body, priceWarningCart.body);
  const acknowledgedWarningWrite = await putCartLine(
    foreign,
    boundarySku,
    99,
    priceWarningCart.body.version,
    true,
  );
  assert.equal(
    acknowledgedWarningWrite.status,
    200,
    JSON.stringify(acknowledgedWarningWrite.body),
  );
  assert.deepEqual(acknowledgedWarningWrite.body.lines[0].warnings, []);
  await admin.query(
    'UPDATE merchant.inventory_balances SET physical=98 WHERE sku_id=$1',
    [boundarySku],
  );
  const outOfStockCart = await cartRead(foreign);
  assert.deepEqual(outOfStockCart.body.lines[0].warnings, ['OUT_OF_STOCK']);
  const availableQuantity = await putCartLine(
    foreign,
    boundarySku,
    98,
    outOfStockCart.body.version,
  );
  assert.equal(availableQuantity.status, 200);
  assert.deepEqual(availableQuantity.body.lines[0].warnings, []);
  await admin.query("UPDATE merchant.skus SET status='INACTIVE' WHERE id=$1", [
    boundarySku,
  ]);
  const inactiveCart = await cartRead(foreign);
  assert.deepEqual(inactiveCart.body.lines[0].warnings, ['INACTIVE']);
  await admin.query("UPDATE merchant.skus SET status='ACTIVE' WHERE id=$1", [
    boundarySku,
  ]);
  const fiftyLineSkus = [];
  for (let index = 0; index < 49; index++) {
    const lineProduct = randomUUID();
    const lineSku = randomUUID();
    await admin.query(
      "insert into merchant.products(id,category_id,name,description,status) values ($1,$2,'Line','','ACTIVE')",
      [lineProduct, category],
    );
    await admin.query(
      "insert into merchant.skus(id,product_id,code,attributes,price_vnd,status) values ($1,$2,$3,'{}',100,'ACTIVE')",
      [lineSku, lineProduct, `LINE-${index}`],
    );
    await admin.query(
      'insert into merchant.inventory_balances(sku_id,physical,reserved) values ($1,1,0)',
      [lineSku],
    );
    fiftyLineSkus.push(lineSku);
  }
  let manyLineCart = availableQuantity.body;
  for (const lineSku of fiftyLineSkus) {
    const addedLine = await putCartLine(
      foreign,
      lineSku,
      1,
      manyLineCart.version,
    );
    assert.equal(addedLine.status, 200, JSON.stringify(addedLine.body));
    manyLineCart = addedLine.body;
  }
  assert.equal(manyLineCart.lines.length, 50);
  const overLimitSku = randomUUID();
  const overLimitProduct = randomUUID();
  await admin.query(
    "insert into merchant.products(id,category_id,name,description,status) values ($1,$2,'Overflow','','ACTIVE')",
    [overLimitProduct, category],
  );
  await admin.query(
    "insert into merchant.skus(id,product_id,code,attributes,price_vnd,status) values ($1,$2,'OVERFLOW','{}',100,'ACTIVE')",
    [overLimitSku, overLimitProduct],
  );
  await admin.query(
    'insert into merchant.inventory_balances(sku_id,physical,reserved) values ($1,1,0)',
    [overLimitSku],
  );
  const overLimit = await putCartLine(
    foreign,
    overLimitSku,
    1,
    manyLineCart.version,
  );
  assert.equal(overLimit.status, 400);
  assert.deepEqual((await cartRead(foreign)).body, manyLineCart);
  const key = randomUUID();
  const payload = { guestCartVersion: '1', customerCartVersion: '1' };
  const merged = await request(actor, '', 'POST', payload, key);
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  assert.equal(merged.cookie, null);
  assert.equal(merged.body.conflicts[0].guestQuantity, 20);
  assert.equal(merged.body.conflicts[0].customerQuantity, 90);
  assert.equal(merged.body.conflicts[0].reason, 'QUANTITY_LIMIT');
  assert.equal(merged.body.cart.lines[0].quantity, 90);
  assert.deepEqual(
    (await request(actor, '', 'POST', payload, key)).body,
    merged.body,
  );
  assert.deepEqual(
    (await request(actor, '', 'POST', payload, randomUUID())).body,
    merged.body,
  );
  const replayedCart = await cartRead();
  assert.equal(replayedCart.status, 200);
  assert.deepEqual(
    replayedCart.body.lines.map(({ skuId, quantity }) => ({ skuId, quantity })),
    [{ skuId: sku, quantity: 90 }],
  );
  assert.deepEqual(replayedCart.body.unresolvedMerges, [
    {
      mergeId: merged.body.mergeId,
      conflicts: [
        {
          skuId: sku,
          guestQuantity: 20,
          customerQuantity: 90,
          reason: 'QUANTITY_LIMIT',
        },
      ],
    },
  ]);
  assert.equal(replayedCart.body.unresolvedMerge, true);
  assert.deepEqual(
    (
      await admin.query(
        'select l.sku_id,l.quantity from merchant.cart_lines l where l.cart_id=$1 order by l.sku_id',
        [customer],
      )
    ).rows,
    [{ sku_id: sku, quantity: 90 }],
  );
  const replayedStock = await admin.query(
    'select physical,reserved from merchant.inventory_balances where sku_id=$1',
    [sku],
  );
  assert.deepEqual(replayedStock.rows[0], { physical: 200, reserved: 0 });
  assert.equal(
    (await request(foreign, '', 'POST', payload, randomUUID())).status,
    404,
  );
  const decisions = {
    expectedVersion: merged.body.cart.version,
    decisions: [{ skuId: sku, action: 'SET_QUANTITY', quantity: 95 }],
  };
  const resolveKey = randomUUID();
  const resolved = await request(
    actor,
    `/${merged.body.mergeId}/resolution`,
    'PUT',
    decisions,
    resolveKey,
  );
  const staleKey = randomUUID();
  const stale = {
    expectedVersion: '1',
    decisions: [{ skuId: sku, action: 'SET_QUANTITY', quantity: 95 }],
  };
  const rejected = await request(
    actor,
    `/${merged.body.mergeId}/resolution`,
    'PUT',
    stale,
    staleKey,
  );
  assert.equal(rejected.status, 409);
  assert.deepEqual(
    (
      await request(
        actor,
        `/${merged.body.mergeId}/resolution`,
        'PUT',
        stale,
        staleKey,
      )
    ).body,
    rejected.body,
  );
  assert.equal(
    (
      await request(
        actor,
        `/${merged.body.mergeId}/resolution`,
        'PUT',
        { ...stale, expectedVersion: merged.body.cart.version },
        staleKey,
      )
    ).body.code,
    'IDEMPOTENCY_CONFLICT',
  );
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.equal(resolved.body.lines[0].quantity, 95);
  assert.equal(resolved.body.unresolvedMerge, false);
  assert.deepEqual(
    (
      await request(
        actor,
        `/${merged.body.mergeId}/resolution`,
        'PUT',
        decisions,
        resolveKey,
      )
    ).body,
    resolved.body,
  );
  assert.equal(
    (
      await request(
        actor,
        `/${merged.body.mergeId}/resolution`,
        'PUT',
        decisions,
        randomUUID(),
      )
    ).status,
    409,
  );
  const snapshot = await admin.query(
    'select guest_quantity,customer_quantity,guest_price_vnd,customer_price_vnd,current_price_vnd,resolution from merchant.cart_merge_conflicts where merge_id=$1',
    [merged.body.mergeId],
  );
  assert.deepEqual(snapshot.rows[0], {
    guest_quantity: 20,
    customer_quantity: 90,
    guest_price_vnd: '90',
    customer_price_vnd: '100',
    current_price_vnd: '100',
    resolution: 'RESOLVED',
  });
  const stock = await admin.query(
    'select physical,reserved from merchant.inventory_balances where sku_id=$1',
    [sku],
  );
  assert.deepEqual(stock.rows[0], { physical: 200, reserved: 0 });
  assert.deepEqual(
    (await cartRead()).body.lines.map(({ skuId, quantity }) => ({
      skuId,
      quantity,
    })),
    [{ skuId: sku, quantity: 95 }],
  );
  assert.equal((await cartRead()).body.unresolvedMerge, false);
  console.log('m3 cart merge PostgreSQL HTTP workflow passed');
} finally {
  if (app) await app.close();
  if (admin) await admin.end();
  if (started) docker('rm', '-f', '-v', container);
}
