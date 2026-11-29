import { hasNewSignal, inspectLogs, signalIdentities } from './signals.mjs';

const deliverySignal = {
  event: 'pipeline_failure_delivery_check_failed',
  job: 'operational_pipeline_job',
};
const routes = ['dagster-code', 'dagster-daemon'];
const query = `query PipelineDiagnostic($id: ID!) {
  runOrError(runId: $id) { __typename ... on Run { runId jobName status } }
  repositoriesOrError { __typename ... on RepositoryConnection { nodes { sensors {
    name sensorState { status ticks(limit: 1) { timestamp status } }
  } } } }
}`;

function rootAvailable(result, root) {
  return !result.errors?.some(
    (error) => !Array.isArray(error.path) || error.path[0] === root,
  );
}

// Baselines are retained only in memory. Absence in a bounded log tail is not proof
// of absence, and the delivery-check signal has no run identifier.
export function deliveryBaselines(logs) {
  return Object.fromEntries(
    routes.map((route) => {
      try {
        return [route, signalIdentities(logs(route), deliverySignal)];
      } catch {
        return [route, null];
      }
    }),
  );
}

export async function pipelineDiagnostic({
  request,
  logs,
  runId,
  injectedAt,
  secrets,
  baselines,
  signal,
}) {
  let run = 'unavailable';
  let sensor = 'unavailable';
  let tick = 'unavailable';
  try {
    const result = await request(query, { id: runId });
    if (
      rootAvailable(result, 'runOrError') &&
      result.data?.runOrError?.__typename === 'Run'
    ) {
      const found = result.data.runOrError;
      run =
        found.runId === runId && found.jobName === 'operational_pipeline_job'
          ? found.status === 'FAILURE'
            ? 'failed'
            : 'other-status'
          : 'mismatch';
    } else if (
      rootAvailable(result, 'runOrError') &&
      result.data?.runOrError?.__typename === 'RunNotFoundError'
    ) {
      run = 'not-found';
    }
    if (
      rootAvailable(result, 'repositoriesOrError') &&
      result.data?.repositoriesOrError?.__typename === 'RepositoryConnection'
    ) {
      const sensors = result.data.repositoriesOrError.nodes
        .flatMap((node) => node.sensors)
        .filter(
          (item) => item.name === 'operational_pipeline_failure_delivery',
        );
      if (sensors.length === 1) {
        const state = sensors[0].sensorState;
        sensor = ['RUNNING', 'STOPPED'].includes(state.status)
          ? state.status
          : 'unknown';
        const latest = state.ticks[0];
        if (!latest) tick = 'none';
        else if (!Number.isFinite(latest.timestamp)) tick = 'unknown';
        // This bound precedes dispatch, so later ticks can still precede failure.
        else if (latest.timestamp * 1000 < injectedAt) tick = 'before-dispatch';
        else
          tick = ['STARTED', 'SKIPPED', 'SUCCESS', 'FAILURE'].includes(
            latest.status,
          )
            ? `since-dispatch-bound-${latest.status}`
            : 'unknown';
      }
    }
  } catch {
    // Query errors are deliberately withheld; independent route checks still run.
  }
  signal?.throwIfAborted();
  const observed = Object.fromEntries(
    routes.map((route) => {
      signal?.throwIfAborted();
      try {
        const raw = logs(route);
        const matched = inspectLogs(
          raw,
          {
            event: 'pipeline_failure',
            job: 'operational_pipeline_job',
            run_id: runId,
          },
          secrets,
        );
        const delivery =
          baselines[route] === null
            ? 'unavailable'
            : hasNewSignal(raw, deliverySignal, baselines[route])
              ? 'observed'
              : 'not-observed';
        return [
          route,
          { alert: matched ? 'matched' : 'not-observed', delivery },
        ];
      } catch {
        return [route, { alert: 'unavailable', delivery: 'unavailable' }];
      }
    }),
  );
  return {
    type: 'pipeline',
    run,
    sensor,
    tick,
    codeAlert: observed['dagster-code'].alert,
    daemonAlert: observed['dagster-daemon'].alert,
    codeDelivery: observed['dagster-code'].delivery,
    daemonDelivery: observed['dagster-daemon'].delivery,
  };
}
