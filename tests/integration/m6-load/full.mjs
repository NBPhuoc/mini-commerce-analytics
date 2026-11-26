import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdtemp,
  readFile,
  realpath,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { hashPassword } from '../../../apps/merchant-api/dist/modules/identity/identity-password.js';
import { runLoad } from './run.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const runFile = promisify(execFile);
const readSql = (file) => readFile(new URL(file, import.meta.url), 'utf8');
const localOrigin =
  /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9][0-9]{0,4}$/u;

async function docker(args) {
  const { stdout } = await runFile('docker', args, {
    windowsHide: true,
    timeout: 15_000,
  });
  return stdout.trim();
}

async function ownedImage(container, runId) {
  assert(/^[a-z0-9][a-z0-9_.-]+$/iu.test(container));
  const [label, image] = (
    await docker([
      'inspect',
      '--type',
      'container',
      '--format',
      '{{index .Config.Labels "com.mec.load-run"}} {{.Image}}',
      container,
    ])
  ).split(' ');
  assert.equal(label, runId, 'Container is outside this disposable load graph');
  assert.match(image, /^sha256:[0-9a-f]{64}$/u);
  return image;
}

function sql(container, runId, statement) {
  const result = spawnSync(
    'docker',
    [
      'exec',
      '-i',
      container,
      'psql',
      '-X',
      '-U',
      'postgres',
      '-d',
      'm6_fixture_' + runId,
      '-qAt',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    { input: statement, encoding: 'utf8', windowsHide: true, timeout: 300_000 },
  );
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    'Load fixture SQL failed. ' +
      result.stderr.replace(
        /\$argon2id\$[^\s,')]+(?:,[^\s')]+)*/gu,
        '[fixture hash removed]',
      ),
  );
  return result.stdout.trim();
}

async function request(origin, path, { token, body, headers, deadline } = {}) {
  assert.match(origin, localOrigin);
  return fetch(origin + '/api/v1' + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Origin: origin,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(
      Math.max(1, Math.min(20_000, (deadline ?? Infinity) - Date.now())),
    ),
  });
}

async function api(origin, path, options, statuses = [200]) {
  const response = await request(origin, path, options);
  assert(
    statuses.includes(response.status),
    `Fixture API returned ${response.status} for ${path}`,
  );
  return response.json();
}

async function session(response, realm) {
  assert.equal(response.status, 200, 'Fixture session exchange failed');
  const prefix = `mec_${realm}_`;
  const cookies = response.headers
    .getSetCookie()
    .map((value) => value.split(';', 1)[0]);
  const refresh = cookies.find((cookie) =>
    cookie.startsWith(prefix + 'refresh='),
  );
  const csrf = cookies.find((cookie) => cookie.startsWith(prefix + 'csrf='));
  assert(
    refresh && csrf,
    'Fixture API did not issue the scoped refresh and CSRF cookies',
  );
  const { accessToken } = await response.json();
  assert.equal(typeof accessToken, 'string');
  return {
    accessToken,
    headers: {
      Cookie: `${refresh}; ${csrf}`,
      'X-CSRF-Token': csrf.slice(prefix.length + 'csrf='.length),
    },
  };
}

async function pipeline(container) {
  const startedAt = new Date().toISOString();
  try {
    await runFile(
      'docker',
      [
        'exec',
        container,
        'dagster',
        'job',
        'execute',
        '-m',
        'mec_elt.definitions',
        '-j',
        'operational_pipeline_job',
      ],
      { timeout: 600_000, maxBuffer: 4_000_000, windowsHide: true },
    );
    return { startedAt, finishedAt: new Date().toISOString(), passed: true };
  } catch (error) {
    const steps = String(error.stderr ?? '')
      .split(/\r?\n/u)
      .filter((line) => /(?:STEP_FAILURE|RUN_FAILURE)/u.test(line))
      .slice(-4);
    return {
      startedAt,
      finishedAt: new Date().toISOString(),
      passed: false,
      steps,
    };
  }
}

const day = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const timestampDay = (offset) => day.format(Date.now() + offset * 86_400_000);

export async function runFullLoad({
  args,
  env,
  collector,
  runId,
  oltpContainer,
}) {
  assert.match(runId, /^[0-9a-f]{24}$/u);
  const smoke = args.includes('--smoke');
  const flags = args.filter((arg) => arg !== '--smoke');
  assert(
    args.length === flags.length + Number(smoke) &&
      flags.length === 2 &&
      flags[0] === '--out' &&
      isAbsolute(flags[1]),
    'Use m6-load --out <absolute evidence path outside the repository> [--smoke]',
  );
  const output = resolve(await realpath(dirname(flags[1])), basename(flags[1]));
  const outside = relative(root, output);
  assert(
    outside.startsWith('..' + sep) || isAbsolute(outside),
    'Full load evidence output must be outside the repository',
  );
  const guard = async () =>
    Promise.all([
      ownedImage(oltpContainer, runId),
      ownedImage(env.DAGSTER_CODE_CONTAINER, runId),
    ]);
  const [postgresImage, dagsterImage] = await guard();
  const device = JSON.parse(
    await docker([
      'info',
      '--format',
      '{"os":"{{.OSType}}","engine":"{{.ServerVersion}}","cpu":{{.NCPU}},"memoryBytes":{{.MemTotal}}}',
    ]),
  );
  const endpoints = {
    storefront: env.STOREFRONT_BASE_URL,
    admin: env.ADMIN_BASE_URL,
  };
  const counts = smoke
    ? { skus: 100, customers: 30, historicalOrders: 1000 }
    : { skus: 10000, customers: 10000, historicalOrders: 100000 };
  const password = randomBytes(32).toString('hex');
  const seed = await readSql('scale-seed.sql');
  const invariants = await readSql('invariants.sql');
  const seededAt = Date.now();
  sql(
    oltpContainer,
    runId,
    `\\set run_id '${runId}'\n` +
      `\\set password_hash '${await hashPassword(password)}'\n` +
      `\\set customer_count ${counts.customers}\n\\set sku_count ${counts.skus}\n` +
      `\\set order_count ${counts.historicalOrders}\n${seed}`,
  );
  const query = (text) => JSON.parse(sql(oltpContainer, runId, text));
  const before = query(invariants);
  assert.equal(before.skus, counts.skus);
  assert.equal(before.customers, counts.customers);
  assert.equal(before.orders, counts.historicalOrders);
  assert.equal(before.reconciliationErrors, 0);
  console.log(
    'PASS independent database counts and pre-load stock/obligation reconciliation',
    JSON.stringify(counts),
    Date.now() - seededAt,
    'ms',
  );

  const addresses = query(`
    SELECT json_agg(json_build_object('email', a.email_normalized, 'addressId', d.id,
      'addressVersion', d.version::text) ORDER BY a.email_normalized)
    FROM merchant.accounts a JOIN merchant.addresses d ON d.account_id=a.id AND d.is_default
    WHERE a.email_normalized ~ '^m6-customer-(0[1-9]|[12][0-9]|30)@example[.]test$';`);
  assert.equal(addresses.length, 30);
  const stocks = query(`
    SELECT json_agg(row_to_json(stock) ORDER BY stock.code) FROM (
      SELECT s.id, s.code, b.physical-b.reserved AS available
      FROM merchant.skus s JOIN merchant.inventory_balances b ON b.sku_id=s.id
      WHERE s.status='ACTIVE' ORDER BY s.code LIMIT 30) stock;`);
  assert.equal(stocks.length, 30);
  const active = new Map();
  const realm = (origin) => (origin === endpoints.admin ? 'admin' : 'shop');
  const signIn = async (origin, email, password) => {
    let response = await request(origin, '/auth/login', {
      body: { email, password },
    });
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      assert(Number.isInteger(seconds) && seconds > 0 && seconds <= 60);
      await response.body?.cancel();
      console.log(
        `Fixture login pacing: waiting ${seconds} seconds for the API window`,
      );
      await delay(seconds * 1000 + 1100);
      response = await request(origin, '/auth/login', {
        body: { email, password },
      });
    }
    const { accessToken, headers } = await session(response, realm(origin));
    active.set(email, headers);
    return { email, password, accessToken };
  };
  const renewSession = async (origin, email, deadline) => {
    const headers = active.get(email);
    assert(headers, 'Fixture session is outside this load run');
    const refreshed = await session(
      await request(origin, '/auth/refresh', {
        body: {},
        headers,
        deadline,
      }),
      realm(origin),
    );
    active.set(email, refreshed.headers);
    return { accessToken: refreshed.accessToken };
  };
  const operatorSession = await signIn(
    endpoints.admin,
    'm6-operator@example.test',
    env.MEC_DEMO_ADMIN_PASSWORD,
  );
  const customerSessions = [];
  for (const address of addresses) {
    customerSessions.push({
      ...address,
      ...(await signIn(endpoints.storefront, address.email, password)),
    });
  }
  for (let index = 0; index < 3; index += 1) {
    const [catalog, orders] = await Promise.all([
      api(endpoints.storefront, '/products?page=1&pageSize=20'),
      api(endpoints.admin, '/admin/orders?page=1&pageSize=20', {
        token: operatorSession.accessToken,
      }),
    ]);
    assert(
      catalog.items.length && orders.items.length,
      'Fixture data is unavailable through the browser proxies',
    );
  }

  const temp = await mkdtemp(join(await realpath(tmpdir()), 'mec-m6-load-'));
  const manifest = join(temp, 'fixture.json');
  const clientEvidence = join(temp, 'client.json');
  const runToken = randomBytes(32).toString('hex');
  let concurrent;
  try {
    await writeFile(
      manifest,
      JSON.stringify({
        schemaVersion: 1,
        runId,
        fixtureId: 'm6-fixture-' + runId,
        runTokenSha256: createHash('sha256').update(runToken).digest('hex'),
        seed: 'm6-scale-v1',
        cardinalities: counts,
        endpoints,
        operatorSession,
        customerSessions,
        stock: {
          controlled: true,
          stockedSkuIds: stocks.map(({ id }) => id),
          availableUnitsBySku: Object.fromEntries(
            stocks.map(({ id, available }) => [id, available]),
          ),
        },
      }),
      { flag: 'wx', mode: 0o600 },
    );
    const result = await runLoad(
      ['--out', clientEvidence, ...(smoke ? ['--smoke'] : [])],
      {
        M6_LOAD_FIXTURE: manifest,
        M6_LOAD_RUN_TOKEN: runToken,
      },
      {
        noteTrace: collector.note,
        renewSession,
        onStart() {
          console.log(
            `Starting ${smoke ? '30-second smoke' : '15-minute NFR-03 workload'} with 30 concurrent users`,
          );
          concurrent = delay(1000).then(() =>
            pipeline(env.DAGSTER_CODE_CONTAINER),
          );
        },
      },
    );
    await delay(1800);
    const traces = collector.finish();
    const overlap = await concurrent;
    await guard();
    const after = query(invariants);
    const finalPipeline = await pipeline(env.DAGSTER_CODE_CONTAINER);
    const latest = await renewSession(endpoints.admin, operatorSession.email);
    const warehouse = await api(
      endpoints.admin,
      `/analytics/orders?from=${timestampDay(-110)}&to=${timestampDay(1)}`,
      { token: latest.accessToken },
      [200, 503],
    );
    const warehouseOrders = (warehouse.items ?? []).reduce(
      (sum, row) => sum + Number(row.placed_orders),
      0,
    );
    const warehouseCollectedVnd = (warehouse.items ?? []).reduce(
      (sum, row) => sum + Number(row.collected_vnd),
      0,
    );
    const warehouseRefundedVnd = (warehouse.items ?? []).reduce(
      (sum, row) => sum + Number(row.refunded_vnd),
      0,
    );
    const selected = Object.values(result.workload.selectedOperations).reduce(
      (a, b) => a + b,
      0,
    );
    const { run_deadline: expired = 0, ...errors } =
      result.errors.classifiedCounts;
    const errorRate =
      Object.values(errors).reduce((a, b) => a + b, 0) /
      Math.max(selected - expired, 1);
    const coverage = ({ coverage: { registered, received } }) =>
      registered > 0 && received / registered >= 0.99;
    const placed = after.orders - before.orders;
    const passed = {
      database:
        after.reconciliationErrors === 0 &&
        after.skus === before.skus &&
        after.customers === before.customers &&
        after.collectedVnd === before.collectedVnd &&
        after.refundedVnd === before.refundedVnd &&
        placed > 0 &&
        placed >= result.workload.completedOperations.checkout &&
        placed <= result.clientRoundTrip.orderPlacement.count + expired,
      workload:
        errorRate < 0.01 &&
        result.errors.correctnessErrors === 0 &&
        Object.values(result.workload.completedOperations).every(
          (count) => count > 0,
        ),
      telemetry:
        coverage(traces.reads) &&
        coverage(traces.orderCreation) &&
        traces.reads.p95Ms <= 500 &&
        traces.orderCreation.p95Ms <= 1500,
      concurrentElt:
        overlap.passed &&
        overlap.startedAt < result.run.endedAt &&
        overlap.finishedAt > result.run.startedAt,
      published:
        finalPipeline.passed &&
        warehouse.state === 'current' &&
        Date.parse(warehouse.publication.cutoffAt) >=
          Date.parse(result.run.endedAt) &&
        warehouseOrders === after.orders &&
        warehouseCollectedVnd === after.collectedVnd &&
        warehouseRefundedVnd === after.refundedVnd,
    };
    const evidence = {
      format: 'm6-full-load-v1',
      run: result.run,
      device,
      images: { postgresImage, dagsterImage },
      memoryStorage: env.MEC_TEST_MEMORY_STORAGE === '1',
      warmupIterations: 3,
      before,
      after,
      workload: result.workload,
      clientRoundTrip: result.clientRoundTrip,
      errors: { ...result.errors, errorRate, expired },
      serverTelemetry: traces,
      overlap,
      finalPipeline,
      warehouse: {
        state: warehouse.state,
        cutoffAt: warehouse.publication?.cutoffAt,
        warehouseOrders,
        warehouseCollectedVnd,
        warehouseRefundedVnd,
      },
      passed,
      nfr03ThresholdsMet: !smoke && Object.values(passed).every(Boolean),
    };
    await writeFile(output, JSON.stringify(evidence, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
    console.log('M6 load evidence', output, JSON.stringify(passed));
    assert(
      Object.values(passed).every(Boolean),
      'Review the failed Full load checks in the evidence.',
    );
  } finally {
    await concurrent;
    for (const file of [manifest, clientEvidence]) {
      await unlink(file).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
    await rmdir(temp);
  }
}
