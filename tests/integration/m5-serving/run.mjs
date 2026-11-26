import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const api = new URL(process.env.MERCHANT_API_BASE_URL);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(api.hostname));
const require = createRequire(
  new URL('../../../apps/merchant-api/package.json', import.meta.url),
);
const { default: pg } = await import(require.resolve('pg'));
const required = [
  'M5_ADMIN_TOKEN',
  'M5_ANALYST_TOKEN',
  'M5_CUSTOMER_TOKEN',
  'M5_REVOKED_TOKEN',
  'ANALYTICS_BI_DATABASE_URL',
];
for (const key of required) assert(process.env[key], `${key} is required`);

async function request(path, token, accept = 'application/json') {
  return fetch(new URL(path, api), {
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), accept },
  });
}

const range = 'from=2026-03-01&to=2026-03-03';
for (const route of [
  'overview',
  'orders',
  'products',
  'customers',
  'inventory',
  'status',
]) {
  const response = await request(
    `/api/v1/analytics/${route}${route === 'status' ? '' : `?${range}`}`,
    process.env.M5_ANALYST_TOKEN,
  );
  assert.equal(response.status, 200, `${route}: expected Analyst access`);
  const body = await response.json();
  assert(['current', 'stale', 'no-data'].includes(body.state));
  if (route !== 'status')
    assert(['available', 'no-data'].includes(body.dataState));
  assert(
    !JSON.stringify(body).match(
      /"(?:orderId|customerId|accountId|email|phone|address)"\s*:/iu,
    ),
  );
  for (const row of body.items ?? [])
    for (const [key, value] of Object.entries(row))
      if (
        /(?:_vnd|Orders|quantity|physical|reserved|available)/iu.test(key) &&
        value !== null
      )
        assert.equal(
          typeof value,
          'string',
          `${route}.${key} must preserve exact integer formatting`,
        );
}

for (const route of [
  'overview',
  'orders',
  'products',
  'customers',
  'inventory',
  'status',
  'export?dataset=products',
]) {
  const path = `/api/v1/analytics/${route}${route.includes('?') ? '&' : '?'}${range}`;
  assert.equal((await request(path, process.env.M5_ADMIN_TOKEN)).status, 200);
  assert.equal(
    (await request(path, process.env.M5_CUSTOMER_TOKEN)).status,
    403,
  );
  assert.equal((await request(path, process.env.M5_REVOKED_TOKEN)).status, 401);
  assert.equal((await request(path)).status, 401);
}

const exportResponse = await request(
  '/api/v1/analytics/export?dataset=products&' + range,
  process.env.M5_ANALYST_TOKEN,
  'text/csv',
);
assert.equal(exportResponse.status, 200);
assert.match(exportResponse.headers.get('content-type') ?? '', /text\/csv/iu);
assert.match(
  exportResponse.headers.get('content-disposition') ?? '',
  /analytics\.csv/iu,
);
assert.match(
  await exportResponse.text(),
  /publication=.*;state=.*;data=.*;from=2026-03-01;to=2026-03-03/u,
);

for (const invalid of [
  'from=2026-02-30&to=2026-03-01',
  'from=2026-03-02&to=2026-03-01',
  'from=2026-03-01&to=2026-03-02&skuId=bad',
]) {
  assert.equal(
    (
      await request(
        `/api/v1/analytics/products?${invalid}`,
        process.env.M5_ANALYST_TOKEN,
      )
    ).status,
    400,
  );
}

const bi = new pg.Pool({
  connectionString: process.env.ANALYTICS_BI_DATABASE_URL,
  max: 1,
});
try {
  const privilege = await bi.query(`
    SELECT current_user,
           has_schema_privilege(current_user, 'published', 'USAGE') AS published_usage,
           has_table_privilege(current_user, 'published.status', 'SELECT') AS status_select,
           has_schema_privilege(current_user, 'ops', 'USAGE') AS ops_usage,
           has_schema_privilege(current_user, 'raw', 'USAGE') AS raw_usage,
           has_schema_privilege(current_user, 'mart', 'USAGE') AS mart_usage
  `);
  assert.equal(privilege.rows[0].current_user, 'analytics_bi');
  assert.equal(privilege.rows[0].published_usage, true);
  assert.equal(privilege.rows[0].status_select, true);
  assert.equal(privilege.rows[0].ops_usage, false);
  assert.equal(privilege.rows[0].raw_usage, false);
  assert.equal(privilege.rows[0].mart_usage, false);
} finally {
  await bi.end();
}

console.log(
  'PASS M5 BI endpoint authorization, live revocation, safe aggregates, date validation, and BI database grants',
);
