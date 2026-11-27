import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const suites = {
  m1: ['tests/e2e/m1/live.mjs'],
  m2: [
    'tests/integration/m2-live/run.mjs',
    'tests/e2e/m2/smoke.mjs',
    'tests/e2e/m2/journey.mjs',
  ],
  m3: [
    'tests/integration/m3-live/settings.mjs',
    'tests/integration/m3-live/cart-quote.mjs',
    'tests/e2e/m3/cart.mjs',
  ],
  'm4-provider': ['tests/integration/m4-provider-live/run.mjs'],
  'm4-commerce': ['tests/integration/m4-commerce/run.mjs'],
  'm4-browser': ['tests/e2e/m4/hosted.mjs'],
  'm4-returns': ['tests/e2e/m4/returns.mjs'],
  'm4-exceptions': ['tests/integration/m4-live-exceptions/run.mjs'],
  'm4-expiry': ['tests/integration/m4-live-expiry/run.mjs'],
  'm5-full': ['tests/integration/m5-live/run.mjs'],
  'm5-scheduled': ['tests/integration/m5-live/scheduled.mjs'],
  'm6-load': [],
  'm6-pg26': ['tests/e2e/m6-pg26/run.mjs'],
  'm6-proxy': ['tests/integration/m6-proxy-auth/run.mjs'],
};
const suite = process.argv[2];
assert(Object.hasOwn(suites, suite), 'Specify an Aspire Core test suite');
const scheduled = suite === 'm5-scheduled';
const load = suite === 'm6-load';
const pg26 = suite === 'm6-pg26';
const full =
  suite === 'm5-full' ||
  scheduled ||
  load ||
  pg26 ||
  (suite === 'm4-returns' && process.argv[3] === '--full');
const tester = ['m4-exceptions', 'm4-expiry', 'm6-pg26'].includes(suite);
const root = fileURLToPath(new URL('../../', import.meta.url));
const appHost = fileURLToPath(
  new URL('../../infra/apphost/apphost.mts', import.meta.url),
);
const volume = 'mec-rustfs-' + suite + '-' + randomBytes(12).toString('hex');
const env = {
  ...process.env,
  APP_PROFILE: full ? 'full' : 'core',
  MEC_S3_VOLUME: volume,
  MEC_TEST_MEMORY_STORAGE: pg26
    ? '1'
    : (process.env.MEC_TEST_MEMORY_STORAGE ?? '1'),
  MEC_DEMO_ADMIN_PASSWORD: randomBytes(32).toString('hex'),
  MEC_PROXY_TEST_JWT_KEY:
    suite === 'm6-proxy' ? randomBytes(32).toString('hex') : '',
  MEC_TEST_CATALOG_HISTORY:
    suite === 'm5-full' &&
    ['--history', '--acceptance'].includes(process.argv[3])
      ? '1'
      : '',
  MEC_TEST_ELT_CRASH:
    suite === 'm5-full' && process.argv[3] === '--acceptance' ? '1' : '',
  MEC_TEST_BI_PASSWORD:
    suite === 'm5-full' ? randomBytes(32).toString('hex') : '',
  MEC_TEST_PROVIDER_SECRET: tester ? randomBytes(32).toString('hex') : '',
  MERCHANT_JOB_POLL_MS: '1000',
  MEC_DEMO_MOCK_SESSION_WRITER: randomBytes(32).toString('hex'),
  MEC_DEMO_MOCK_TRANSACTION_READER: randomBytes(32).toString('hex'),
};

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 240_000,
    windowsHide: true,
    ...options,
  });
  assert.equal(result.status, 0, executable + ' ' + args[0] + ' failed');
  return result.stdout;
}

const flags = ['--non-interactive', '--nologo'];
const aspire = (...args) =>
  run('aspire', [...args, '--apphost', appHost, ...flags]);
const sessions = JSON.parse(
  run('aspire', ['ps', '--format', 'Json', ...flags]),
);
assert(
  !sessions.some(
    (session) =>
      typeof session.appHostPath === 'string' &&
      relative(appHost, session.appHostPath) === '',
  ),
  'Stop the existing Aspire session in this worktree first',
);
const volumes = run('docker', ['volume', 'ls', '--format', '{{.Name}}']).split(
  /\r?\n/u,
);
assert(!volumes.includes(volume), 'The test volume already exists');

const services = ['storefront', 'admin', 'merchant-api', 'mailpit'];
const jobs = ['demo-admin-init'];
if (
  [
    'm2',
    'm3',
    'm4-commerce',
    'm4-browser',
    'm4-returns',
    'm4-exceptions',
    'm4-expiry',
    'm5-full',
    'm5-scheduled',
    'm6-load',
    'm6-pg26',
    'm6-proxy',
  ].includes(suite)
) {
  services.push('object-storage');
  jobs.push('object-storage-init');
}
if (tester || suite === 'm4-returns') services.push('merchant-worker');
if (full) {
  services.push('dagster-web', 'metabase');
  jobs.push('analytics-init');
}
let launched = false;
let collector;
try {
  if (load) {
    const { startLoadCollector } =
      await import('../integration/m6-load/otlp.mjs');
    env.MEC_LOAD_OTLP_TOKEN = randomBytes(32).toString('hex');
    collector = await startLoadCollector({ token: env.MEC_LOAD_OTLP_TOKEN });
    env.MEC_LOAD_OTLP_ORIGIN = collector.origin;
  }
  launched = true;
  aspire('run', '--detach', '--isolated', '--no-build', '--format', 'Json');
  const deadline = Date.now() + (full ? 300_000 : 180_000);
  let resources;
  let readiness = '';
  while (Date.now() < deadline) {
    resources = new Map(
      JSON.parse(aspire('describe', '--format', 'Json')).resources.map(
        (resource) => [resource.displayName, resource],
      ),
    );
    for (const name of [
      ...services,
      ...jobs,
      ...(full ? ['dagster-code', 'dagster-daemon'] : []),
    ]) {
      const state = resources.get(name)?.state;
      assert(
        !['FailedToStart', 'Exited'].includes(state),
        name + ' could not start. Inspect its Aspire resource log.',
      );
    }
    if (
      services.every(
        (name) =>
          resources.get(name)?.state === 'Running' &&
          resources.get(name)?.healthStatus === 'Healthy',
      ) &&
      jobs.every((name) => resources.get(name)?.state === 'Finished')
    )
      break;
    readiness = [...resources.values()]
      .map((resource) =>
        [resource.displayName, resource.state, resource.healthStatus].join(' '),
      )
      .join(', ');
    resources = undefined;
    await delay(500);
  }
  assert(
    resources,
    'Aspire acceptance resources did not become healthy. ' + readiness,
  );
  const origin = (name) => {
    const value = resources
      .get(name)
      .urls.find(({ url }) => url.startsWith('http://')).url;
    const address = new URL(value);
    assert(['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname));
    return address.origin;
  };
  const browserEnv = {
    ...env,
    STOREFRONT_BASE_URL: origin('storefront'),
    ADMIN_BASE_URL: origin('admin'),
    MERCHANT_API_BASE_URL: origin('merchant-api'),
    MAILPIT_BASE_URL: origin('mailpit'),
    M2_STAFF_EMAIL: 'admin@example.test',
    M2_STAFF_PASSWORD: env.MEC_DEMO_ADMIN_PASSWORD,
    ...(['m4-browser', 'm4-returns'].includes(suite)
      ? { MEC_COMMERCE_FIXTURE_QUANTITY: '2' }
      : {}),
    ...(pg26 ? { OLTP_CONTAINER: resources.get('oltp-postgres').name } : {}),
    ...(full
      ? {
          MEC_COMMERCE_FIXTURE_QUANTITY: pg26 ? '1' : '2',
          MEC_TEST_ANALYTICS_BROWSER: '1',
          DAGSTER_CODE_CONTAINER: resources.get('dagster-code').name,
          DAGSTER_BASE_URL: origin('dagster-web'),
          METABASE_BASE_URL: origin('metabase'),
          METABASE_CONTAINER: resources.get('metabase').name,
        }
      : {}),
  };
  if (load) {
    const { runFullLoad } = await import('../integration/m6-load/full.mjs');
    await runFullLoad({
      args: process.argv.slice(3),
      env: browserEnv,
      collector,
      runId: volume.slice(-24),
      oltpContainer: resources.get('oltp-postgres').name,
    });
  }
  for (const script of suites[suite]) {
    run(process.execPath, [script], {
      env: browserEnv,
      stdio: 'inherit',
      timeout: scheduled
        ? 31 * 60_000
        : suite === 'm4-expiry'
          ? 20 * 60_000
          : pg26
            ? 600_000
            : 240_000,
    });
  }
  if (suite === 'm5-full' && process.argv[3] === '--acceptance') {
    const required = [
      ['merchant-api', 'mock-payment.webhook.dispatch'],
      ['merchant-worker', 'OrderPlaced notification'],
      ['dagster-elt', 'dagster.operational_pipeline.extract'],
    ];
    const deadline = Date.now() + 20_000;
    let missing;
    do {
      const spans = JSON.parse(
        aspire('otel', 'spans', '--format', 'Json', '--limit', '1000'),
      );
      const apiPosts = new Map();
      for (const { source, name, traceId } of spans) {
        if (source === 'merchant-api' && name === 'HTTP POST')
          apiPosts.set(traceId, (apiPosts.get(traceId) ?? 0) + 1);
      }
      missing = required.filter(
        ([service, expectedName]) =>
          !spans.some(
            ({ source, name, traceId, attributes }) =>
              source === service &&
              name === expectedName &&
              /^[0-9a-f]{32}$/u.test(traceId) &&
              (service === 'dagster-elt'
                ? Number(attributes?.['linked.order_trace_count']) > 0
                : (apiPosts.get(traceId) ?? 0) >=
                  (service === 'merchant-api' ? 2 : 1)),
          ),
      );
      if (missing.length) await delay(500);
    } while (missing.length && Date.now() < deadline);
    assert.deepEqual(
      missing,
      [],
      'Full dashboard is missing expected trace spans',
    );
    console.log(
      'PASS Full dashboard receives candidate API, worker and Dagster spans (identity linkage not verified)',
    );
  }
  if (suite === 'm4-browser') {
    const logs = aspire(
      'logs',
      'merchant-api',
      '--format',
      'Json',
      '--tail',
      '500',
    );
    assert(
      logs.includes('payment.webhook_signature_rejected'),
      'Missing redacted signature rejection audit',
    );
    assert(
      !logs.includes('pg10-do-not-log-body'),
      'Signature rejection logged the callback body',
    );
    console.log(
      'PASS PG-10 the live API emitted a redacted signature rejection audit',
    );
  }
  if (suite === 'm6-proxy') {
    for (const service of ['storefront', 'admin', 'merchant-api']) {
      const logs = aspire('logs', service, '--format', 'Json', '--tail', '500');
      for (const secret of [
        env.MEC_PROXY_TEST_JWT_KEY,
        env.MEC_DEMO_ADMIN_PASSWORD,
      ]) {
        assert(
          !logs.includes(secret),
          service + ' logged a synthetic fixture credential',
        );
      }
    }
    console.log(
      'PASS simulated deployment resources redact the scoped signing key and Admin credential',
    );
  }
} finally {
  await collector?.close();
  if (launched) {
    aspire('stop');
    const cleanupDeadline = Date.now() + 30_000;
    while (
      run('docker', ['ps', '-aq', '--filter', 'volume=' + volume]).trim() &&
      Date.now() < cleanupDeadline
    ) {
      await delay(500);
    }
    if (
      run('docker', ['volume', 'ls', '--format', '{{.Name}}'])
        .split(/\r?\n/u)
        .includes(volume)
    ) {
      run('docker', ['volume', 'rm', volume]);
    }
  }
}
