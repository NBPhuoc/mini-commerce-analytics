import assert from 'node:assert/strict';

// Aspire's JSON output may wrap a JSON application message inside a log record.
export function containsSignal(value, expected) {
  if (typeof value === 'string') {
    try {
      return containsSignal(JSON.parse(value), expected);
    } catch {
      return false;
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

export function countSignals(raw, expected) {
  let records;
  try {
    records = JSON.parse(raw);
  } catch {
    throw new Error('Aspire resource logs were not JSON');
  }
  assert(Array.isArray(records), 'Aspire resource logs must be an array');
  return records.filter((record) => containsSignal(record, expected)).length;
}

function containsSecret(value, secrets) {
  if (typeof value === 'string') {
    if (secrets.some((secret) => value.includes(secret))) return true;
    let decoded;
    try {
      decoded = JSON.parse(value);
    } catch {
      return false;
    }
    return containsSecret(decoded, secrets);
  }
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, item]) =>
      containsSecret(key, secrets) || containsSecret(item, secrets),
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
  let records;
  try {
    records = JSON.parse(raw);
  } catch {
    throw new Error('Aspire resource logs were not JSON');
  }
  assert(
    !containsSecret(records, secrets),
    'synthetic secret leaked into resource logs',
  );
  return containsSignal(records, expected);
}
