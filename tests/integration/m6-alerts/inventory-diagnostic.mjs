import { inspectLogs } from './signals.mjs';

// The bounded tail can include old events and cannot prove absence or causation.
export function inventoryDiagnostic(raw, sku, correlation, secrets) {
  const event = 'inventory.invariant_violation';
  try {
    const observed = (expected) =>
      inspectLogs(raw, { event, ...expected }, secrets)
        ? 'observed'
        : 'not-observed';
    return {
      type: 'inventory',
      event: observed({}),
      sku: observed({ sku_id: sku }),
      correlation: observed({ correlation_id: correlation }),
    };
  } catch {
    return {
      type: 'inventory',
      event: 'unavailable',
      sku: 'unavailable',
      correlation: 'unavailable',
    };
  }
}
