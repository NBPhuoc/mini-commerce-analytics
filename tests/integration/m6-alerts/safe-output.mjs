const stages = new Set([
  'authorization',
  'graph startup',
  'cart and order',
  'initial pipeline publication',
  'payment order identifier',
  'payment order version query',
  'payment provider login check',
  'payment provider disable',
  'payment attempt request',
  'payment attempt response',
  'payment alert log inspection',
  'payment provider login restore',
  'payment provider login restore verification',
  'pipeline failure',
  'pipeline command output redaction',
  'pipeline run identifier',
  'pipeline alert log inspection',
  'pipeline alert deadline',
  'inventory invariant',
  'inventory identifier',
  'inventory baseline',
  'inventory adjustment response',
  'inventory alert log inspection',
  'inventory alert deadline',
  'inventory rollback',
  'freshness baseline',
  'freshness database identifier',
  'freshness sensor query',
  'freshness sensor response',
  'freshness sensor state',
  'freshness sensor count',
  'freshness baseline deadline',
  'freshness publication run',
  'freshness signal baseline',
  'freshness stale flag',
  'stale publication',
  'publisher outage',
  'cleanup',
]);
const categories = new Set([
  'docker exec failed',
  'docker psql failed',
  'assertion failed',
  'operation timed out',
  'operation cancelled',
  'syntax error',
  'type error',
  'error details withheld',
  'transport connection refused',
  'transport connection reset',
  'transport socket error',
  'transport connect timeout',
]);
const passes = new Set([
  'M3 carts, quantity race and quote with zero-price SKU and positive fee',
  'M3 order creation, original deadline, durable lookup/replay and one reservation',
  'mock-provider outage produced a correlated payment alert',
  'injected Dagster failure reached its correlated redacted alert',
  'correlated inventory invariant signal and synthetic redaction',
  'injected stale publication produced a fresh correlated alert',
  'publisher outage produced a fresh Dagster alert without stopping event storage',
]);
const health = new Set(['responded-2xx', 'responded-non-2xx', 'unavailable']);
const attempts = new Set([
  'CREATED',
  'PENDING',
  'VERIFYING',
  'SUCCEEDED',
  'CAPTURE_MISMATCH',
  'FAILED',
  'CANCELLED',
  'EXPIRED',
  'not-observed',
  'unavailable',
]);
const alerts = new Set([
  'matched',
  'not-observed',
  'not-checked',
  'unavailable',
]);

function hasKeys(value, keys) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

// Only the fixture's IPC channel is trusted to assert provenance. Never parse its logs.
export function safeOutput(event) {
  if (
    hasKeys(event, ['type', 'name']) &&
    event.type === 'pass' &&
    passes.has(event.name)
  ) {
    return `PASS ${event.name}`;
  }
  if (
    hasKeys(event, ['type', 'stage', 'category']) &&
    event.type === 'failure' &&
    stages.has(event.stage) &&
    categories.has(event.category)
  ) {
    return `M6_ALERT_FAILURE ${JSON.stringify({ stage: event.stage, category: event.category })}`;
  }
  if (
    hasKeys(event, ['type', 'storefront', 'merchantApi', 'attempt', 'alert']) &&
    event.type === 'payment' &&
    health.has(event.storefront) &&
    health.has(event.merchantApi) &&
    attempts.has(event.attempt) &&
    alerts.has(event.alert)
  ) {
    return `M6_ALERT_PAYMENT_DIAGNOSTIC ${JSON.stringify({
      storefront: event.storefront,
      merchantApi: event.merchantApi,
      attempt: event.attempt,
      alert: event.alert,
    })}`;
  }
  if (
    hasKeys(event, [
      'type',
      'run',
      'sensor',
      'tick',
      'codeAlert',
      'daemonAlert',
      'codeDelivery',
      'daemonDelivery',
    ]) &&
    event.type === 'pipeline' &&
    new Set([
      'failed',
      'other-status',
      'mismatch',
      'not-found',
      'unavailable',
    ]).has(event.run) &&
    new Set(['RUNNING', 'STOPPED', 'unknown', 'unavailable']).has(
      event.sensor,
    ) &&
    new Set([
      'since-dispatch-bound-STARTED',
      'since-dispatch-bound-SKIPPED',
      'since-dispatch-bound-SUCCESS',
      'since-dispatch-bound-FAILURE',
      'none',
      'before-dispatch',
      'unknown',
      'unavailable',
    ]).has(event.tick) &&
    [event.codeAlert, event.daemonAlert].every((value) =>
      ['matched', 'not-observed', 'unavailable'].includes(value),
    ) &&
    [event.codeDelivery, event.daemonDelivery].every((value) =>
      ['observed', 'not-observed', 'unavailable'].includes(value),
    )
  ) {
    return `M6_ALERT_PIPELINE_DIAGNOSTIC ${JSON.stringify({
      run: event.run,
      sensor: event.sensor,
      tick: event.tick,
      codeAlert: event.codeAlert,
      daemonAlert: event.daemonAlert,
      codeDelivery: event.codeDelivery,
      daemonDelivery: event.daemonDelivery,
    })}`;
  }
  if (
    hasKeys(event, ['type', 'event', 'sku', 'correlation']) &&
    event.type === 'inventory' &&
    [event.event, event.sku, event.correlation].every((value) =>
      ['observed', 'not-observed', 'unavailable'].includes(value),
    )
  ) {
    return `M6_ALERT_INVENTORY_DIAGNOSTIC ${JSON.stringify({
      event: event.event,
      sku: event.sku,
      correlation: event.correlation,
    })}`;
  }
  if (
    hasKeys(event, [
      'type',
      'current',
      'skipped',
      'timestampValid',
      'afterPublication',
    ]) &&
    event.type === 'freshness-baseline' &&
    [
      event.current,
      event.skipped,
      event.timestampValid,
      event.afterPublication,
    ].every((value) => typeof value === 'boolean')
  ) {
    return `M6_ALERT_FRESHNESS_BASELINE_DIAGNOSTIC ${JSON.stringify({
      current: event.current,
      skipped: event.skipped,
      timestampValid: event.timestampValid,
      afterPublication: event.afterPublication,
    })}`;
  }
  if (
    hasKeys(event, ['type', 'safe']) &&
    event.type === 'cleanup' &&
    typeof event.safe === 'boolean'
  ) {
    return `M6_ALERT_CLEANUP ${event.safe ? 'safe' : 'unsafe'}`;
  }
  return null;
}
