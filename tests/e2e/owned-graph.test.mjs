import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureGraph, containerIds } from './owned-graph.mjs';

const names = ['oltp-postgres', 'redis', 'mailpit', 'object-storage'];
const ids = names.map((_, i) => String(i + 1).repeat(64));
const runId = 'a'.repeat(24);
const resources = names.map((name) => ({
  displayName: name,
  name,
  resourceType: 'Container',
  state: 'Running',
}));
const inspect = (name) => ({
  Id: ids[names.indexOf(name)],
  State: { Running: true },
  Config: { Labels: { 'com.mec.e2e-run': runId } },
});
const capture = (changes = {}) =>
  captureGraph(
    changes.resources ?? resources,
    false,
    changes.inspect ?? inspect,
    runId,
    changes.baseline ?? new Set(),
    changes.labeled ?? ids,
    changes.all ?? ids,
  );

test('requires every declared Core container and matching unique Docker identities', () => {
  assert.deepEqual(capture(), new Set(ids));
  assert.throws(() => capture({ resources: resources.slice(1) }));
  assert.throws(() => capture({ resources: [...resources, resources[0]] }));
  assert.throws(() => capture({ baseline: new Set([ids[0]]) }));
  assert.throws(() => capture({ labeled: ids.slice(1) }));
  assert.throws(() => capture({ all: [...ids, 'f'.repeat(64)] }));
  assert.throws(() =>
    capture({
      inspect: () => ({
        Id: ids[0],
        State: { Running: true },
        Config: { Labels: {} },
      }),
    }),
  );
  assert.throws(() => containerIds(ids[0] + '\n' + ids[0]));
});

test('Full graph requires all nine distinct named and labeled containers', () => {
  const fullNames = [
    ...names,
    'analytics-postgres',
    'metabase',
    'dagster-code',
    'dagster-daemon',
    'dagster-web',
  ];
  const fullIds = fullNames.map((_, i) => (i + 1).toString(16).repeat(64));
  const graph = fullNames.map((name) => ({
    displayName: name,
    name,
    resourceType: 'Container',
    state: 'Running',
  }));
  const lookup = (name) => ({
    Id: fullIds[fullNames.indexOf(name)],
    State: { Running: true },
    Config: { Labels: { 'com.mec.e2e-run': runId } },
  });
  assert.deepEqual(
    captureGraph(graph, true, lookup, runId, new Set(), fullIds, fullIds),
    new Set(fullIds),
  );
  assert.throws(() =>
    captureGraph(
      graph.slice(1),
      true,
      lookup,
      runId,
      new Set(),
      fullIds,
      fullIds,
    ),
  );
  assert.throws(() =>
    captureGraph(
      graph,
      true,
      (name) =>
        name === 'dagster-web'
          ? { ...lookup(name), Config: { Labels: {} } }
          : lookup(name),
      runId,
      new Set(),
      fullIds,
      fullIds,
    ),
  );
  assert.throws(() =>
    captureGraph(
      graph,
      true,
      (name) =>
        name === 'dagster-web'
          ? { ...lookup(name), Id: 'e'.repeat(64) }
          : lookup(name),
      runId,
      new Set(),
      fullIds,
      fullIds,
    ),
  );
});

test('Full graph never adopts an unrepresented DCP tunnel container', () => {
  const fullNames = [
    ...names,
    'analytics-postgres',
    'metabase',
    'dagster-code',
    'dagster-daemon',
    'dagster-web',
  ];
  const fullIds = fullNames.map((_, i) => (i + 1).toString(16).repeat(64));
  const graph = fullNames.map((name) => ({
    displayName: name,
    name,
    resourceType: 'Container',
    state: 'Running',
  }));
  const lookup = (name) => ({
    Id: fullIds[fullNames.indexOf(name)],
    State: { Running: true },
    Config: { Labels: { 'com.mec.e2e-run': runId } },
  });
  const tunnelId = 'f'.repeat(64);
  const capture = (baseline, labeled, all) =>
    captureGraph(graph, true, lookup, runId, baseline, labeled, all);

  assert.deepEqual(
    capture(new Set([tunnelId]), fullIds, [...fullIds, tunnelId]),
    new Set(fullIds),
    'a pre-existing foreign tunnel is not adopted',
  );
  assert.throws(
    () => capture(new Set(), fullIds, [...fullIds, tunnelId]),
    /Unidentified new Docker container/u,
    'an unlabeled DCP tunnel fails closed',
  );
  assert.throws(
    () =>
      capture(new Set(), [...fullIds, tunnelId], [...fullIds, tunnelId]),
    /Aspire label set mismatch/u,
    'a tunnel with a spoofed run label is not adopted',
  );
});

test('a verified exited container does not prevent stopping the graph', () => {
  const stopped = resources.map((resource, i) =>
    i === 0 ? { ...resource, state: 'Exited' } : resource,
  );
  const inspectStopped = (name) =>
    name === names[0]
      ? { ...inspect(name), State: { Running: false } }
      : inspect(name);
  assert.deepEqual(
    capture({ resources: stopped, inspect: inspectStopped }),
    new Set(ids),
  );
  assert.throws(() => capture({ resources: stopped }));
});
