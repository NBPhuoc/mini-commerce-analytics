import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startupDiagnostics } from './m1/startup-diagnostics.mjs';
import { parseM1Owner } from './m1-owner.mjs';
import {
  captureGraph,
  containerIds,
  inspectTestVolume,
} from './owned-graph.mjs';
import {
  assertNoAppHostSession,
  assertOwnedSession,
  refuseUnsafeSessionInventory,
  validateOwnedSession,
} from './owned-aspire.mjs';
import {
  boundedCleanup,
  closeProofCollector,
  finishWithCleanup,
} from './owned-aspire-cleanup.mjs';
import {
  acquireRecoveryLock,
  assertRecoveryLockCurrent,
  releaseRecoveryLock,
} from '../integration/aspire-recovery/recovery-lock.mjs';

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
const connectedAcceptance =
  suite === 'm5-full' && process.argv[3] === '--acceptance';
const pg26 = suite === 'm6-pg26';
const full =
  suite === 'm5-full' ||
  scheduled ||
  load ||
  pg26 ||
  (suite === 'm4-returns' && process.argv[3] === '--full');
const tester = ['m4-exceptions', 'm4-expiry', 'm6-pg26'].includes(suite);
const root = fileURLToPath(new URL('../../', import.meta.url));
const appHostArgument = 'infra/apphost/apphost.mts';
const appHost = fileURLToPath(
  new URL('../../infra/apphost/apphost.mts', import.meta.url),
);
const volume = 'mec-rustfs-' + suite + '-' + randomBytes(12).toString('hex');
const env = {
  ...process.env,
  APP_PROFILE: full ? 'full' : 'core',
  MEC_S3_VOLUME: volume,
  MEC_TEST_MEMORY_STORAGE:
    pg26 || suite === 'm1' ? '1' : (process.env.MEC_TEST_MEMORY_STORAGE ?? '1'),
  MEC_DEMO_ADMIN_PASSWORD: randomBytes(32).toString('hex'),
  MEC_RESET_DELIVERY_KEY: randomBytes(32).toString('hex'),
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
    shell: process.platform === 'win32' && executable === 'aspire',
    ...options,
  });
  if (result.error?.code === 'ENOENT') {
    const error = new Error(executable + ' could not be started');
    error.code = 'ENOENT';
    throw error;
  }
  assert.equal(result.status, 0, executable + ' ' + args[0] + ' failed');
  return result.stdout;
}

const flags = ['--non-interactive', '--nologo'];
const aspire = (...args) =>
  run('aspire', [...args, '--apphost', appHostArgument, ...flags]);
const sessions = (options) =>
  full
    ? refuseUnsafeSessionInventory()
    : JSON.parse(run('aspire', ['ps', '--format', 'Json', ...flags], options));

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
if (tester || suite === 'm1' || suite === 'm4-returns')
  services.push('merchant-worker');
if (full) {
  services.push('dagster-web', 'metabase');
  jobs.push('analytics-init');
}
let launched = false;
let starting = false;
let launchUncertain = false;
let ownedSession;
let primaryError;
let baselineContainers;
let baselineVolumes;
let volumeUncertain = false;
let volumeIdentity;
const volumeToken = randomBytes(24).toString('hex');
let collector;
let proofCollector;

function collectorMessage(child, command) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off('message', message);
      child.off('error', error);
      child.off('exit', exit);
    };
    const message = (value) => {
      cleanup();
      resolve(value);
    };
    const error = (value) => {
      cleanup();
      reject(value);
    };
    const exit = (code) => error(new Error(`Trace collector exited: ${code}`));
    const timer = setTimeout(
      () => error(new Error('Trace collector timed out')),
      10_000,
    );
    child.once('message', message);
    child.once('error', error);
    child.once('exit', exit);
    if (command)
      child.send(command, (err) => {
        if (err) error(err);
      });
  });
}
const lockPath = resolve(root, 'infra/apphost/.aspire/mec-recovery.lock');
await mkdir(dirname(lockPath), { recursive: true });
const lock = await acquireRecoveryLock(lockPath);
try {
  assertNoAppHostSession(sessions(), appHost);
  baselineContainers = new Set(
    containerIds(run('docker', ['ps', '-aq', '--no-trunc'])),
  );
  const volumes = run('docker', [
    'volume',
    'ls',
    '--format',
    '{{.Name}}',
  ]).split(/\r?\n/u);
  baselineVolumes = new Set(volumes.filter(Boolean));
  assert(!volumes.includes(volume), 'The test volume already exists');
  if (load) {
    const { startLoadCollector } =
      await import('../integration/m6-load/otlp.mjs');
    env.MEC_LOAD_OTLP_TOKEN = randomBytes(32).toString('hex');
    collector = await startLoadCollector({ token: env.MEC_LOAD_OTLP_TOKEN });
    env.MEC_LOAD_OTLP_ORIGIN = collector.origin;
  }
  if (connectedAcceptance) {
    env.MEC_LOAD_OTLP_TOKEN = randomBytes(32).toString('hex');
    proofCollector = fork(
      fileURLToPath(
        new URL(
          '../integration/m6-load/collector-process.mjs',
          import.meta.url,
        ),
      ),
      [],
      {
        env,
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      },
    );
    const ready = await collectorMessage(proofCollector);
    env.MEC_LOAD_OTLP_ORIGIN = ready.origin;
  }
  if (env.MEC_TEST_MEMORY_STORAGE !== '1') {
    volumeUncertain = true;
    assert.equal(
      run('docker', [
        'volume',
        'create',
        '--label',
        'com.mec.e2e-volume=' + volumeToken,
        volume,
      ]).trim(),
      volume,
      'Invalid created volume',
    );
    volumeIdentity = inspectTestVolume(
      run('docker', ['volume', 'inspect', volume]),
      volume,
      volumeToken,
    );
    volumeUncertain = false;
  }
  starting = true;
  launchUncertain = true;
  try {
    ownedSession = validateOwnedSession(
      JSON.parse(
        aspire(
          'run',
          '--detach',
          '--isolated',
          '--no-build',
          '--format',
          'Json',
        ),
      ),
      appHost,
    );
  } catch (error) {
    if (error?.code === 'ENOENT') launchUncertain = false;
    throw error;
  }
  assertOwnedSession(sessions(), ownedSession, appHost);
  launchUncertain = false;
  launched = true;
  const deadline = Date.now() + (full ? 300_000 : 180_000);
  let resources;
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
    resources = undefined;
    await delay(500);
  }
  assert(resources, 'Aspire acceptance resources did not become healthy.');
  starting = false;
  const origin = (name) => {
    const value = resources
      .get(name)
      .urls.find(({ url }) => url.startsWith('http://')).url;
    const address = new URL(value);
    assert(['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname));
    return address.origin;
  };
  let m1Postgres;
  if (suite === 'm1') {
    const name = resources.get('oltp-postgres')?.name;
    assert(typeof name === 'string' && /^[a-z0-9][a-z0-9_.-]+$/iu.test(name));
    m1Postgres = parseM1Owner(
      run('docker', [
        'inspect',
        '--format',
        '{{.Id}} {{.State.Running}} {{index .Config.Labels "com.mec.m1-run"}}',
        name,
      ]),
      volume.slice(-24),
    );
  }
  const browserEnv = {
    ...env,
    STOREFRONT_BASE_URL: origin('storefront'),
    ADMIN_BASE_URL: origin('admin'),
    MERCHANT_API_BASE_URL: origin('merchant-api'),
    MAILPIT_BASE_URL: origin('mailpit'),
    M2_STAFF_EMAIL: 'admin@example.test',
    M2_STAFF_PASSWORD: env.MEC_DEMO_ADMIN_PASSWORD,
    ...(m1Postgres
      ? { MEC_M1_POSTGRES_ID: m1Postgres, MEC_M1_RUN_ID: volume.slice(-24) }
      : {}),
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
  let tracedOrderId;
  for (const script of suites[suite]) {
    if (connectedAcceptance) {
      tracedOrderId = await new Promise((resolve, reject) => {
        const child = fork(
          fileURLToPath(
            new URL(
              '../integration/m6-load/full-trace-fixture.mjs',
              import.meta.url,
            ),
          ),
          [],
          {
            cwd: root,
            env: browserEnv,
            stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
            timeout: 240_000,
          },
        );
        const messages = [];
        child.on('message', (message) => messages.push(message));
        child.once('error', reject);
        child.once('close', (code, signal) => {
          if (
            code !== 0 ||
            signal ||
            messages.length !== 1 ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(
              messages[0]?.orderId ?? '',
            )
          ) {
            reject(
              new Error(
                'Full trace fixture failed or did not identify exactly one order',
              ),
            );
            return;
          }
          resolve(messages[0].orderId);
        });
      });
      continue;
    }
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
  if (connectedAcceptance) {
    const { connectedTrace } =
      await import('../integration/m6-load/connected-trace.mjs');
    const container = resources.get('oltp-postgres').name;
    assert(/^[a-z0-9][a-z0-9_.-]+$/iu.test(container));
    const candidates = JSON.parse(
      run('docker', [
        'exec',
        container,
        'psql',
        '-X',
        '-U',
        'postgres',
        '-d',
        'mec',
        '-qAt',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        `SELECT COALESCE(json_agg(json_build_object('traceparent', e.traceparent, 'revision', j.revision::text)), '[]'::json)
       FROM merchant.business_events e JOIN merchant.change_journal j
       ON j.entity='order' AND j.entity_key=e.order_id::text AND j.version=e.aggregate_version
       WHERE e.event_type='OrderPlaced' AND e.traceparent IS NOT NULL
         AND e.order_id='${tracedOrderId}'::uuid`,
      ]),
    );
    assert.equal(
      candidates.length,
      1,
      'The Full fixture order must have exactly one traced OrderPlaced journal revision',
    );
    const deadline = Date.now() + 30_000;
    let connected = false;
    do {
      const snapshot = collectorMessage(proofCollector, 'snapshot');
      connected = connectedTrace((await snapshot).spans, candidates);
      if (!connected) await delay(500);
    } while (!connected && Date.now() < deadline);
    assert(
      connected,
      'Full fixture did not export one connected checkout, worker, authenticated callback and exact Dagster journal revision',
    );
    console.log(
      'PASS Full connected checkout, worker, provider callback and exact Dagster revision',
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
} catch (error) {
  primaryError = error;
  if (starting && launched) {
    try {
      const diagnostic = (...args) =>
        run('aspire', [...args, '--apphost', appHostArgument, ...flags], {
          timeout: 10_000,
        });
      for (const line of startupDiagnostics(
        () => diagnostic('describe', '--format', 'Json'),
        (name) => diagnostic('logs', name, '--format', 'Json', '--tail', '500'),
      )) {
        console.error(line);
      }
    } catch {
      console.error('Aspire startup diagnostics: unavailable');
    }
  }
} finally {
  await finishWithCleanup(
    lock,
    [
      async () => {
        if (!collector) return;
        const closing = collector.close();
        try {
          await boundedCleanup(() => closing, 'Collector cleanup');
        } catch {
          collector.closeConnections();
          await boundedCleanup(() => closing, 'Collector termination');
        }
      },
      () => closeProofCollector(proofCollector),
      async () => {
        assert(!launchUncertain, 'Aspire launch outcome is uncertain');
        assert(!volumeUncertain, 'Test volume creation outcome is uncertain');
        if (!launched && !volumeIdentity) return;
        const cleanupDeadline = Date.now() + 30_000;
        const remaining = () => {
          const timeout = cleanupDeadline - Date.now();
          assert(timeout > 0, 'Aspire graph cleanup timed out');
          return timeout;
        };
        const cleanupSessions = () => sessions({ timeout: remaining() });
        const dockerCleanup = (...args) =>
          run('docker', args, { timeout: remaining() });
        if (launched) {
          assertOwnedSession(cleanupSessions(), ownedSession, appHost);
          const graphFilter = 'label=com.mec.e2e-run=' + volume.slice(-24);
          const listContainers = (...args) =>
            containerIds(dockerCleanup('ps', '-aq', '--no-trunc', ...args));
          const graph = JSON.parse(
            run(
              'aspire',
              [
                'describe',
                '--format',
                'Json',
                '--apphost',
                appHostArgument,
                ...flags,
              ],
              { timeout: remaining() },
            ),
          );
          const captured = captureGraph(
            graph.resources,
            full,
            (name) => {
              const items = JSON.parse(dockerCleanup('inspect', name));
              assert(
                Array.isArray(items) && items.length === 1,
                'Invalid container inspection',
              );
              return items[0];
            },
            volume.slice(-24),
            baselineContainers,
            listContainers('--filter', graphFilter),
            listContainers(),
          );
          assertOwnedSession(cleanupSessions(), ownedSession, appHost);
          run('aspire', ['stop', '--apphost', appHostArgument, ...flags], {
            timeout: remaining(),
          });
          await assertRecoveryLockCurrent(lock);
          while (true) {
            const all = listContainers();
            const labeled = listContainers('--filter', graphFilter);
            const newIds = all.filter((id) => !baselineContainers.has(id));
            assert(
              newIds.every((id) => captured.has(id)) &&
                labeled.every((id) => captured.has(id)),
              'Unidentified new Docker container',
            );
            if (newIds.length === 0 && labeled.length === 0) break;
            await delay(Math.min(250, remaining()));
          }
        }
        assertNoAppHostSession(cleanupSessions(), appHost);
        const remainingVolumes = dockerCleanup(
          'volume',
          'ls',
          '--format',
          '{{.Name}}',
        )
          .split(/\r?\n/u)
          .filter(Boolean);
        assert(
          [...baselineVolumes].every((name) => remainingVolumes.includes(name)),
          'Pre-existing Docker volume is missing',
        );
        assert(
          remainingVolumes.every(
            (name) =>
              baselineVolumes.has(name) || (volumeIdentity && name === volume),
          ),
          'Unidentified new Docker volume remains',
        );
        if (volumeIdentity) {
          const current = inspectTestVolume(
            dockerCleanup('volume', 'inspect', volume),
            volume,
            volumeToken,
          );
          assert.deepEqual(
            current,
            volumeIdentity,
            'Test volume metadata changed',
          );
          assert.equal(
            containerIds(
              dockerCleanup(
                'ps',
                '-aq',
                '--no-trunc',
                '--filter',
                'volume=' + volume,
              ),
            ).length,
            0,
            'Test volume is still attached',
          );
          // Docker exposes no immutable volume ID; this requires exclusive Docker access.
          await assertRecoveryLockCurrent(lock);
          dockerCleanup('volume', 'rm', volume);
          assert(
            !dockerCleanup('volume', 'ls', '--format', '{{.Name}}')
              .split(/\r?\n/u)
              .includes(volume),
            'Test volume remains',
          );
        } else {
          assert(
            !dockerCleanup('volume', 'ls', '--format', '{{.Name}}')
              .split(/\r?\n/u)
              .includes(volume),
            'Unexpected test volume',
          );
        }
      },
    ],
    primaryError,
    releaseRecoveryLock,
  );
}
