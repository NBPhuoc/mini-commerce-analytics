import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deliveryBaselines,
  pipelineDiagnostic,
} from './pipeline-diagnostic.mjs';
import { safeOutput } from './safe-output.mjs';

const runId = '12345678-1234-1234-1234-123456789abc';
const secret = 'synthetic-secret-canary';
const record = (content, timestamp = '2026-01-01T00:00:00Z') => ({
  timestamp,
  resourceName: 'dagster-daemon',
  content: JSON.stringify(content),
});
const delivery = record({
  event: 'pipeline_failure_delivery_check_failed',
  job: 'operational_pipeline_job',
});
const result = (tick = { timestamp: 101, status: 'SKIPPED' }) => ({
  data: {
    runOrError: {
      __typename: 'Run',
      runId,
      jobName: 'operational_pipeline_job',
      status: 'FAILURE',
      secret,
    },
    repositoriesOrError: {
      __typename: 'RepositoryConnection',
      nodes: [
        {
          sensors: [
            {
              name: 'operational_pipeline_failure_delivery',
              sensorState: { status: 'RUNNING', ticks: tick ? [tick] : [] },
            },
          ],
        },
      ],
    },
  },
});

test('reports persisted failure, fresh tick and exact correlated route without exposing run data', async () => {
  const before = {
    'dagster-code': JSON.stringify([]),
    'dagster-daemon': JSON.stringify([delivery]),
  };
  const baselines = deliveryBaselines((route) => before[route]);
  const after = {
    'dagster-code': JSON.stringify([
      record({
        event: 'pipeline_failure',
        job: 'operational_pipeline_job',
        run_id: 'other',
      }),
    ]),
    'dagster-daemon': JSON.stringify([
      delivery,
      record({
        event: 'pipeline_failure',
        job: 'operational_pipeline_job',
        run_id: runId,
      }),
      record(
        {
          event: 'pipeline_failure_delivery_check_failed',
          job: 'operational_pipeline_job',
        },
        '2026-01-01T00:00:01Z',
      ),
    ]),
  };
  const diagnostic = await pipelineDiagnostic({
    request: async () => result(),
    logs: (route) => after[route],
    runId,
    injectedAt: 100000,
    secrets: [secret],
    baselines,
  });
  assert.deepEqual(diagnostic, {
    type: 'pipeline',
    run: 'failed',
    sensor: 'RUNNING',
    tick: 'since-dispatch-bound-SKIPPED',
    codeAlert: 'not-observed',
    daemonAlert: 'matched',
    codeDelivery: 'not-observed',
    daemonDelivery: 'observed',
  });
  const output = safeOutput(diagnostic);
  assert.match(output, /^M6_ALERT_PIPELINE_DIAGNOSTIC /u);
  assert(!output.includes(runId));
  assert(!output.includes(secret));
  assert.equal(safeOutput({ ...diagnostic, extra: secret }), null);
  assert.equal(safeOutput({ ...diagnostic, tick: secret }), null);
});

test('distinguishes stale and missing ticks, failed queries, redaction and missing baselines', async () => {
  const baselines = deliveryBaselines(() => {
    throw new Error(secret);
  });
  const options = {
    logs: () => JSON.stringify([]),
    runId,
    injectedAt: 100000,
    secrets: [secret],
    baselines,
  };
  const old = await pipelineDiagnostic({
    ...options,
    request: async () => result({ timestamp: 99, status: 'FAILURE' }),
  });
  assert.equal(old.tick, 'before-dispatch');
  assert.equal(old.codeDelivery, 'unavailable');
  const none = await pipelineDiagnostic({
    ...options,
    request: async () => result(null),
  });
  assert.equal(none.tick, 'none');
  const unavailable = await pipelineDiagnostic({
    ...options,
    request: async () => {
      throw new Error(secret);
    },
    logs: () => JSON.stringify([record({ message: secret })]),
  });
  assert.equal(unavailable.run, 'unavailable');
  assert.equal(unavailable.sensor, 'unavailable');
  assert.equal(unavailable.codeAlert, 'unavailable');
  assert(!safeOutput(unavailable).includes(secret));
});

test('preserves independent GraphQL roots and treats ticks after the dispatch bound conservatively', async () => {
  const baselines = deliveryBaselines(() => JSON.stringify([]));
  const options = {
    logs: () => JSON.stringify([]),
    runId,
    injectedAt: 100000,
    secrets: [secret],
    baselines,
  };
  const partial = result({ timestamp: 100, status: 'SUCCESS' });
  const sensorError = await pipelineDiagnostic({
    ...options,
    request: async () => ({
      ...partial,
      errors: [{ path: ['repositoriesOrError', 'nodes'], message: secret }],
    }),
  });
  assert.equal(sensorError.run, 'failed');
  assert.equal(sensorError.sensor, 'unavailable');
  assert(!safeOutput(sensorError).includes(secret));
  const runError = await pipelineDiagnostic({
    ...options,
    request: async () => ({
      ...partial,
      errors: [{ path: ['runOrError'], message: secret }],
    }),
  });
  assert.equal(runError.run, 'unavailable');
  assert.equal(runError.tick, 'since-dispatch-bound-SUCCESS');
  const unscopedError = await pipelineDiagnostic({
    ...options,
    request: async () => ({ ...partial, errors: [{ message: secret }] }),
  });
  assert.equal(unscopedError.run, 'unavailable');
  assert.equal(unscopedError.sensor, 'unavailable');
});
