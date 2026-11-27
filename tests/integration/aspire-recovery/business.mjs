import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export async function seedPendingPayment(ctx) {
  const { call, customer, shop, sku } =
    await import('../m3-live/cart-quote.mjs');
  const request = async (method, path, expected, body) => {
    const result = await call(shop, method, path, {
      token: customer.accessToken,
      body,
    });
    assert.equal(result.status, expected, path);
    return result.data;
  };
  const cart = await request('GET', '/cart', 200);
  const line = await request('PUT', '/cart/lines/' + sku.id, 200, {
    expectedVersion: cart.version,
    quantity: 1,
  });
  const address = await request('POST', '/me/addresses', 201, {
    recipientName: 'Synthetic recovery',
    phone: '0900000000',
    locality: 'TP.HCM',
    detail: 'Synthetic address',
  });
  const quote = await request('POST', '/checkout/quotes', 201, {
    cartVersion: line.version,
    addressId: address.id,
    addressVersion: address.version,
  });
  assert.equal(quote.total, '20000');
  const order = await request('POST', '/orders', 201, {
    quoteId: quote.id,
    quoteVersion: quote.version,
    confirmFingerprint: quote.fingerprint,
  });
  assert.equal(order.status, 'AWAITING_PAYMENT');
  assert.match(order.id, uuid);
  const attempt = await request(
    'POST',
    '/orders/' + order.id + '/payment-attempts',
    201,
    {
      expectedVersion: order.version,
    },
  );
  const hosted = new URL(attempt.attempt.checkoutUrl);
  assert.equal(hosted.origin, new URL(ctx.urls.api).origin);
  const result = await fetch(hosted, {
    method: 'POST',
    body: new URLSearchParams({ action: 'PAY' }),
    redirect: 'manual',
  });
  assert.equal(result.status, 303);
  const pending = await waitForPayment(
    ctx,
    order.id,
    (state) =>
      state.delivery === 'PENDING' &&
      state.attempts >= 1 &&
      state.lastStatus === 503 &&
      !state.leased,
  );
  assertPending(pending);
  return {
    orderId: order.id,
    deadline: order.paymentDeadline,
    deliveryAttempts: pending.attempts,
    ...stablePayment(pending),
  };
}

function stablePayment(state) {
  const { transaction, attempt, receipt, event, payloadHash, amount } = state;
  return { transaction, attempt, receipt, event, payloadHash, amount };
}

function assertPending(state) {
  assert.equal(state.transactionState, 'SUCCEEDED');
  assert.equal(state.amount, '20000');
  assert.equal(state.delivery, 'PENDING');
  assert.equal(state.orderStatus, 'AWAITING_PAYMENT');
  assert.equal(state.obligationStatus, 'UNPAID');
  assert.equal(state.ingressCount, 0);
  assert.equal(state.receiptCount, 0);
}

async function paymentState(ctx, orderId) {
  assert.match(orderId, uuid);
  const result = await query(
    ctx,
    ctx.containers.oltp,
    'mec',
    `
    SELECT json_build_object(
      'transaction', t.id, 'transactionState', t.state, 'attempt', t.attempt_ref,
      'receipt', r.id, 'event', e.id, 'payloadHash', md5(e.payload),
      'amount', r.amount_vnd::text, 'delivery', d.state, 'attempts', d.attempts,
      'lastStatus', d.last_status, 'leased', d.lease_token IS NOT NULL,
      'orderStatus', o.status, 'obligationStatus', p.status,
      'ingressCount', (SELECT count(*) FROM merchant.payment_ingress i WHERE i.obligation_id = p.id),
      'receiptCount', (SELECT count(*) FROM merchant.receipts mr WHERE mr.obligation_id = p.id),
      'webhookCount', (SELECT count(*) FROM merchant.payment_ingress i
        WHERE i.obligation_id = p.id AND i.source = 'WEBHOOK'
          AND i.provider_event_ref = e.id AND i.provider_receipt_ref = r.id),
      'settlementCount', (SELECT count(*) FROM merchant.receipts mr
        WHERE mr.obligation_id = p.id AND mr.provider_receipt_ref = r.id
          AND mr.amount_vnd = r.amount_vnd AND mr.disposition = 'SETTLEMENT')
    ) FROM mock_payment.transactions t
    JOIN mock_payment.receipts r ON r.transaction_id = t.id
    JOIN mock_payment.events e ON e.transaction_id = t.id
    JOIN mock_payment.deliveries d ON d.event_id = e.id
    JOIN merchant.orders o ON o.id::text = t.order_ref
    JOIN merchant.payment_obligations p ON p.order_id = o.id
    WHERE t.order_ref = '${orderId}';`,
  );
  const rows = result.trim().split('\n').filter(Boolean);
  assert.equal(
    rows.length,
    1,
    'expected exactly one provider capture and event',
  );
  return JSON.parse(rows[0]);
}

async function waitForPayment(
  ctx,
  orderId,
  accept,
  end = Date.now() + 180_000,
) {
  do {
    const state = await paymentState(ctx, orderId);
    if (accept(state)) return state;
    await delay(500);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for recovery payment delivery');
}

export async function verifyPendingPayment(ctx, expected) {
  const state = await paymentState(ctx, expected.orderId);
  assert.deepEqual(stablePayment(state), stablePayment(expected));
  assertPending(state);
}

export async function verifyScheduledPaymentDelivery(ctx, expected) {
  const state = await waitForPayment(
    ctx,
    expected.orderId,
    (row) => row.delivery === 'DELIVERED',
    Date.parse(expected.deadline) - 5000,
  );
  assert.deepEqual(stablePayment(state), stablePayment(expected));
  assert.equal(state.lastStatus, 204);
  assert(state.attempts > expected.deliveryAttempts);
  assert.equal(state.orderStatus, 'AWAITING_CONFIRMATION');
  assert.equal(state.obligationStatus, 'SETTLED');
  assert.equal(state.ingressCount, 1);
  assert.equal(state.webhookCount, 1);
  assert.equal(state.receiptCount, 1);
  assert.equal(state.settlementCount, 1);
}

export async function makeDeliveryDue(ctx, eventId) {
  assert.match(eventId, uuid);
  // Advance only the fixture's retry clock. The dispatcher owns the signed payload and the effect.
  await query(
    ctx,
    ctx.containers.oltp,
    'mec',
    `
    UPDATE mock_payment.deliveries SET next_attempt_at=clock_timestamp()
    WHERE event_id='${eventId}' AND state='PENDING' AND lease_token IS NULL;`,
  );
}

export async function replayPendingPayment(ctx, expected) {
  assert(
    Date.parse(expected.deadline) - Date.now() > 180_000,
    'insufficient original payment deadline for replay',
  );
  const restored = await waitForPayment(
    ctx,
    expected.orderId,
    (row) => !row.leased,
  );
  assertPending(restored);
  // The first genuine signed callback is applied but its acknowledgement is
  // lost; the dispatcher must retry the same event, not create a new receipt.
  ctx.gate.allow({ webhook: true, jobs: false, dropAck: expected.event });
  await makeDeliveryDue(ctx, expected.event);
  await waitForPayment(
    ctx,
    expected.orderId,
    (row) =>
      ctx.gate.lostAcknowledgements === 1 &&
      row.delivery === 'PENDING' &&
      row.lastStatus === 503 &&
      !row.leased,
  );
  await makeDeliveryDue(ctx, expected.event);
  const state = await waitForPayment(
    ctx,
    expected.orderId,
    (row) => row.delivery === 'DELIVERED' && row.webhookCount === 1,
  );
  assert.deepEqual(stablePayment(state), stablePayment(expected));
  assert.equal(ctx.gate.lostAcknowledgements, 1);
  assert(state.attempts >= restored.attempts + 2);
  assert.equal(state.orderStatus, 'AWAITING_CONFIRMATION');
  assert.equal(state.obligationStatus, 'SETTLED');
  assert.equal(state.ingressCount, 1);
  assert.equal(state.receiptCount, 1);
  assert.equal(state.settlementCount, 1);
  ctx.gate.allow({ webhook: true, jobs: true });
  console.log(
    'PASS restored signed provider delivery and unacknowledged retry settled once',
  );
}

// The imported live fixture creates and pays a real order, delivers it and
// publishes the resulting operational data. Its Docker target is the ID
// already verified by createRun, never a name supplied by the caller.
export async function seedBusiness(ctx) {
  const values = {
    STOREFRONT_BASE_URL: ctx.urls.storefront,
    ADMIN_BASE_URL: ctx.urls.admin,
    MERCHANT_API_BASE_URL: ctx.urls.api,
    MEC_DEMO_ADMIN_PASSWORD: ctx.adminPassword,
    MEC_TEST_CATALOG_HISTORY: '',
    MEC_TEST_ELT_CRASH: '',
    DAGSTER_CODE_CONTAINER: ctx.containers.dagsterCode,
    DAGSTER_BASE_URL: ctx.urls.dagster,
    METABASE_BASE_URL: ctx.urls.metabase,
  };
  const previous = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  );
  try {
    Object.assign(process.env, values);
    await import('../m5-live/run.mjs');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const { productId } = await import('../m3-live/cart-quote.mjs');
  assert.match(productId, uuid);
  const rows = await query(
    ctx,
    ctx.containers.oltp,
    'mec',
    `SELECT json_build_object('productId', product_id, 'objectKey', object_key, 'contentType', content_type, 'sizeBytes', size_bytes)::text
     FROM merchant.product_images WHERE product_id = '${productId}' ORDER BY position;`,
  );
  const images = rows
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((row) => JSON.parse(row));
  assert.equal(
    images.length,
    1,
    'checkout fixture must have one product image',
  );
  const [image] = images;
  assert.equal(image.productId, productId);
  assert.equal(image.contentType, 'image/png');
  assert(Number.isSafeInteger(Number(image.sizeBytes)));
  assert(
    Number(image.sizeBytes) > 0 && Number(image.sizeBytes) <= 5 * 1024 * 1024,
  );
  assert.match(
    image.objectKey,
    new RegExp(`^${productId}/[0-9a-f-]{36}$`, 'u'),
  );
  return {
    productId,
    objectKey: image.objectKey,
    contentType: image.contentType,
    sizeBytes: Number(image.sizeBytes),
  };
}

export async function catalogProductMedia(ctx) {
  const rows = await query(
    ctx,
    ctx.containers.oltp,
    'mec',
    `SELECT json_build_object('productId', product_id, 'objectKey', object_key, 'contentType', content_type, 'sizeBytes', size_bytes)::text
     FROM merchant.product_images ORDER BY product_id, position;`,
  );
  const media = rows
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((row) => JSON.parse(row))
    .map((image) => ({
      ...image,
      sizeBytes: Number(image.sizeBytes),
    }));
  const keys = new Set();
  for (const image of media) {
    assert.match(image.productId, uuid);
    assert(
      typeof image.objectKey === 'string' &&
        image.objectKey.startsWith(image.productId + '/'),
      'catalog object key is scoped to its product',
    );
    assert(
      ['image/jpeg', 'image/png', 'image/webp'].includes(image.contentType),
    );
    assert(
      Number.isSafeInteger(image.sizeBytes) &&
        image.sizeBytes > 0 &&
        image.sizeBytes <= 5 * 1024 * 1024,
    );
    assert(!keys.has(image.objectKey), 'catalog object keys are unique');
    keys.add(image.objectKey);
  }
  return media;
}

export async function verifyProductMedia(ctx, media) {
  const { call } = await import('../m3-live/cart-quote.mjs');
  const shop = new URL(ctx.urls.storefront);
  const product = await call(shop, 'GET', '/products/' + media.productId);
  assert.equal(
    product.status,
    200,
    'restored product is publicly discoverable',
  );
  assert.equal(product.data.id, media.productId);
  assert.equal(product.data.images.length, 1);
  const imageId = product.data.images[0].id;
  assert.match(imageId, uuid);
  const image = await fetch(
    new URL('/api/v1/catalog/images/' + imageId, shop),
    { signal: AbortSignal.timeout(12_000), redirect: 'error' },
  );
  assert.equal(image.status, 200, 'restored product media is public');
  assert.equal(image.headers.get('content-type'), media.contentType);
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  const bytes = Buffer.from(await image.arrayBuffer());
  assert.equal(bytes.length, media.sizeBytes);
  assert(bytes.equals(media.bytes), 'public media bytes match the archive');
}

async function query(ctx, container, database, statement) {
  return ctx.docker(
    [
      'exec',
      '-i',
      container,
      'psql',
      '-X',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'postgres',
      '-d',
      database,
      '-qAt',
    ],
    { input: statement },
  );
}

export async function businessSnapshot(ctx) {
  const analytics = await ctx.docker([
    'exec',
    ctx.containers.analytics,
    'printenv',
    'POSTGRES_DB',
  ]);
  assert.match(analytics, /^analytics_[0-9a-f]{24}$/u);
  const sections = {
    orders: [
      'merchant.order_projection',
      'merchant.order_line_projection',
      'merchant.reservations',
    ],
    cash: [
      'merchant.payment_obligations',
      'merchant.payment_attempts',
      'merchant.payment_ingress',
      'merchant.payment_ingress_commits',
      'merchant.receipts',
      'merchant.refund_obligations',
      'merchant.confirmed_refunds',
      'mock_payment.receipts',
      'mock_payment.refunds',
    ],
    inventory: [
      'merchant.inventory_balance_projection',
      'merchant.stock_movement_projection',
    ],
    warehouse: ['published.mart_daily_orders_cash'],
    publication: ['published.status'],
  };
  const snapshot = {};
  for (const [section, tables] of Object.entries(sections)) {
    const warehouse = ['warehouse', 'publication'].includes(section);
    const statement = tables
      .map(
        (table) =>
          `SELECT COALESCE(jsonb_agg(row_data ORDER BY row_data::text), '[]'::jsonb)::text FROM (SELECT to_jsonb(t) AS row_data FROM ${table} t) s;`,
      )
      .join('\n');
    const value = await query(
      ctx,
      warehouse ? ctx.containers.analytics : ctx.containers.oltp,
      warehouse ? analytics : 'mec',
      statement,
    );
    snapshot[section] = createHash('sha256').update(value).digest('hex');
  }
  return snapshot;
}

export async function verifyBusinessPipelineResume(ctx, expected) {
  const execute = () =>
    ctx.docker(
      [
        'exec',
        ctx.containers.dagsterCode,
        'dagster',
        'job',
        'execute',
        '-m',
        'mec_elt.definitions',
        '-j',
        'operational_pipeline_job',
      ],
      { timeout: 120_000 },
    );
  await execute();
  const resumed = await businessSnapshot(ctx);
  for (const section of ['orders', 'cash', 'inventory'])
    assert.equal(
      resumed[section],
      expected[section],
      section + ' changed during pipeline',
    );
  assert.notEqual(resumed.publication, expected.publication);
  const analytics = await ctx.docker([
    'exec',
    ctx.containers.analytics,
    'printenv',
    'POSTGRES_DB',
  ]);
  assert.match(analytics, /^analytics_[0-9a-f]{24}$/u);
  const cash = await query(
    ctx,
    ctx.containers.analytics,
    analytics,
    `
    SELECT COALESCE(sum(collected_vnd),0)::text || ',' ||
           COALESCE(sum(refunded_vnd),0)::text || ',' ||
           COALESCE(sum(net_cash_vnd),0)::text
    FROM published.mart_daily_orders_cash;`,
  );
  assert.equal(cash.trim(), '60000,20000,40000', 'post-replay cash totals');
  await execute();
  const repeated = await businessSnapshot(ctx);
  for (const section of ['orders', 'cash', 'inventory', 'warehouse'])
    assert.equal(
      repeated[section],
      resumed[section],
      section + ' changed on pipeline replay',
    );
}
