const names = [
  'oltp-postgres',
  'oltp-init',
  'merchant-migrate',
  'demo-admin-init',
  'merchant-api',
  'storefront',
  'admin',
  'mailpit',
];
const states = new Set([
  'Running',
  'Starting',
  'Waiting',
  'FailedToStart',
  'Exited',
  'Finished',
  'Stopping',
  'Stopped',
  'Failed',
]);
const healthStates = new Set(['Healthy', 'Unhealthy', 'Degraded']);

function exitClass(value) {
  if (value === 0) return 'zero';
  if (Number.isInteger(value)) return 'nonzero';
  return 'unavailable';
}

function errorCategories(text) {
  const categories = [];
  if (/\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/u.test(text))
    categories.push('module-not-found');
  if (/\bEADDRINUSE\b/u.test(text)) categories.push('address-in-use');
  if (/\bECONNREFUSED\b/u.test(text)) categories.push('connection-refused');
  return categories.length ? categories.join(',') : 'none-recognized';
}

// The command output is untrusted. Only fixed labels leave this function.
export function startupDiagnostics(describe, logs) {
  let resources;
  try {
    const parsed = JSON.parse(describe());
    if (!Array.isArray(parsed.resources)) throw new Error();
    resources = parsed.resources;
  } catch {
    return ['Aspire startup diagnostics: resource-snapshot-unavailable'];
  }
  return names.map((name) => {
    const resource = resources.find((item) => item?.displayName === name);
    const state = states.has(resource?.state) ? resource.state : 'unknown';
    const health = healthStates.has(resource?.healthStatus)
      ? resource.healthStatus
      : 'unknown';
    let errors = 'not-collected';
    if (
      name === 'merchant-api' ||
      ['FailedToStart', 'Exited', 'Failed'].includes(state)
    ) {
      try {
        errors = errorCategories(logs(name));
      } catch {
        errors = 'logs-unavailable';
      }
    }
    return `Aspire startup diagnostics: ${name} state=${state} health=${health} exit=${exitClass(resource?.exitCode)} errors=${errors}`;
  });
}
