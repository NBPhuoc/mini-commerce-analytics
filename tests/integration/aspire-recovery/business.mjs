import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// The imported live fixture creates and pays a real order, delivers it and
// publishes the resulting operational data. Its Docker target is the ID
// already verified by createRun, never a name supplied by the caller.
export async function seedBusiness(ctx) {
  const values = {
    STOREFRONT_BASE_URL: ctx.urls.storefront,
    ADMIN_BASE_URL: ctx.urls.admin,
    MERCHANT_API_BASE_URL: ctx.urls.api,
    MEC_DEMO_ADMIN_PASSWORD: ctx.adminPassword,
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
  await ctx.docker(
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
  const resumed = await businessSnapshot(ctx);
  for (const section of ['orders', 'cash', 'inventory', 'warehouse'])
    assert.equal(
      resumed[section],
      expected[section],
      section + ' changed after restored pipeline ran',
    );
  assert.notEqual(
    resumed.publication,
    expected.publication,
    'The restored pipeline must publish a new version',
  );
}
