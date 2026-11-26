import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';

function localOrigin(name) {
  const url = new URL(process.env[name]);
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
  return url.origin;
}

const storefront = localOrigin('STOREFRONT_BASE_URL');
const admin = localOrigin('ADMIN_BASE_URL');
const adminPassword = process.env.MEC_DEMO_ADMIN_PASSWORD;
assert(/^[0-9a-f]{64}$/u.test(adminPassword ?? ''));
const suffix = randomBytes(6).toString('hex');

function call(origin, path, { method = 'GET', body, token, key } = {}) {
  const isMultipart = body instanceof FormData;
  return fetch(origin + '/api/v1' + path, {
    method,
    headers: {
      Origin: origin,
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}),
      ...(body !== undefined && !isMultipart
        ? { 'Content-Type': 'application/json' }
        : {}),
    },
    ...(body === undefined
      ? {}
      : { body: isMultipart ? body : JSON.stringify(body) }),
    redirect: 'error',
    signal: AbortSignal.timeout(12_000),
  });
}

async function expect(response, status, label) {
  if (response.status !== status) {
    const detail = await response.json().catch(() => ({}));
    assert.equal(
      response.status,
      status,
      label + (detail.code ? ' · ' + detail.code : ''),
    );
  }
  return status === 204 ? undefined : response.json();
}

const staffSession = await expect(
  await call(admin, '/auth/login', {
    method: 'POST',
    body: { email: 'admin@example.test', password: adminPassword },
  }),
  200,
  'Open Admin session',
);
const operator = await expect(
  await call(storefront, '/auth/register', {
    method: 'POST',
    body: {
      email: 'm2-' + suffix + '@example.test',
      password: randomBytes(20).toString('hex'),
      displayName: 'Vận hành thử',
    },
  }),
  201,
  'Create synthetic operator candidate',
);
const operatorToken = operator.accessToken;
assert.equal(
  (await call(admin, '/admin/inventory', { token: operatorToken })).status,
  403,
);
await expect(
  await call(admin, '/admin/accounts/' + operator.profile.id + '/roles', {
    method: 'POST',
    token: staffSession.accessToken,
    key: randomUUID(),
    body: { roles: ['Operator'], reason: 'Cấp quyền vận hành thử nghiệm' },
  }),
  200,
  'Grant Operator with explicit Admin action',
);
assert.equal(
  (await call(admin, '/admin/accounts', { token: operatorToken })).status,
  403,
);

const operations = (
  path,
  method = 'GET',
  body,
  key = method === 'GET' ? undefined : randomUUID(),
) => call(admin, path, { method, body, key, token: operatorToken });
const reads = (path) => call(storefront, path);
const category = await expect(
  await operations('/admin/categories', 'POST', {
    name: 'Danh mục M2 ' + suffix,
  }),
  201,
  'Create category',
);
const productName = 'Sổ tay thử ' + suffix;
const product = await expect(
  await operations('/admin/products', 'POST', {
    categoryId: category.id,
    name: productName,
    description: 'Dữ liệu thử nghiệm M2',
  }),
  201,
  'Create product draft',
);
assert.equal(product.status, 'DRAFT');
const adminProduct = '/admin/products/' + product.id;
const publicProduct = '/products/' + product.id;
assert.equal((await reads(publicProduct)).status, 404);
assert.equal(
  (
    await operations(adminProduct + '/activation', 'PUT', {
      status: 'ACTIVE',
      expectedVersion: product.version,
    })
  ).status,
  409,
  'Do not activate without image and SKU',
);

const addSku = (code, value, price) =>
  operations(adminProduct + '/skus', 'POST', {
    code,
    price,
    status: 'ACTIVE',
    attributes: [{ name: 'Màu', value }],
  });
const cheap = await expect(
  await addSku('LOW-' + suffix, 'Đỏ', '10000'),
  201,
  'Create lower-priced SKU',
);
const ready = await expect(
  await addSku('HIGH-' + suffix, 'Xanh', '20000'),
  201,
  'Create higher-priced SKU',
);
assert.equal(
  (await addSku('HIGH-' + suffix, 'Trắng', '15000')).status,
  409,
  'Reject duplicate SKU code',
);
assert.equal(
  (await addSku('UNIQUE-' + suffix, ' XANH ', '15000')).status,
  409,
  'Reject duplicate canonical variant',
);

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLtzQAAAABJRU5ErkJggg==',
  'base64',
);
function upload(bytes, position = 0) {
  const form = new FormData();
  form.set('file', new Blob([bytes], { type: 'image/png' }), 'fixture.png');
  form.set('position', String(position));
  return form;
}
const imageKey = randomUUID();
const image = await expect(
  await operations(adminProduct + '/images', 'POST', upload(png), imageKey),
  201,
  'Upload private RustFS image',
);
assert.deepEqual(
  await expect(
    await operations(adminProduct + '/images', 'POST', upload(png), imageKey),
    201,
    'Replay private image upload',
  ),
  image,
);
assert.equal(
  (await operations(adminProduct + '/images', 'POST', upload('invalid')))
    .status,
  400,
);
assert.equal(
  (await reads('/catalog/images/' + image.id)).status,
  404,
  'Draft bytes are private',
);
const currentProduct = await expect(
  await operations(adminProduct),
  200,
  'Read draft version',
);
await expect(
  await operations(adminProduct + '/activation', 'PUT', {
    status: 'ACTIVE',
    expectedVersion: currentProduct.version,
  }),
  200,
  'Activate valid product',
);
const publicMedia = await reads('/catalog/images/' + image.id);
assert.equal(publicMedia.status, 200);
assert.equal(publicMedia.headers.get('content-type'), 'image/png');
assert.deepEqual(Buffer.from(await publicMedia.arrayBuffer()), png);
const committedImages = [image];
const imageBytes = [png];
for (let position = 1; position < 8; position++) {
  const bytes = Buffer.concat([png, Buffer.from([position])]);
  imageBytes.push(bytes);
  committedImages.push(
    await expect(
      await operations(
        adminProduct + '/images',
        'POST',
        upload(bytes, position),
      ),
      201,
      'Upload image at position ' + position,
    ),
  );
}
async function assertImagesUnchanged() {
  const productAfter = await expect(
    await operations(adminProduct),
    200,
    'Read committed images',
  );
  assert.deepEqual(productAfter.images, committedImages);
  const publicAfter = await expect(
    await reads(publicProduct),
    200,
    'Read public images',
  );
  assert.deepEqual(publicAfter.images, committedImages);
  for (const [position, committed] of committedImages.entries()) {
    const response = await reads('/catalog/images/' + committed.id);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.deepEqual(
      Buffer.from(await response.arrayBuffer()),
      imageBytes[position],
    );
  }
}
await assertImagesUnchanged();
for (const [label, bytes, position] of [
  ['invalid magic bytes', Buffer.from('invalid'), 0],
  [
    'over 5 MiB',
    Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024 + 1 - png.length)]),
    0,
  ],
  ['ninth image', png, 8],
]) {
  const response = await operations(
    adminProduct + '/images',
    'POST',
    upload(bytes, position),
  );
  assert(
    label === 'over 5 MiB'
      ? [400, 413].includes(response.status)
      : response.status === 400,
    'Reject ' + label + ': ' + response.status,
  );
  await assertImagesUnchanged();
}
console.log(
  'PASS Operator catalog creation, draft gate, SKU uniqueness, image validation/replay and safe public bytes',
);

const list = await expect(
  await operations('/admin/inventory'),
  200,
  'Initial inventory list',
);
const firstBalance = list.items.find((row) => row.skuId === ready.id);
assert(firstBalance, 'SKU creation initializes a balance');
assert.equal(firstBalance.available, 0);
const mutation = '/admin/inventory/' + ready.id + '/adjustments';
const fill = {
  deltaPhysical: 5,
  reason: 'Nhập tồn thử nghiệm',
  expectedVersion: firstBalance.version,
};
const key = randomUUID();
const first = await expect(
  await operations(mutation, 'POST', fill, key),
  200,
  'Receive inventory',
);
assert.deepEqual(
  [first.balance.physical, first.balance.reserved, first.balance.available],
  [5, 0, 5],
);
const changed = {
  deltaPhysical: 1,
  reason: 'Điều chỉnh thử nghiệm',
  expectedVersion: first.balance.version,
};
const race = await Promise.all([
  operations(mutation, 'POST', changed),
  operations(mutation, 'POST', changed),
]);
assert.deepEqual(race.map((response) => response.status).sort(), [200, 409]);
assert.deepEqual(
  await expect(
    await operations(mutation, 'POST', fill, key),
    200,
    'Replay after newer movement',
  ),
  first,
);
const mismatch = await operations(
  mutation,
  'POST',
  { ...fill, deltaPhysical: 6 },
  key,
);
assert.equal(mismatch.status, 409);
assert.equal((await mismatch.json()).code, 'IDEMPOTENCY_CONFLICT');
const moves = await expect(
  await operations('/admin/inventory/' + ready.id + '/movements'),
  200,
  'Read stock movement ledger',
);
assert.equal(moves.total, 2);
console.log(
  'PASS inventory result, stale-write race, durable replay and two immutable effects',
);

const query =
  '/products?q=' +
  encodeURIComponent(productName.toUpperCase()) +
  '&categoryId=' +
  category.id +
  '&available=true&minPrice=0&maxPrice=';
const cannotCombine = await expect(
  await reads(query + '15000'),
  200,
  'Combined SKU filters',
);
assert.equal(
  cannotCombine.total,
  0,
  'A cheap unavailable SKU and expensive available SKU cannot cross-match',
);
const matches = await expect(
  await reads(query + '25000'),
  200,
  'Qualifying stock and VND range',
);
assert.equal(matches.total, 1);
assert.deepEqual(
  matches.items[0].skus.map((sku) => sku.id),
  [ready.id],
);
const detail = await expect(
  await reads(publicProduct),
  200,
  'Active product detail',
);
assert.equal(detail.availability, 'ACTIVE');
assert(detail.skus.some((sku) => sku.id === cheap.id && sku.price === '10000'));
assert.equal(
  (
    await operations(
      '/admin/categories/' + category.id + '/activation',
      'PUT',
      {
        status: 'INACTIVE',
        expectedVersion: category.version,
      },
    )
  ).status,
  409,
);
const final = await expect(
  await operations(adminProduct),
  200,
  'Read current product version',
);
await expect(
  await operations(adminProduct + '/archive', 'POST', {
    expectedVersion: final.version,
    reason: 'Ngừng bán sản phẩm thử',
  }),
  200,
  'Archive product',
);
const archived = await expect(
  await reads(publicProduct),
  200,
  'Archived direct-link response',
);
assert.equal(archived.availability, 'INACTIVE');
assert.equal('description' in archived, false);
assert.equal((await reads('/catalog/images/' + image.id)).status, 404);
assert.equal(
  (await operations('/admin/inventory/' + ready.id + '/movements')).status,
  200,
);
console.log(
  'PASS discovery, same-SKU filters, inactive category guard, archive and retained ledger',
);
