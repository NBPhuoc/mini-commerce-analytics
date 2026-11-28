import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, open, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRun } from '../aspire-recovery/runtime.mjs';
import {
  assertNoSecretsInOutput,
  hasNewSignal,
  inspectLogs,
  signalIdentities,
} from './signals.mjs';
import {
  cancellationCheckpoint,
  createCancellation,
  freshSensorFailure,
  freshSensorStale,
  releaseAlertLock,
  trackForwardMutation,
  verifyOwnedSession,
} from './ownership.mjs';
import {
  failureDiagnostic,
  freshnessBaselineDiagnostic,
} from './diagnostics.mjs';
import { paymentDiagnostic } from './payment-diagnostic.mjs';
import { inventoryDiagnostic } from './inventory-diagnostic.mjs';
import {
  deliveryBaselines,
  pipelineDiagnostic,
} from './pipeline-diagnostic.mjs';
import { withProviderRestore } from './provider-restore.mjs';
import {
  setCommerceCancellation,
  trackedCommerceFetch,
} from '../m3-live/cancellation.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const apphost = resolve(root, 'infra/apphost/apphost.mts');
let stage = 'authorization';
const lockPath = resolve(root, 'infra/apphost/.aspire/mec-recovery.lock');
let lock;
let run;
let launchCompleted = false;
let restorationSafe = true;
const cancellation = createCancellation();
const emit = (event) => {
  if (process.connected) process.send(event);
};
const pass = (name) => emit({ type: 'pass', name });
async function wait(ms) {
  cancellation.signal.throwIfAborted();
  await delay(ms, undefined, { signal: cancellation.signal });
  cancellation.signal.throwIfAborted();
}
async function checkpoint() {
  await cancellationCheckpoint(cancellation);
}
function restoreSafely(action) {
  try {
    return action();
  } catch (error) {
    restorationSafe = false;
    throw error;
  }
}
try {
  assert.equal(
    process.env.MEC_M6_ALERT_FULL,
    '1',
    'Full alert fixture requires explicit authorization',
  );
  assert(
    (await lstat(resolve(root, '.git'))).isFile(),
    'Dedicated worktree required',
  );
  await checkpoint();
  lock = await open(lockPath, 'wx');
  cancellation.signal.throwIfAborted();
  stage = 'graph startup';
  run = createRun();
  // The graph's lifetime is deliberately not tied to any individual HTTP request.
  const ctx = await run.start({
    signal: cancellation.signal,
    permit: () => cancellation.permit(),
  });
  launchCompleted = true;
  cancellation.signal.throwIfAborted();
  function cli(args) {
    const result = spawnSync('aspire', args, {
      cwd: root,
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    assert.equal(result.status, 0, 'Aspire CLI request failed');
    return result.stdout;
  }
  function sessions() {
    return JSON.parse(
      cli(['ps', '--format', 'Json', '--non-interactive', '--nologo']),
    ).filter(
      (item) =>
        typeof item.appHostPath === 'string' &&
        relative(apphost, item.appHostPath) === '',
    );
  }
  const session = ctx.session;
  function authorize() {
    verifyOwnedSession(sessions(), session);
  }
  authorize();
  function logs(resource) {
    authorize();
    return cli([
      'logs',
      resource,
      '--format',
      'Json',
      '--timestamps',
      '--tail',
      '1000',
      '--apphost',
      apphost,
      '--non-interactive',
      '--nologo',
    ]);
  }
  Object.assign(process.env, {
    STOREFRONT_BASE_URL: ctx.urls.storefront,
    ADMIN_BASE_URL: ctx.urls.admin,
    MERCHANT_API_BASE_URL: ctx.urls.api,
    MEC_DEMO_ADMIN_PASSWORD: ctx.adminPassword,
  });
  stage = 'cart and order';
  setCommerceCancellation(cancellation);
  const {
    admin,
    cookie,
    credentials,
    customer,
    placed,
    shop,
    sku,
    staff,
    stockRoute,
    call,
  } = await import('../m3-live/cart-quote.mjs');
  cancellation.signal.throwIfAborted();
  pass(
    'M3 carts, quantity race and quote with zero-price SKU and positive fee',
  );
  pass(
    'M3 order creation, original deadline, durable lookup/replay and one reservation',
  );
  const guestCartToken = /^guestCart=([^;]+)$/u.exec(cookie)?.[1];
  assert(guestCartToken, 'Expected the guest-cart cookie value');
  stage = 'initial pipeline publication';
  async function forwardDocker(args, options, beforeDispatch = () => {}) {
    return trackForwardMutation(cancellation, (markDispatched) =>
      ctx.dockerForward(args, options, {
        signal: cancellation.signal,
        permit: () => cancellation.permit(),
        beforeDispatch: () => {
          markDispatched();
          beforeDispatch();
        },
      }),
    );
  }
  const sqlArgs = [
    'exec',
    '-i',
    ctx.containers.oltp,
    'psql',
    '-X',
    '-U',
    'postgres',
    '-d',
    'mec',
    '-qAt',
    '-v',
    'ON_ERROR_STOP=1',
  ];
  const sql = (input) => {
    authorize();
    return ctx.docker(sqlArgs, { input });
  };
  async function forwardSql(input, beforeDispatch = () => {}) {
    authorize();
    return forwardDocker(sqlArgs, { input }, beforeDispatch);
  }
  authorize();
  await checkpoint();
  await forwardDocker(
    [
      'exec',
      '-i',
      ctx.containers.dagsterCode,
      'dagster',
      'job',
      'execute',
      '-m',
      'mec_elt.definitions',
      '-j',
      'operational_pipeline_job',
    ],
    undefined,
  );
  const publicationCompletedAt = Date.now();
  stage = 'payment order identifier';
  assert.match(placed.id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
  stage = 'payment order version query';
  const paymentOrderVersion = sql(
    `SELECT version::text FROM merchant.orders WHERE id='${placed.id}';`,
  );
  assert.match(paymentOrderVersion, /^\d+$/u);
  stage = 'payment provider login check';
  assert.equal(
    sql("SELECT rolcanlogin FROM pg_roles WHERE rolname='mock_runtime';"),
    't',
    'Mock provider must be enabled before payment injection',
  );
  let restoreStage = 'payment provider login restore';
  let providerChanged = false;
  const paymentKey = randomUUID();
  await withProviderRestore({
    run: async () => {
      stage = 'payment provider disable';
      await forwardSql(
        "ALTER ROLE mock_runtime NOLOGIN; SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename='mock_runtime' AND pid <> pg_backend_pid();",
        () => {
          providerChanged = true;
        },
      );
      await checkpoint();
      stage = 'payment attempt request';
      const payment = await call(
        shop,
        'POST',
        `/orders/${placed.id}/payment-attempts`,
        {
          token: customer.accessToken,
          body: { expectedVersion: paymentOrderVersion },
          key: paymentKey,
        },
      );
      cancellation.signal.throwIfAborted();
      stage = 'payment attempt response';
      assert.equal(
        payment.status,
        201,
        'Payment attempt should remain recoverable',
      );
      assert.equal(payment.data.attempt.status, 'VERIFYING');
      const paymentSignal = {
        event: 'payment.outcome_unknown',
        orderId: placed.id,
        attemptId: payment.data.attempt.id,
      };
      stage = 'payment alert log inspection';
      const deadline = Date.now() + 30000;
      let matched = false;
      do {
        matched = inspectLogs(logs('merchant-api'), paymentSignal, [
          cookie,
          guestCartToken,
          credentials.password,
          customer.accessToken,
          staff.accessToken,
          ctx.adminPassword,
        ]);
        if (!matched) await wait(500);
      } while (!matched && Date.now() < deadline);
      assert(
        matched,
        'Missing payment-exception alert correlated to the injected attempt',
      );
      pass('mock-provider outage produced a correlated payment alert');
    },
    restore: (failed) => {
      if (!providerChanged || cancellation.uncertain) return;
      try {
        sql('ALTER ROLE mock_runtime LOGIN;');
        restoreStage = 'payment provider login restore verification';
        assert.equal(
          sql("SELECT rolcanlogin FROM pg_roles WHERE rolname='mock_runtime';"),
          't',
          'Mock provider login was not restored',
        );
      } catch (error) {
        if (!failed) stage = restoreStage;
        throw error;
      }
    },
    reportRestoreFailure: (error) => {
      restorationSafe = false;
      emit(failureDiagnostic(restoreStage, error));
    },
    diagnose: async () => {
      if (stage === 'payment attempt request' && !cancellation.signal.aborted) {
        emit(
          await paymentDiagnostic({
            shop,
            api: ctx.urls.api,
            orderId: placed.id,
            key: paymentKey,
            sql,
            logs,
            secrets: [
              cookie,
              guestCartToken,
              credentials.password,
              customer.accessToken,
              staff.accessToken,
              ctx.adminPassword,
            ],
          }),
        );
      }
    },
  });
  cancellation.signal.throwIfAborted();
  stage = 'pipeline failure';
  async function failPipeline(canary) {
    const source = [
      'import json',
      'from dagster import DagsterInstance',
      'from mec_elt import definitions',
      `canary = json.loads(${JSON.stringify(JSON.stringify(canary))})`,
      'def fail_pipeline(**kwargs):',
      '    raise RuntimeError(canary)',
      'definitions.run_pipeline = fail_pipeline',
      'result = definitions.operational_pipeline_job.execute_in_process(',
      '    instance=DagsterInstance.get(), raise_on_error=False)',
      'assert not result.success',
      'print("M6_ALERT_RUN_ID=" + result.run_id, flush=True)',
    ].join('\n');
    const output = await forwardDocker(
      ['exec', '-i', ctx.containers.dagsterCode, 'python', '-'],
      { input: source, captureOutput: true },
    );
    stage = 'pipeline command output redaction';
    assertNoSecretsInOutput(output, [canary]);
    stage = 'pipeline run identifier';
    const runId = output.stdout.match(
      /^M6_ALERT_RUN_ID=([0-9a-f-]{36})$/mu,
    )?.[1];
    assert(runId, 'Dagster failure fixture did not return a safe run ID');
    return runId;
  }
  const pipelineCanary = 'm6-pipeline-' + randomBytes(16).toString('hex');
  authorize();
  const pipelineBaselines = deliveryBaselines(logs);
  const pipelineInjectedAt = Date.now();
  await checkpoint();
  const pipelineRunId = await failPipeline(pipelineCanary);
  const pipelineDeadline = Date.now() + 60000;
  let pipelineAlert = false;
  do {
    stage = 'pipeline alert log inspection';
    pipelineAlert = inspectLogs(
      logs('dagster-code'),
      { event: 'pipeline_failure', run_id: pipelineRunId },
      [pipelineCanary, staff.accessToken, ctx.adminPassword],
    );
    if (!pipelineAlert) await wait(500);
  } while (!pipelineAlert && Date.now() < pipelineDeadline);
  stage = 'pipeline alert deadline';
  if (!pipelineAlert && !cancellation.signal.aborted) {
    emit(
      await pipelineDiagnostic({
        runId: pipelineRunId,
        injectedAt: pipelineInjectedAt,
        baselines: pipelineBaselines,
        logs,
        secrets: [pipelineCanary, staff.accessToken, ctx.adminPassword],
        signal: cancellation.signal,
        request: async (query, variables) => {
          authorize();
          const response = await fetch(new URL('/graphql', ctx.urls.dagster), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query, variables }),
            signal: AbortSignal.any([
              cancellation.signal,
              AbortSignal.timeout(12000),
            ]),
          });
          if (!response.ok) throw new Error('Diagnostic query unavailable');
          return response.json();
        },
      }),
    );
  }
  assert(
    pipelineAlert,
    'Missing pipeline failure alert correlated to injected run',
  );
  pass('injected Dagster failure reached its correlated redacted alert');
  stage = 'inventory identifier';
  assert.match(sku.id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
  stage = 'inventory baseline';
  const before = JSON.parse(
    sql(
      `SELECT json_build_object('physical',physical,'version',version::text) FROM merchant.inventory_balances WHERE sku_id='${sku.id}';`,
    ),
  );
  assert(
    Number.isSafeInteger(before.physical) &&
      before.physical >= 0 &&
      /^\d+$/u.test(before.version),
  );
  const correlation = randomUUID();
  const canary = 'm6-alert-' + randomBytes(16).toString('hex');
  let attempted = false;
  stage = 'inventory invariant';
  try {
    await forwardSql(
      `BEGIN; ALTER TABLE merchant.inventory_balances DROP CONSTRAINT inventory_balances_quantities_check; UPDATE merchant.inventory_balances SET physical=-1 WHERE sku_id='${sku.id}'; COMMIT;`,
      () => {
        attempted = true;
      },
    );
    await checkpoint();
    const response = await trackedCommerceFetch(
      new URL('/api/v1' + stockRoute + '/adjustments', admin),
      {
        method: 'POST',
        headers: {
          Origin: admin.origin,
          Authorization: 'Bearer ' + staff.accessToken,
          'Content-Type': 'application/json',
          'Idempotency-Key': randomUUID(),
          'x-correlation-id': correlation,
        },
        body: JSON.stringify({
          deltaPhysical: 1,
          expectedVersion: before.version,
          reason: canary,
        }),
        signal: AbortSignal.timeout(12000),
      },
      { mutating: true },
    );
    cancellation.signal.throwIfAborted();
    stage = 'inventory adjustment response';
    assert.equal(
      response.status,
      500,
      'Corrupt inventory must fail the adjustment',
    );
    const deadline = Date.now() + 30000;
    let matched = false;
    let lastLogs;
    do {
      stage = 'inventory alert log inspection';
      lastLogs = logs('merchant-api');
      matched = inspectLogs(
        lastLogs,
        {
          event: 'inventory.invariant_violation',
          sku_id: sku.id,
          correlation_id: correlation,
        },
        [canary, staff.accessToken, ctx.adminPassword],
      );
      if (!matched) await wait(500);
    } while (!matched && Date.now() < deadline);
    if (!matched && !cancellation.signal.aborted)
      emit(
        inventoryDiagnostic(lastLogs, sku.id, correlation, [
          canary,
          staff.accessToken,
          ctx.adminPassword,
        ]),
      );
    stage = 'inventory alert deadline';
    assert(matched, 'Missing correlated inventory invariant resource log');
    stage = 'inventory rollback';
    assert.equal(
      sql(
        `SELECT physical || ':' || version::text FROM merchant.inventory_balances WHERE sku_id='${sku.id}';`,
      ),
      `-1:${before.version}`,
      'Failed adjustment must roll back',
    );
    pass('correlated inventory invariant signal and synthetic redaction');
  } finally {
    if (attempted && !cancellation.uncertain)
      restoreSafely(() => {
        sql(
          `BEGIN; UPDATE merchant.inventory_balances SET physical=${before.physical} WHERE sku_id='${sku.id}'; DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='merchant.inventory_balances'::regclass AND conname='inventory_balances_quantities_check') THEN ALTER TABLE merchant.inventory_balances ADD CONSTRAINT inventory_balances_quantities_check CHECK (physical >= 0 AND reserved >= 0 AND reserved <= physical); END IF; END $$; COMMIT;`,
        );
      });
  }
  stage = 'freshness baseline';
  authorize();
  const analyticsDatabase = ctx.docker([
    'exec',
    ctx.containers.analytics,
    'printenv',
    'POSTGRES_DB',
  ]);
  stage = 'freshness database identifier';
  assert.match(
    analyticsDatabase,
    /^analytics_[0-9a-f]{24}$/u,
    'Expected the owned Full graph analytics database',
  );
  const analyticsSqlArgs = [
    'exec',
    '-i',
    ctx.containers.analytics,
    'psql',
    '-X',
    '-U',
    'postgres',
    '-d',
    analyticsDatabase,
    '-qAt',
    '-v',
    'ON_ERROR_STOP=1',
  ];
  const analyticsSql = (input) => {
    authorize();
    return ctx.docker(analyticsSqlArgs, { input });
  };
  async function forwardAnalyticsSql(input, beforeDispatch = () => {}) {
    authorize();
    return forwardDocker(analyticsSqlArgs, { input }, beforeDispatch);
  }
  async function freshnessState(isBaseline = false) {
    if (isBaseline) stage = 'freshness sensor query';
    authorize();
    const response = await fetch(new URL('/graphql', ctx.urls.dagster), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query:
          '{ repositoriesOrError { __typename ... on RepositoryConnection { nodes { sensors { name sensorState { typeSpecificData { ... on SensorData { lastCursor } } ticks(limit: 1) { timestamp status } } } } } } }',
      }),
      signal: AbortSignal.any([
        cancellation.signal,
        AbortSignal.timeout(12000),
      ]),
    });
    cancellation.signal.throwIfAborted();
    if (isBaseline) stage = 'freshness sensor response';
    assert(response.ok, 'Dagster sensor query failed');
    const result = await response.json();
    cancellation.signal.throwIfAborted();
    if (isBaseline) stage = 'freshness sensor state';
    assert(
      !result.errors &&
        result.data?.repositoriesOrError?.__typename === 'RepositoryConnection',
      'Dagster sensor state unavailable',
    );
    const sensors = result.data.repositoriesOrError.nodes
      .flatMap((node) => node.sensors)
      .filter((sensor) => sensor.name === 'operational_pipeline_freshness');
    if (isBaseline) stage = 'freshness sensor count';
    assert.equal(sensors.length, 1, 'Expected one freshness sensor');
    return {
      cursor: sensors[0].sensorState.typeSpecificData?.lastCursor,
      tick: sensors[0].sensorState.ticks[0],
    };
  }
  const healthyDeadline = Date.now() + 360000;
  let baseline;
  do {
    baseline = await freshnessState(true);
    cancellation.signal.throwIfAborted();
    if (
      baseline.cursor === 'current' &&
      baseline.tick?.status === 'SKIPPED' &&
      Number.isFinite(baseline.tick.timestamp) &&
      baseline.tick.timestamp * 1000 >= publicationCompletedAt
    )
      break;
    await wait(2000);
  } while (Date.now() < healthyDeadline);
  stage = 'freshness baseline deadline';
  if (!(
    baseline.cursor === 'current' &&
    baseline.tick?.status === 'SKIPPED' &&
    Number.isFinite(baseline.tick.timestamp) &&
    baseline.tick.timestamp * 1000 >= publicationCompletedAt
  ))
    emit(freshnessBaselineDiagnostic(baseline, publicationCompletedAt));
  assert(
    baseline.cursor === 'current' &&
      baseline.tick?.status === 'SKIPPED' &&
      Number.isFinite(baseline.tick.timestamp) &&
      baseline.tick.timestamp * 1000 >= publicationCompletedAt,
    'Freshness sensor did not report healthy after publication',
  );
  stage = 'freshness publication run';
  const dagsterRunId = analyticsSql(
    "SELECT r.manifest->>'dagster_run_id' FROM published.status s JOIN ops.publication_runs r ON r.run_id = s.current_version;",
  );
  assert.match(dagsterRunId, /^[0-9a-f-]{36}$/u, 'Expected a Dagster run ID');
  const staleSignal = {
    event: 'pipeline_stale',
    reason: 'publication_stale',
    run_id: dagsterRunId,
  };
  stage = 'freshness signal baseline';
  const previousStaleSignals = signalIdentities(
    logs('dagster-code'),
    staleSignal,
  );
  stage = 'freshness stale flag';
  assert.equal(
    analyticsSql('SELECT stale FROM ops.publication_state WHERE singleton;'),
    'f',
    'Publication must be fresh before stale injection',
  );
  stage = 'stale publication';
  let staleChanged = false;
  try {
    const injectedAt = Date.now();
    await forwardAnalyticsSql(
      'UPDATE ops.publication_state SET stale = true WHERE singleton;',
      () => {
        staleChanged = true;
      },
    );
    const deadline = Date.now() + 360000;
    let matched = false;
    do {
      const state = await freshnessState();
      cancellation.signal.throwIfAborted();
      const snapshot = logs('dagster-code');
      inspectLogs(snapshot, staleSignal, [
        canary,
        staff.accessToken,
        ctx.adminPassword,
      ]);
      matched =
        freshSensorStale(state, injectedAt) &&
        hasNewSignal(snapshot, staleSignal, previousStaleSignals);
      if (!matched) await wait(2000);
    } while (!matched && Date.now() < deadline);
    assert(
      matched,
      'Missing new stale-publication alert correlated to its published run',
    );
    pass('injected stale publication produced a fresh correlated alert');
  } finally {
    if (staleChanged && !cancellation.uncertain)
      restoreSafely(() => {
        analyticsSql(
          'UPDATE ops.publication_state SET stale = false WHERE singleton;',
        );
        assert.equal(
          analyticsSql(
            'SELECT stale FROM ops.publication_state WHERE singleton;',
          ),
          'f',
          'Publication stale flag was not restored',
        );
      });
  }
  stage = 'publisher outage';
  assert.equal(
    analyticsSql(
      "SELECT rolcanlogin FROM pg_roles WHERE rolname='analytics_publisher';",
    ),
    't',
    'Publisher must initially be enabled',
  );
  const outageSignal = { event: 'pipeline_freshness_check_failed' };
  const previousOutageSignals = signalIdentities(
    logs('dagster-code'),
    outageSignal,
  );
  let publisherChanged = false;
  try {
    const injectedAt = Date.now();
    await forwardAnalyticsSql(
      "ALTER ROLE analytics_publisher NOLOGIN; SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename='analytics_publisher' AND pid <> pg_backend_pid();",
      () => {
        publisherChanged = true;
      },
    );
    const deadline = Date.now() + 360000;
    let matched = false;
    do {
      const state = await freshnessState();
      cancellation.signal.throwIfAborted();
      const snapshot = logs('dagster-code');
      inspectLogs(snapshot, outageSignal, [
        canary,
        staff.accessToken,
        ctx.adminPassword,
      ]);
      matched =
        freshSensorFailure(state, injectedAt) &&
        hasNewSignal(snapshot, outageSignal, previousOutageSignals);
      if (!matched) await wait(2000);
    } while (!matched && Date.now() < deadline);
    assert(
      matched,
      'Missing new publisher-failure alert after independent sensor evaluation',
    );
    pass(
      'publisher outage produced a fresh Dagster alert without stopping event storage',
    );
  } finally {
    if (publisherChanged && !cancellation.uncertain)
      restoreSafely(() => {
        analyticsSql('ALTER ROLE analytics_publisher LOGIN;');
        assert.equal(
          analyticsSql(
            "SELECT rolcanlogin FROM pg_roles WHERE rolname='analytics_publisher';",
          ),
          't',
          'Publisher login was not restored',
        );
      });
  }
} catch (error) {
  emit(failureDiagnostic(stage, error));
  process.exitCode = 1;
} finally {
  let safe = !lock;
  try {
    if (lock) {
      safe = await releaseAlertLock({
        cleanup: () => run?.cleanup(),
        close: () => lock.close(),
        remove: () => rm(lockPath, { force: true }),
        restore: async () => {
          try {
            const retainedLock = await open(lockPath, 'wx');
            await retainedLock.close();
          } catch (error) {
            if (error?.code !== 'EEXIST') throw error;
          }
        },
        launchCompleted,
        launchAttempted: run?.launchAttempted ?? false,
        cancellation,
        restorationSafe: () => restorationSafe,
      });
    }
  } catch (error) {
    emit(failureDiagnostic('cleanup', error));
    process.exitCode = 1;
  }
  if (cancellation.signal.aborted && !process.exitCode) {
    emit(failureDiagnostic(stage, cancellation.signal.reason));
    process.exitCode = 1;
  }
  if (!safe) process.exitCode = 1;
  emit({ type: 'cleanup', safe });
  cancellation.dispose();
}
