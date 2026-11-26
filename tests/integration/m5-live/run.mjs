import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { observed } from '../m4-commerce/run.mjs';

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
const run = spawnSync(
  'docker',
  [
    'exec',
    codeContainer,
    'dagster',
    'job',
    'execute',
    '-m',
    'mec_elt.definitions',
    '-j',
    'operational_pipeline_job',
  ],
  {
    stdio: 'inherit',
    timeout: 165_000,
    windowsHide: true,
  },
);
assert.equal(
  run.status,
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
    placed = db.execute('select placed_orders, ordered_merchandise_vnd from published.mart_daily_orders_cash where business_date=%s', [business_day(created)]).fetchone()
    delivery = db.execute('select delivered_orders, completed_orders, delivered_merchandise_vnd from published.mart_daily_orders_cash where business_date=%s', [business_day(delivered)]).fetchone()
    cash = db.execute('select sum(collected_vnd), sum(refunded_vnd), sum(net_cash_vnd) from published.mart_daily_orders_cash').fetchone()
    assert placed == (1, int(subtotal)), placed
    assert delivery == (1, 1, int(subtotal)), delivery
    assert cash == (int(total), 0, int(total)), cash
    print('PASS M5 same-cutoff warehouse matches one operational order, delivery and receipt')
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
