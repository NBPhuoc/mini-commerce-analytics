import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { commerceCancellation } from './cancellation.mjs';

const shop = new URL(process.env.STOREFRONT_BASE_URL);
const admin = new URL(process.env.ADMIN_BASE_URL);
for (const origin of [shop, admin])
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname));
assert(/^[0-9a-f]{64}$/u.test(process.env.MEC_DEMO_ADMIN_PASSWORD ?? ''));
const nonce = randomBytes(7).toString('hex');
const commerceQuantity =
  process.env.MEC_COMMERCE_FIXTURE_QUANTITY === '2' ? 2 : 1;

async function call(origin, method, path, { token, cookie, body, key } = {}) {
  const cancellation = commerceCancellation();
  cancellation?.signal.throwIfAborted();
  const multipart = body instanceof FormData;
  const signal = cancellation
    ? AbortSignal.any([cancellation.signal, AbortSignal.timeout(12_000)])
    : AbortSignal.timeout(12_000);
  const onAbort = () => {
    if (method !== 'GET') cancellation?.markUncertain();
  };
  cancellation?.signal.addEventListener('abort', onAbort, { once: true });
  let dispatched = false;
  try {
    dispatched = true;
    const response = await fetch(new URL('/api/v1' + path, origin), {
      method,
      headers: {
        Origin: origin.origin,
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(method === 'GET' ? {} : { 'Idempotency-Key': key ?? randomUUID() }),
        ...(body === undefined || multipart
          ? {}
          : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined || multipart ? body : JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    const result = {
      status: response.status,
      headers: response.headers,
      data: await response.json(),
    };
    return result;
  } catch (error) {
    if (dispatched && method !== 'GET') cancellation?.markUncertain();
    throw error;
  } finally {
    cancellation?.signal.removeEventListener('abort', onAbort);
  }
}

function expect(result, status) {
  assert.equal(result.status, status, result.data.code ?? 'Unexpected status');
  return result.data;
}

const staff = expect(
  await call(admin, 'POST', '/auth/login', {
    body: {
      email: 'admin@example.test',
      password: process.env.MEC_DEMO_ADMIN_PASSWORD,
    },
  }),
  200,
);
const writer = (method, path, body) =>
  call(admin, method, path, { token: staff.accessToken, body });
const category = expect(
  await writer('POST', '/admin/categories', { name: 'M3 cart ' + nonce }),
  201,
);
const draft = expect(
  await writer('POST', '/admin/products', {
    categoryId: category.id,
    name: 'Sản phẩm cart ' + nonce,
    description: 'Fixture tổng hợp',
  }),
  201,
);
const productId = draft.id;
const productRoute = '/admin/products/' + draft.id;
const sku = expect(
  await writer('POST', productRoute + '/skus', {
    code: 'M3-' + nonce,
    attributes: [],
    price: '0',
    status: 'ACTIVE',
  }),
  201,
);
const image = new FormData();
image.set(
  'file',
  new Blob(
    [
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLtzQAAAABJRU5ErkJggg==',
        'base64',
      ),
    ],
    { type: 'image/png' },
  ),
  'fixture.png',
);
image.set('position', '0');
expect(await writer('POST', productRoute + '/images', image), 201);
const beforeActivation = expect(await writer('GET', productRoute), 200);
expect(
  await writer('PUT', productRoute + '/activation', {
    status: 'ACTIVE',
    expectedVersion: beforeActivation.version,
  }),
  200,
);
const balances = expect(
  await writer('GET', '/admin/inventory?pageSize=100'),
  200,
);
const initial = balances.items.find((line) => line.skuId === sku.id);
assert(initial);
const stockRoute = '/admin/inventory/' + sku.id;
expect(
  await writer('POST', stockRoute + '/adjustments', {
    deltaPhysical: 10,
    reason: 'Tồn tổng hợp M3',
    expectedVersion: initial.version,
  }),
  200,
);

const anonymous = await call(shop, 'GET', '/cart');
const cart = expect(anonymous, 200);
assert.equal(cart.ownership, 'GUEST');
assert.equal(anonymous.headers.get('cache-control'), 'no-store');
const setCookie = anonymous.headers.getSetCookie()[0];
assert.match(
  setCookie,
  /^guestCart=[\w-]{43}; Path=\/api\/v1\/cart; HttpOnly; SameSite=Lax/u,
);
const cookie = setCookie.split(';')[0];
const line = '/cart/lines/' + sku.id;
const guestChange = (quantity, version) =>
  call(shop, 'PUT', line, {
    cookie,
    body: { quantity, expectedVersion: version },
  });
const added = expect(await guestChange(1, cart.version), 200);
const edited = expect(await guestChange(2, added.version), 200);
assert.equal(edited.lines[0].quantity, 2);
const raced = await Promise.all([
  guestChange(3, edited.version),
  guestChange(4, edited.version),
]);
assert.deepEqual(raced.map(({ status }) => status).sort(), [200, 409]);
const winner = raced.find(({ status }) => status === 200).data;
const stale = raced.find(({ status }) => status === 409).data;
assert.deepEqual(stale.currentCart, winner);
const removed = expect(
  await call(shop, 'DELETE', `${line}?expectedVersion=${winner.version}`, {
    cookie,
  }),
  200,
);
assert.equal(removed.lines.length, 0);
expect(await guestChange(1, removed.version), 200);
expect(await call(shop, 'GET', '/cart', { cookie, token: 'invalid' }), 401);
const newGuest = await call(shop, 'GET', '/cart', {
  cookie: 'guestCart=' + randomBytes(32).toString('base64url'),
});
assert.notEqual(expect(newGuest, 200).id, cart.id);
assert.equal(newGuest.headers.getSetCookie().length, 1);

const credentials = {
  email: 'm3-quote-' + nonce + '@example.test',
  password: randomBytes(20).toString('hex'),
};
const customer = expect(
  await call(shop, 'POST', '/auth/register', {
    body: {
      ...credentials,
      displayName: 'Khách checkout',
    },
  }),
  201,
);
const own = (method, path, body) =>
  call(shop, method, path, { token: customer.accessToken, cookie, body });
const owned = expect(await own('GET', '/cart'), 200);
assert.equal(owned.ownership, 'CUSTOMER');
assert.notEqual(owned.id, cart.id);
assert.deepEqual(owned.lines, []);
const ownedLine = expect(
  await own('PUT', line, {
    quantity: commerceQuantity,
    expectedVersion: owned.version,
  }),
  200,
);
const address = expect(
  await own('POST', '/me/addresses', {
    recipientName: 'Khách checkout',
    phone: '0900000000',
    locality: 'TP.HCM',
    detail: 'Địa chỉ tổng hợp',
  }),
  201,
);
const quoteInput = {
  cartVersion: ownedLine.version,
  addressId: address.id,
  addressVersion: address.version,
  orderNote: '  Ghi chú kiểm tra  ',
};
const quote = expect(await own('POST', '/checkout/quotes', quoteInput), 201);
assert.equal(quote.subtotal, '0');
assert.equal(quote.shippingFee, '20000');
assert.equal(quote.total, '20000');
assert.equal(quote.paymentMethod, 'ONLINE_MOCK');
assert.equal(quote.orderNote, 'Ghi chú kiểm tra');
assert.equal(Date.parse(quote.expiresAt) - Date.parse(quote.issuedAt), 600000);
assert.equal(
  expect(
    await own('POST', '/checkout/quotes', {
      ...quoteInput,
      paymentMethod: 'COD',
    }),
    400,
  ).code,
  'INVALID_INPUT',
);
const unchanged = expect(
  await writer('GET', '/admin/inventory?pageSize=100'),
  200,
).items.find((balance) => balance.skuId === sku.id);
assert.equal(unchanged.physical, 10);
assert.equal(unchanged.reserved, 0);
const history = expect(await writer('GET', stockRoute + '/movements'), 200);
assert.equal(history.total, 1);
console.log(
  'PASS M3 carts, quantity race and quote with zero-price SKU and positive fee',
);

const operationKey = randomUUID();
const acceptQuote = {
  quoteId: quote.id,
  quoteVersion: quote.version,
  confirmFingerprint: quote.fingerprint,
};
const submit = (body) =>
  call(shop, 'POST', '/orders', {
    token: customer.accessToken,
    key: operationKey,
    body,
  });
const placed = expect(await submit(acceptQuote), 201);
assert.equal(placed.paymentStatus, 'UNPAID');
assert.equal(placed.status, 'AWAITING_PAYMENT');
assert.equal(placed.total, quote.total);
assert.equal(placed.orderNote, quote.orderNote);
assert.equal(
  Date.parse(placed.paymentDeadline) - Date.parse(placed.createdAt),
  900000,
);
assert.deepEqual(expect(await submit(acceptQuote), 200), placed);
const operation = expect(
  await own('GET', '/orders/operations/' + operationKey),
  200,
);
assert.deepEqual(operation.order, placed);
assert.equal(
  expect(
    await submit({ ...acceptQuote, confirmFingerprint: '0'.repeat(64) }),
    409,
  ).code,
  'IDEMPOTENCY_CONFLICT',
);
assert.deepEqual(expect(await own('GET', '/cart'), 200).lines, []);
const reserved = expect(
  await writer('GET', '/admin/inventory?pageSize=100'),
  200,
).items.find((balance) => balance.skuId === sku.id);
assert.equal(reserved.physical, 10);
assert.equal(reserved.reserved, commerceQuantity);
console.log(
  'PASS M3 order creation, original deadline, durable lookup/replay and one reservation',
);

export {
  admin,
  shop,
  call,
  customer,
  staff,
  placed,
  sku,
  productId,
  stockRoute,
  credentials,
  cookie,
};
