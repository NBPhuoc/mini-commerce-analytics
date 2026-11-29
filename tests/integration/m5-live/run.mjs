import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as wait } from 'node:timers/promises';
import { verifyMetabase } from './metabase.mjs';
import {
  admin,
  call,
  customer,
  credentials,
  shop,
  productId,
  sku,
  staff,
} from '../m3-live/cart-quote.mjs';

const acceptance = process.env.MEC_TEST_ELT_CRASH === '1';
const { observed } = acceptance
  ? await import('../../e2e/m4/hosted.mjs')
  : await import('../m4-commerce/run.mjs');
const codeContainer = process.env.DAGSTER_CODE_CONTAINER;
assert(/^[a-z0-9][a-z0-9_.-]+$/iu.test(codeContainer ?? ''));
const dagster = new URL(process.env.DAGSTER_BASE_URL);
const metabase = new URL(process.env.METABASE_BASE_URL);
for (const endpoint of [dagster, metabase])
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));

let available = false;
const deadline = Date.now() + 85_000;
while (!available && Date.now() < deadline) {
  const result = await fetch(new URL('/graphql', dagster), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query:
        '{ repositoriesOrError { ... on RepositoryConnection { nodes { pipelines { name } } } } }',
    }),
    signal: AbortSignal.timeout(5000),
  });
  available =
    result.ok && (await result.text()).includes('operational_pipeline_job');
  if (!available) await wait(500);
}
assert(available, 'Dagster could not load the operational job');
function runPipeline({
  brokenDependency,
  duplicateReceipt = false,
  fullRefresh = false,
} = {}) {
  const broken = Boolean(brokenDependency || duplicateReceipt);
  const inline = fullRefresh || broken;
  const args = [
    'exec',
    ...(inline ? ['-i'] : []),
    ...(brokenDependency
      ? [
          '--env',
          `${brokenDependency}=postgresql://127.0.0.1:1/fixture?connect_timeout=2`,
        ]
      : []),
    codeContainer,
    ...(inline
      ? [
          'python',
          '-',
          fullRefresh ? 'full' : 'incremental',
          duplicateReceipt ? 'duplicate-receipt' : 'none',
        ]
      : [
          'dagster',
          'job',
          'execute',
          '-m',
          'mec_elt.definitions',
          '-j',
          'operational_pipeline_job',
        ]),
  ];
  return new Promise((resolve, reject) => {
    const job = spawn('docker', args, {
      stdio: broken
        ? ['pipe', 'pipe', 'pipe']
        : [inline ? 'pipe' : 'inherit', 'inherit', 'inherit'],
      windowsHide: true,
    });
    if (inline) {
      job.stdin.on('error', reject);
      job.stdin.end(`import json, subprocess, sys
from dagster import DagsterInstance
from psycopg import sql
from mec_elt import pipeline
from mec_elt.definitions import operational_pipeline_job

duplicate_injected = False
dbt_rejected = False
if sys.argv[2] == 'duplicate-receipt':
    create_raw = pipeline._create_raw
    run_dbt = pipeline._run_dbt

    def add_duplicate(conn, schema, *args):
        global duplicate_injected
        create_raw(conn, schema, *args)
        table = sql.Identifier(schema, 'receipts')
        rows = conn.execute(sql.SQL('INSERT INTO {} SELECT * FROM {} ORDER BY receipt_id LIMIT 1').format(table, table))
        assert rows.rowcount == 1
        duplicate_injected = True

    def require_dbt_rejection(*args):
        global dbt_rejected
        try:
            run_dbt(*args)
        except subprocess.CalledProcessError:
            dbt_rejected = True
            raise

    pipeline._create_raw = add_duplicate
    pipeline._run_dbt = require_dbt_rejection

instance = DagsterInstance.get()
result = operational_pipeline_job.execute_in_process(
    instance=instance,
    run_config={"ops": {"operational_pipeline": {"config": {"full_refresh": sys.argv[1] == "full"}}}},
    raise_on_error=False,
)
if duplicate_injected and dbt_rejected:
    print('Malformed receipt rejected by dbt', flush=True)
if not result.success:
    print("Dagster failed events:", ",".join(event.event_type_value for event in result.all_events), flush=True)
    for entry in instance.all_logs(result.run_id):
        if '127.0.0.1:1/fixture' in entry.user_message:
            print('Fixture connection exposed in persisted event', flush=True)
        try:
            diagnostic = json.loads(entry.user_message)
        except (TypeError, ValueError):
            continue
        if diagnostic == {
            "event": "pipeline_failure", "severity": "error",
            "job": "operational_pipeline_job", "run_id": result.run_id,
            "action": "inspect_pipeline_run",
        }:
            print("Verified persisted pipeline_failure signal", flush=True)
raise SystemExit(0 if result.success else 1)`);
    }
    let stdout = '';
    let stderr = '';
    job.stdout?.setEncoding('utf8').on('data', (chunk) => {
      stdout = (stdout + chunk).slice(-262_144);
    });
    job.stderr?.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-262_144);
    });
    const timeout = setTimeout(() => job.kill(), 80_000);
    job.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    job.once('close', (code) => {
      clearTimeout(timeout);
      const diagnostics = stdout + '\n' + stderr;
      const failureSignal = /\bpipeline_failure\b/u.test(diagnostics);
      const fixtureLeaked =
        /127\.0\.0\.1:1\/fixture|Fixture connection exposed/u.test(diagnostics);
      const dbtRejected = diagnostics.includes(
        'Malformed receipt rejected by dbt',
      );
      if (
        broken &&
        (!failureSignal || fixtureLeaked || (duplicateReceipt && !dbtRejected))
      ) {
        const stages = diagnostics.match(
          /\b(?:STEP_START|STEP_FAILURE|RUN_FAILURE|PIPELINE_FAILURE|RESOURCE_INIT_FAILURE|SyntaxError|ModuleNotFoundError|DagsterInvalidConfigError|OperationalError|ConnectionError|PermissionError)\b/gu,
        );
        reject(
          new Error(
            `Dagster diagnostics for ${brokenDependency ?? 'candidate validation'} (exit ${code}, signal ${failureSignal}, connection exposed ${fixtureLeaked}, dbt rejected ${dbtRejected}, stages ${[...new Set(stages)].join(', ') || 'none'})`,
          ),
        );
        return;
      }
      resolve(code);
    });
  });
}

function interruptAfterExtraction(orderId, priorRevision) {
  const result = spawnSync(
    'docker',
    ['exec', '-i', codeContainer, 'python', '-', orderId, priorRevision],
    {
      input: String.raw`import os, sys
import psycopg
from psycopg import sql
from mec_elt import pipeline
from mec_elt.publication import PublicationBusy

order_id, prior_revision = sys.argv[1:]

def interrupt(dsn, schema, _):
    with psycopg.connect(dsn, connect_timeout=5) as db:
        row = db.execute(sql.SQL("select source_revision, payload->>'status' from {}.entities where entity='order' and source_id=%s").format(sql.Identifier(schema)), (order_id,)).fetchone()
        assert row and row[0] > int(prior_revision) and row[1] == 'CANCELLED'
    try:
        pipeline.run_pipeline(full_refresh=True)
    except PublicationBusy:
        print('Candidate persisted; overlapping backfill rejected', flush=True)
        os._exit(91)
    raise RuntimeError('Backfill acquired an active publication lease')

pipeline._run_dbt = interrupt
pipeline.run_pipeline()`,
      encoding: 'utf8',
      timeout: 25000,
      windowsHide: true,
    },
  );
  assert.equal(
    result.status,
    91,
    'The isolated extractor did not terminate before publication',
  );
  assert.equal(
    result.stdout.trim(),
    'Candidate persisted; overlapping backfill rejected',
  );
}

function freshnessSignal() {
  const result = spawnSync(
    'docker',
    ['exec', '-i', codeContainer, 'python', '-'],
    {
      input: `from dagster import build_sensor_context
from mec_elt.definitions import operational_pipeline_freshness
with build_sensor_context() as context:
    operational_pipeline_freshness(context)`,
      encoding: 'utf8',
      timeout: 12000,
      windowsHide: true,
    },
  );
  assert.equal(result.status, 0, 'Could not evaluate the freshness sensor');
  const output = result.stdout + result.stderr;
  assert(!output.includes('pipeline_freshness_check_failed'));
  assert(!/postgresql:\/\//u.test(output));
  const signal = output.match(/\{"event": "pipeline_stale"[^}]+\}/u);
  return signal ? JSON.parse(signal[0]) : undefined;
}

const owned = { token: customer.accessToken };
const request = async (method, path, expected, body) => {
  const response = await call(shop, method, path, { ...owned, body });
  assert.equal(response.status, expected, response.data.code ?? path);
  return response.data;
};
const cart = await request('GET', '/cart', 200);
const cartWithLine = await request('PUT', '/cart/lines/' + sku.id, 200, {
  expectedVersion: cart.version,
  quantity: 1,
});
const address = await request('POST', '/me/addresses', 201, {
  recipientName: 'Synthetic analytical cancellation',
  phone: '0900000000',
  locality: 'TP.HCM',
  detail: 'Synthetic address',
});
const quote = await request('POST', '/checkout/quotes', 201, {
  cartVersion: cartWithLine.version,
  addressId: address.id,
  addressVersion: address.version,
});
const oldOrder = await request('POST', '/orders', 201, {
  quoteId: quote.id,
  quoteVersion: quote.version,
  confirmFingerprint: quote.fingerprint,
});
assert.equal(oldOrder.status, 'AWAITING_PAYMENT');
assert.equal(
  await runPipeline(),
  0,
  'Dagster did not publish the operational candidate',
);

const check = String.raw`
import os, sys
from datetime import datetime
from zoneinfo import ZoneInfo
import psycopg

created, delivered, subtotal, total = sys.argv[1:]
with psycopg.connect(os.environ['MEC_ANALYTICS_PUBLISHER_DSN'], connect_timeout=5) as db:
    assert db.execute('select current_user').fetchone() == ('analytics_publisher',)
    cols = db.execute('select current_version, cutoff_revision, stale from published.status').fetchone()
    assert cols and cols[0] and cols[1] > 0 and not cols[2], cols
    business_day = lambda value: datetime.fromisoformat(value).astimezone(ZoneInfo('Asia/Ho_Chi_Minh')).date()
    placed = db.execute('select sum(placed_orders), sum(ordered_merchandise_vnd) from published.mart_daily_orders_cash').fetchone()
    delivery = db.execute('select delivered_orders, completed_orders, delivered_merchandise_vnd from published.mart_daily_orders_cash where business_date=%s', [business_day(delivered)]).fetchone()
    cash = db.execute('select sum(collected_vnd), sum(refunded_vnd), sum(net_cash_vnd) from published.mart_daily_orders_cash').fetchone()
    assert placed == (2, int(subtotal)), placed
    assert delivery == (1, 1, int(subtotal)), delivery
    assert cash == (int(total), 0, int(total)), cash
    print('PASS M5 same-cutoff warehouse matches two operational orders, one delivery and one receipt')
`;
const completed = observed.timeline.find(
  (event) => event.type === 'OrderCompleted',
);
assert(completed);
const inspected = spawnSync(
  'docker',
  [
    'exec',
    '-i',
    codeContainer,
    'python',
    '-',
    observed.createdAt,
    completed.occurredAt,
    observed.subtotal,
    observed.total,
  ],
  {
    input: check,
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  },
);
assert.equal(inspected.status, 0, inspected.stderr);
console.log(inspected.stdout.trim());
assert.equal((await fetch(new URL('/api/database', metabase))).status, 401);

const toDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const range = new URLSearchParams({
  from: toDay.format(new Date(observed.createdAt)),
  to: toDay.format(
    new Date(
      Math.max(
        Date.parse(completed.occurredAt),
        Date.parse(oldOrder.createdAt),
      ) + 86_400_000,
    ),
  ),
});
const staffAccess = { token: staff.accessToken };
const status = await call(admin, 'GET', '/analytics/status', staffAccess);
assert.equal(status.status, 200);
assert.equal(status.data.state, 'current');
assert.equal(
  observed.lines[0].quantity,
  process.env.MEC_COMMERCE_FIXTURE_QUANTITY === '2' ? 2 : 1,
);
const publication = status.data.publication;
if (acceptance) {
  const at = Date.parse(publication.cutoffAt);
  const date = (days) => toDay.format(new Date(at + days * 86_400_000));
  const readInventory = async (from, to) => {
    const params = new URLSearchParams({ from, to });
    const result = await call(
      admin,
      'GET',
      '/analytics/inventory?' + params,
      staffAccess,
    );
    assert.equal(result.status, 200);
    return result.data;
  };
  const beforeFirst = await readInventory(date(-2), date(0));
  assert.equal(beforeFirst.dataState, 'no-data');
  assert.deepEqual(beforeFirst.items, []);
  const first = await readInventory(date(0), date(1));
  assert.equal(first.dataState, 'available');
  assert(first.items.some((row) => row.sku_id === sku.id));
  const carried = await readInventory(date(1), date(2));
  assert.deepEqual(carried.items, first.items);
  console.log(
    'PASS T44 historical inventory uses the last known cutoff and shows no data before the first cutoff',
  );
}
async function historicalCatalog() {
  const adminCatalog = async (method, path, expected, body) => {
    const response = await call(admin, method, path, { ...staffAccess, body });
    assert.equal(response.status, expected, response.data.code ?? path);
    return response.data;
  };
  const productPath = '/admin/products/' + productId;
  const originalProduct = await adminCatalog('GET', productPath, 200);
  const categories = await adminCatalog(
    'GET',
    '/admin/categories?pageSize=100',
    200,
  );
  const originalCategory = categories.items.find(
    (category) => category.id === originalProduct.categoryId,
  );
  assert(originalCategory);
  const expectedHistoricalProduct = {
    business_date: toDay.format(new Date(completed.occurredAt)),
    sku_id: sku.id,
    sku_name: observed.lines[0].productName,
    category_id: originalCategory.id,
    category_name: originalCategory.name,
    delivered_quantity: String(observed.lines[0].quantity),
    delivered_merchandise_vnd: '0',
  };
  assert.equal(observed.lines[0].skuId, sku.id);
  assert.equal(observed.lines[0].lineTotal, '0');
  assert.equal(originalProduct.name, expectedHistoricalProduct.sku_name);
  const productReport = async (filter = {}) => {
    const params = new URLSearchParams(range);
    for (const [key, value] of Object.entries(filter)) params.set(key, value);
    const response = await call(
      admin,
      'GET',
      '/analytics/products?' + params,
      staffAccess,
    );
    assert.equal(response.status, 200);
    return response.data;
  };
  const originalProducts = await productReport({ skuId: sku.id });
  assert.equal(originalProducts.publication.version, publication.version);
  assert.deepEqual(originalProducts.items, [expectedHistoricalProduct]);
  const matchingProducts = await productReport({
    skuId: sku.id,
    categoryId: originalCategory.id,
  });
  assert.equal(matchingProducts.publication.version, publication.version);
  assert.deepEqual(matchingProducts.items, [expectedHistoricalProduct]);
  let movedCategoryId;
  return {
    async move() {
      // Move and rename the live product, then deactivate it before archiving its
      // last active SKU. Both mutations use the authorized catalog command surface.
      const movedCategory = await adminCatalog(
        'POST',
        '/admin/categories',
        201,
        {
          name: 'M5 history moved ' + randomBytes(7).toString('hex'),
        },
      );
      assert.notEqual(movedCategory.id, originalCategory.id);
      movedCategoryId = movedCategory.id;
      const movedProduct = await adminCatalog('PATCH', productPath, 200, {
        name: originalProduct.name + ' moved',
        categoryId: movedCategory.id,
        expectedVersion: originalProduct.version,
      });
      assert.equal(movedProduct.categoryId, movedCategory.id);
      assert.notEqual(movedProduct.name, expectedHistoricalProduct.sku_name);
      const inactiveProduct = await adminCatalog(
        'PUT',
        productPath + '/activation',
        200,
        {
          status: 'INACTIVE',
          expectedVersion: movedProduct.version,
        },
      );
      assert.equal(inactiveProduct.status, 'INACTIVE');
      const currentSku = inactiveProduct.skus.find(
        (item) => item.id === sku.id,
      );
      assert(currentSku);
      const archivedSku = await adminCatalog(
        'POST',
        '/admin/skus/' + sku.id + '/archive',
        200,
        {
          expectedVersion: currentSku.version,
          reason: 'Retire historical analytics fixture',
        },
      );
      assert.equal(archivedSku.status, 'ARCHIVED');
    },
    async verify(version) {
      const original = await productReport({ skuId: sku.id });
      assert.equal(original.publication.version, version);
      assert.deepEqual(original.items, [expectedHistoricalProduct]);
      assert(movedCategoryId);
      const moved = await productReport({ categoryId: movedCategoryId });
      assert.equal(moved.publication.version, version);
      assert.deepEqual(moved.items, []);
    },
  };
}
const history =
  process.env.MEC_TEST_CATALOG_HISTORY === '1'
    ? await historicalCatalog()
    : undefined;
assert.equal(typeof publication.version, 'string');
assert(Date.now() - Date.parse(publication.cutoffAt) < 30 * 60 * 1000);
assert(Date.now() - Date.parse(publication.lastSuccessAt) < 30 * 60 * 1000);
assert.equal(
  (
    await call(admin, 'GET', '/analytics/status', {
      token: customer.accessToken,
    })
  ).status,
  403,
);
assert.equal((await call(admin, 'GET', '/analytics/status')).status, 401);

const syntheticAnalyst = {
  email: 'm5-analyst-' + randomBytes(8).toString('hex') + '@example.test',
  password: randomBytes(20).toString('hex'),
};
const analystAccount = await call(shop, 'POST', '/auth/register', {
  body: { ...syntheticAnalyst, displayName: 'Synthetic analyst' },
});
assert.equal(analystAccount.status, 201);
const roleUrl = '/admin/accounts/' + analystAccount.data.profile.id + '/roles';
assert.equal(
  (
    await call(admin, 'POST', roleUrl, {
      ...staffAccess,
      body: { roles: ['Analyst'], reason: 'Synthetic BI proof' },
    })
  ).status,
  200,
);
const analystLogin = await call(admin, 'POST', '/auth/login', {
  body: syntheticAnalyst,
});
assert.equal(analystLogin.status, 200);
const analyst = { token: analystLogin.data.accessToken };
const privateFixtureValues = [
  credentials.email,
  credentials.password,
  customer.accessToken,
  address.id,
  address.recipientName,
  address.phone,
  address.locality,
  address.detail,
  oldOrder.id,
  syntheticAnalyst.email,
];
function assertNoPrivateAnalyticsData(value, context) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  assert(
    !/"(?:email|phone|address|recipient_?name|locality|customer_?name|display_?name|first_?name|last_?name|(?:customer|account|order)_?id|password|(?:access_?)?token)"\s*:/iu.test(
      serialized,
    ),
    `${context} contains a private column`,
  );
  for (const privateValue of privateFixtureValues)
    assert(
      !serialized.includes(privateValue),
      `${context} contains a private fixture value`,
    );
}
for (const route of [
  'overview',
  'orders',
  'products',
  'customers',
  'inventory',
]) {
  const result = await call(
    admin,
    'GET',
    '/analytics/' + route + '?' + range,
    analyst,
  );
  assert.equal(result.status, 200, route);
  assert.equal(result.data.publication.version, publication.version);
  assert.equal(result.data.dataState, 'available', route);
  assertNoPrivateAnalyticsData(result.data, `Analytics JSON ${route}`);
  if (route === 'orders') {
    assert.equal(
      result.data.items.reduce(
        (sum, row) => sum + BigInt(row.collected_vnd),
        0n,
      ),
      BigInt(observed.total),
    );
    assert.equal(
      result.data.items.reduce(
        (sum, row) => sum + BigInt(row.delivered_merchandise_vnd),
        0n,
      ),
      BigInt(observed.subtotal),
    );
  }
}
const exportUrl = new URL(
  '/api/v1/analytics/export?dataset=orders&' + range,
  admin,
);
const exportOrders = (token) =>
  fetch(exportUrl, {
    headers: { authorization: 'Bearer ' + token, accept: 'text/csv' },
    signal: AbortSignal.timeout(10000),
  });
const downloadOrders = async (token) => {
  const response = await exportOrders(token);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /analytics\.csv/u);
  assert.match(response.headers.get('content-type'), /^text\/csv/u);
  return response.text();
};
function assertExport(csv, report) {
  const [header, ...lines] = csv.split('\r\n');
  assert(header.includes('"cancelledOrders","cancellationRate"'));
  const footer = lines.pop();
  for (const [column, value] of [
    ['publication', report.publication.version],
    ['state', report.state],
    ['cutoffRevision', report.publication.cutoffRevision],
    ['cutoffAt', report.publication.cutoffAt],
  ])
    assert(
      footer
        .split(';')
        .includes(
          (column === 'publication' ? '# ' : '') + column + '=' + value,
        ),
      column,
    );
  assert(
    !/(?:email|phone|address|recipient|locality|customer_?id|account_?id|order_?id|password|token)/iu.test(
      header,
    ),
  );
  assertNoPrivateAnalyticsData(csv, 'Analytics CSV');
  const columns = header.slice(1, -1).split('","');
  assert.equal(lines.length, report.items.length);
  const records = lines.map((row) => row.slice(1, -1).split('","'));
  for (const key of [
    'collected_vnd',
    'refunded_vnd',
    'net_cash_vnd',
    'cancelledOrders',
  ]) {
    const index = columns.indexOf(key);
    assert(index >= 0, key);
    assert.deepEqual(
      records.map((row) => row[index]),
      report.items.map((row) => String(row[key])),
    );
  }
}
const analystReport = await call(
  admin,
  'GET',
  '/analytics/orders?' + range,
  analyst,
);
assert.equal(analystReport.status, 200);
const reportCsv = await downloadOrders(analyst.token);
assertExport(reportCsv, analystReport.data);
assert.equal(await downloadOrders(staffAccess.token), reportCsv);
assert.equal((await exportOrders(customer.accessToken)).status, 403);
const cashSkuFilter = new URLSearchParams(range);
cashSkuFilter.set('skuId', sku.id);
assert.equal(
  (await call(admin, 'GET', '/analytics/orders?' + cashSkuFilter, analyst))
    .status,
  400,
);
const cashExportUrl = new URL(exportUrl);
cashExportUrl.searchParams.set('skuId', sku.id);
assert.equal(
  (
    await fetch(cashExportUrl, {
      headers: { authorization: 'Bearer ' + analyst.token, accept: 'text/csv' },
      signal: AbortSignal.timeout(10000),
    })
  ).status,
  400,
);
if (process.env.MEC_TEST_ANALYTICS_BROWSER === '1') {
  const browserDependency = createRequire(
    new URL('../../e2e/package.json', import.meta.url),
  );
  const { chromium } = browserDependency('playwright-core');
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      acceptDownloads: true,
    });
    await page.goto(admin.href);
    await page.getByLabel('Email').fill(syntheticAnalyst.email);
    await page.getByLabel('Mật khẩu').fill(syntheticAnalyst.password);
    await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
    await page.getByRole('heading', { name: 'Phân tích kinh doanh' }).waitFor();
    await page
      .getByText(
        'Dữ liệu thử nghiệm (demo), không phản ánh giao dịch thực tế.',
        { exact: true },
      )
      .waitFor({ state: 'visible' });
    assert.equal(
      await page.getByRole('heading', { name: 'Quản lý tài khoản' }).count(),
      0,
    );
    await page.getByLabel('Từ ngày (bao gồm)').fill(range.get('from'));
    await page.getByLabel('Đến ngày (không bao gồm)').fill(range.get('to'));
    await page.getByRole('button', { name: 'Áp dụng', exact: true }).click();
    await page.getByText('20.000 ₫', { exact: true }).first().waitFor();
    const csvDownload = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Xuất CSV đã lọc' }).click();
    assert.match((await csvDownload).suggestedFilename(), /\.csv$/u);
    console.log(
      'PASS M5 Chromium Analyst report, exact VND and authenticated download',
    );
  } finally {
    await browser.close();
  }
}
assert.equal(
  (
    await call(admin, 'POST', roleUrl, {
      ...staffAccess,
      body: { roles: ['Customer'], reason: 'Synthetic revocation proof' },
    })
  ).status,
  200,
);
const denied = await call(admin, 'GET', '/analytics/status', analyst);
assert([401, 403].includes(denied.status));
assert([401, 403].includes((await exportOrders(analyst.token)).status));
assert.equal(
  (
    await call(admin, 'POST', roleUrl, {
      ...staffAccess,
      body: {
        roles: ['DataOperator'],
        reason: 'Synthetic BI separation proof',
      },
    })
  ).status,
  200,
);
const loginDataOperator = () =>
  call(admin, 'POST', '/auth/login', { body: syntheticAnalyst });
let dataOperator = await loginDataOperator();
if (dataOperator.status === 429) {
  const seconds = Number(dataOperator.headers.get('retry-after'));
  assert(Number.isInteger(seconds) && seconds > 0 && seconds <= 60);
  await wait((seconds + 1) * 1000);
  dataOperator = await loginDataOperator();
}
assert.equal(dataOperator.status, 200);
assert.equal((await exportOrders(dataOperator.data.accessToken)).status, 403);
console.log(
  'PASS M5 authorized BI aggregates, exact receipt/merchandise totals, selected publication CSV, and live revocation',
);

async function until(label, read, accept) {
  const limit = Date.now() + 20_000;
  do {
    const value = await read();
    if (accept(value)) return value;
    await wait(250);
  } while (Date.now() < limit);
  assert.fail(label + ' was not observed');
}

const oldPath = '/orders/' + oldOrder.id;
const payment = await request('POST', oldPath + '/payment-attempts', 201, {
  expectedVersion: oldOrder.version,
});
const hosted = new URL(payment.attempt.checkoutUrl);
assert.equal(hosted.origin, new URL(process.env.MERCHANT_API_BASE_URL).origin);
const submitted = await fetch(hosted, {
  method: 'POST',
  body: new URLSearchParams({ action: 'PAY' }),
  redirect: 'manual',
  signal: AbortSignal.timeout(8000),
});
assert.equal(submitted.status, 303);
const paidOldOrder = await until(
  'verified older order payment',
  () => request('GET', oldPath, 200),
  (order) =>
    order.status === 'AWAITING_CONFIRMATION' &&
    order.paymentStatus === 'SETTLED',
);
const changedOldOrder = await request('POST', oldPath + '/cancel', 200, {
  expectedVersion: paidOldOrder.version,
});
assert.equal(changedOldOrder.status, 'CANCELLED');
assert.equal(changedOldOrder.paymentStatus, 'SETTLED');

const refundRows = async () => {
  const response = await call(admin, 'GET', '/admin/refunds', staffAccess);
  assert.equal(response.status, 200);
  return response.data.items.filter(({ orderId }) => orderId === oldOrder.id);
};
const required = await refundRows();
assert.equal(required.length, 1);
assert.deepEqual(
  [required[0].status, required[0].amount, required[0].reasonCode],
  ['REQUIRED', quote.total, 'PAID_CANCELLATION'],
);
assert.equal(
  (
    await call(
      admin,
      'POST',
      '/admin/refunds/' + required[0].id + '/actions/approve',
      {
        ...staffAccess,
        body: {
          expectedVersion: required[0].version,
          reason: 'Full synthetic refund for same-cutoff reconciliation',
        },
      },
    )
  ).status,
  200,
);
await until(
  'verified full refund',
  refundRows,
  (rows) => rows.length === 1 && rows[0].status === 'CONFIRMED',
);
await history?.move();

if (acceptance) {
  const readPrior = async () => {
    const response = await call(
      admin,
      'GET',
      '/analytics/orders?' + range,
      staffAccess,
    );
    assert.equal(response.status, 200);
    return response.data;
  };
  const prior = await readPrior();
  assert.equal(prior.publication.version, publication.version);
  interruptAfterExtraction(oldOrder.id, publication.cutoffRevision);
  assert.deepEqual(await readPrior(), prior);
  console.log(
    'PASS AX-05 process exit after durable extraction retained the prior publication and overlapping backfill was rejected',
  );
  assert.equal(
    await runPipeline({ brokenDependency: 'MEC_MERCHANT_EXTRACT_DSN' }),
    1,
  );
  const unavailable = await readPrior();
  assert.equal(unavailable.state, 'stale');
  assert.deepEqual(unavailable.publication, {
    ...prior.publication,
    stale: true,
  });
  assert.deepEqual(unavailable.items, prior.items);
  const invalidRange = new URLSearchParams(range);
  invalidRange.set('skuId', sku.id);
  assert.equal(
    (await call(admin, 'GET', '/analytics/orders?' + invalidRange, staffAccess))
      .status,
    400,
  );
  invalidRange.set('dataset', 'orders');
  assert.equal(
    (
      await fetch(new URL('/api/v1/analytics/export?' + invalidRange, admin), {
        headers: { Authorization: `Bearer ${staffAccess.token}` },
      })
    ).status,
    400,
  );
  console.log(
    'PASS AX-06 unreachable source preserves marked-stale cutoff and Orders rejects incompatible SKU filters for JSON and CSV',
  );
  assert.equal(await runPipeline({ duplicateReceipt: true }), 1);
  assert.deepEqual(await readPrior(), unavailable);
  console.log(
    'PASS T62 dbt rejects a duplicate in a real candidate and preserves the previous stale publication',
  );
}

const rejected = await runPipeline({
  brokenDependency: 'MEC_ANALYTICS_DBT_DSN',
});
assert.equal(
  rejected,
  1,
  'The isolated invalid dbt connection must fail the run',
);

const beforeRecovery = await call(
  admin,
  'GET',
  '/analytics/orders?' + range,
  staffAccess,
);
assert.equal(beforeRecovery.status, 200);
assert.equal(beforeRecovery.data.state, 'stale');
assert.equal(beforeRecovery.data.publication.version, publication.version);
const cancelled = (body) =>
  body.items.reduce((sum, row) => sum + BigInt(row.cancelledOrders), 0n);
assert.equal(cancelled(beforeRecovery.data), 0n);
const staleSignal = freshnessSignal();
assert(staleSignal);
assert.match(staleSignal.run_id, /^[0-9a-f-]{36}$/u);
assert.deepEqual(staleSignal, {
  event: 'pipeline_stale',
  severity: 'error',
  job: 'operational_pipeline_job',
  reason: 'publication_stale',
  action: 'inspect_pipeline_and_publication',
  run_id: staleSignal.run_id,
});

console.log(
  'PASS M5 queryable prior publication remains visible and stale after the failed job',
);

const beforeCsv = await downloadOrders(staffAccess.token);
assertExport(beforeCsv, beforeRecovery.data);
const concurrentExports = [];
let published = false;
const recovering = runPipeline().finally(() => {
  published = true;
});
const reading = (async () => {
  while (!published) {
    concurrentExports.push(await downloadOrders(staffAccess.token));
    await wait(300);
  }
})();
const [recoveryResult] = await Promise.all([recovering, reading]);
assert.equal(
  recoveryResult,
  0,
  'Dagster did not recover and publish the incremental snapshot',
);
const afterRecovery = await call(
  admin,
  'GET',
  '/analytics/orders?' + range,
  staffAccess,
);
assert.equal(afterRecovery.status, 200);
assert.equal(afterRecovery.data.state, 'current');
assert.equal(freshnessSignal(), undefined);
console.log(
  'PASS Dagster freshness sensor reported the real stale publication with a safe run ID and cleared after recovery',
);
assert.notEqual(afterRecovery.data.publication.version, publication.version);
assert(
  BigInt(afterRecovery.data.publication.cutoffRevision) >
    BigInt(publication.cutoffRevision),
);
assert.equal(cancelled(afterRecovery.data), 1n);
await history?.verify(afterRecovery.data.publication.version);
const afterCsv = await downloadOrders(staffAccess.token);
assertExport(afterCsv, afterRecovery.data);
assert.notEqual(afterCsv, beforeCsv);
assert(
  concurrentExports.includes(beforeCsv),
  'CSV never overlapped the previous publication while the job ran',
);
for (const csv of concurrentExports)
  assert(
    csv === beforeCsv || csv === afterCsv,
    'CSV mixed versions or cutoffs during publication',
  );
console.log(
  'PASS T61 Analyst/Admin export, role denial and revocation, exact CSV snapshot during real publication',
);
assert.equal(
  afterRecovery.data.items.reduce(
    (sum, row) => sum + BigInt(row.placed_orders),
    0n,
  ),
  2n,
);
const totalFor = (body, key) =>
  body.items.reduce((sum, row) => sum + BigInt(row[key]), 0n);
const originallyCollected = BigInt(observed.total);
const confirmedRefund = BigInt(quote.total);
assert.equal(
  totalFor(beforeRecovery.data, 'collected_vnd'),
  originallyCollected,
);
assert.equal(totalFor(beforeRecovery.data, 'refunded_vnd'), 0n);
assert.equal(
  totalFor(afterRecovery.data, 'collected_vnd'),
  originallyCollected + confirmedRefund,
);
assert.equal(totalFor(afterRecovery.data, 'refunded_vnd'), confirmedRefund);
assert.equal(totalFor(afterRecovery.data, 'net_cash_vnd'), originallyCollected);
console.log(
  'PASS M5 old order restatement, failed publish retains the prior cutoff, and exact receipt/refund/net cash after recovery',
);

assert.equal(await runPipeline(), 0, 'The no-change replay must succeed');
const replay = await call(
  admin,
  'GET',
  '/analytics/orders?' + range,
  staffAccess,
);
assert.equal(replay.status, 200);
assert.equal(
  replay.data.publication.cutoffRevision,
  afterRecovery.data.publication.cutoffRevision,
);
assert.deepEqual(replay.data.items, afterRecovery.data.items);
await history?.verify(replay.data.publication.version);
console.log(
  'PASS M5 no-change replay preserves same-cutoff aggregates without double counting',
);

assert.equal(
  await runPipeline({ fullRefresh: true }),
  0,
  'Full re-extraction must succeed',
);
const backfill = await call(
  admin,
  'GET',
  '/analytics/orders?' + range,
  staffAccess,
);
assert.equal(backfill.status, 200);
assert.equal(
  backfill.data.publication.cutoffRevision,
  replay.data.publication.cutoffRevision,
);
assert.deepEqual(backfill.data.items, replay.data.items);
await history?.verify(backfill.data.publication.version);
if (history)
  console.log(
    'PASS T60 catalog move and SKU archive preserved the original delivered attribution through publication, replay and backfill',
  );
console.log(
  'PASS M5 controlled full backfill reproduces the incremental published aggregates',
);

if (process.env.MEC_TEST_BI_PASSWORD)
  await verifyMetabase(
    metabase,
    codeContainer,
    originallyCollected + confirmedRefund,
  );
