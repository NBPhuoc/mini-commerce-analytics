import assert from 'node:assert/strict';

// Aspire's JSON output may wrap a JSON application message inside a log record.
export function containsSignal(value, expected) {
  if (typeof value === 'string') {
    try {
      return containsSignal(JSON.parse(value), expected);
    } catch {
      // Dagster's named instigation logger prefixes the JSON message.
      const match = value.match(
        /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d{4} - dagster - (?:ERROR|WARNING|INFO) - [\w.@-]+ - operational_pipeline_(?:failure_delivery|freshness) - (\{.*\})$/u,
      );
      if (!match) return false;
      try {
        return containsSignal(JSON.parse(match[1]), expected);
      } catch {
        return false;
      }
    }
  }
  if (!value || typeof value !== 'object') return false;
  if (
    !Array.isArray(value) &&
    Object.entries(expected).every(([key, item]) => value[key] === item)
  )
    return true;
  return Object.values(value).some((item) => containsSignal(item, expected));
}

function parseRecords(raw) {
  let result;
  try {
    result = JSON.parse(raw);
  } catch {
    throw new Error('Aspire resource logs were not JSON');
  }
  const records = Array.isArray(result) ? result : result?.logs;
  assert(Array.isArray(records), 'Aspire resource logs must be an array');
  return records;
}

export function signalIdentities(raw, expected) {
  return new Set(
    parseRecords(raw)
      .filter((record) => containsSignal(record, expected))
      .map((record) => {
        assert(
          typeof record.timestamp === 'string' &&
            !Number.isNaN(Date.parse(record.timestamp)) &&
            typeof record.resourceName === 'string' &&
            typeof record.content === 'string',
          'Matching Aspire log record requires timestamp, resourceName and content',
        );
        return JSON.stringify([
          record.timestamp,
          record.resourceName,
          record.content,
        ]);
      }),
  );
}

export function hasNewSignal(raw, expected, baseline) {
  return [...signalIdentities(raw, expected)].some(
    (identity) => !baseline.has(identity),
  );
}

function containsSecret(value, secrets) {
  if (typeof value === 'string') {
    if (secrets.some((secret) => value.includes(secret))) return true;
    try {
      const decoded = JSON.parse(value);
      if (containsSecret(decoded, secrets)) return true;
    } catch {
      // Application messages can contain escaped JSON inside surrounding text.
    }
    const unescaped = value.replace(
      /\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/gu,
      (escape) => JSON.parse(`"${escape}"`),
    );
    return unescaped !== value && containsSecret(unescaped, secrets);
  }
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, item]) =>
      containsSecret(key, secrets) || containsSecret(item, secrets),
  );
}

export function assertNoSecretsInOutput({ stdout, stderr }, secrets) {
  assert(
    typeof stdout === 'string' && typeof stderr === 'string',
    'captured command output must include stdout and stderr',
  );
  assert(
    secrets.length > 0 &&
      secrets.every(
        (secret) => typeof secret === 'string' && secret.length >= 8,
      ),
    'synthetic redaction canaries required',
  );
  assert(
    !containsSecret([stdout, stderr], secrets),
    'synthetic secret leaked into command output',
  );
}

export function inspectLogs(raw, expected, secrets) {
  assert.equal(typeof raw, 'string');
  assert(
    secrets.length > 0 &&
      secrets.every(
        (secret) => typeof secret === 'string' && secret.length >= 8,
      ),
    'synthetic redaction canaries required',
  );
  for (const secret of secrets)
    assert(!raw.includes(secret), 'synthetic secret leaked into resource logs');
  const records = parseRecords(raw);
  assert(
    !containsSecret(records, secrets),
    'synthetic secret leaked into resource logs',
  );
  return containsSignal(records, expected);
}
