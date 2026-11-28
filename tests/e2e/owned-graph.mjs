import assert from 'node:assert/strict';

const idPattern = /^[0-9a-f]{64}$/u;
const core = ['oltp-postgres', 'redis', 'mailpit', 'object-storage'];
const extra = [
  'analytics-postgres',
  'metabase',
  'dagster-code',
  'dagster-daemon',
  'dagster-web',
];

export function containerIds(output) {
  const ids = output.trim() ? output.trim().split(/\s+/u) : [];
  assert(
    ids.every((id) => idPattern.test(id)) && new Set(ids).size === ids.length,
    'Invalid Docker container identity',
  );
  return ids;
}

export function captureGraph(
  resources,
  full,
  inspect,
  runId,
  baseline,
  labeled,
  all,
) {
  assert(Array.isArray(resources), 'Invalid Aspire resources');
  const expected = full ? [...core, ...extra] : core;
  const containers = resources.filter(
    (resource) => resource?.resourceType === 'Container',
  );
  assert(
    containers.length === expected.length,
    'Incomplete Aspire container graph',
  );
  const names = new Set();
  const ids = new Set();
  for (const resource of containers) {
    assert(
      expected.includes(resource.displayName) &&
        !names.has(resource.displayName),
      'Unexpected Aspire container',
    );
    assert(
      ['Running', 'Exited'].includes(resource.state) &&
        typeof resource.name === 'string' &&
        /^[a-z0-9][a-z0-9_.-]+$/iu.test(resource.name),
      'Aspire container identity unavailable',
    );
    names.add(resource.displayName);
    const item = inspect(resource.name);
    assert(
      idPattern.test(item?.Id ?? '') &&
        item?.State?.Running === (resource.state === 'Running') &&
        item?.Config?.Labels?.['com.mec.e2e-run'] === runId &&
        !baseline.has(item.Id),
      'Aspire container identity mismatch',
    );
    assert(!ids.has(item.Id), 'Duplicate Aspire container identity');
    ids.add(item.Id);
  }
  assert(
    labeled.length === ids.size && labeled.every((id) => ids.has(id)),
    'Aspire label set mismatch',
  );
  assert(
    all.filter((id) => !baseline.has(id)).every((id) => ids.has(id)),
    'Unidentified new Docker container',
  );
  assert(
    [...ids].every((id) => all.includes(id)),
    'Aspire container disappeared',
  );
  return ids;
}

export function inspectTestVolume(output, name, token) {
  const items = JSON.parse(output);
  assert(
    Array.isArray(items) && items.length === 1,
    'Invalid test volume inspection',
  );
  const item = items[0];
  assert(
    item?.Name === name &&
      item?.Driver === 'local' &&
      item?.Scope === 'local' &&
      typeof item?.CreatedAt === 'string' &&
      item.CreatedAt.length > 0 &&
      typeof item?.Mountpoint === 'string' &&
      item.Mountpoint.length > 0 &&
      item?.Labels?.['com.mec.e2e-volume'] === token,
    'Test volume ownership mismatch',
  );
  return item;
}
