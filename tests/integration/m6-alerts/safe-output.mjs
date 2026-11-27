const stages = new Set([
  'authorization', 'graph startup', 'cart and order',
  'initial pipeline publication', 'payment order identifier',
  'payment order version query', 'payment provider login check',
  'payment provider disable', 'payment attempt request',
  'payment attempt response', 'payment alert log inspection',
  'payment provider login restore', 'payment provider login restore verification',
  'pipeline failure', 'inventory invariant', 'freshness baseline',
  'stale publication', 'publisher outage', 'cleanup',
]);
const categories = new Set([
  'assertion failed', 'operation timed out', 'syntax error', 'type error',
  'error details withheld', 'transport connection refused',
  'transport connection reset', 'transport socket error',
  'transport connect timeout',
]);
const progress = new Set([
  'PASS M3 carts, quantity race and quote with zero-price SKU and positive fee',
  'PASS M3 order creation, original deadline, durable lookup/replay and one reservation',
  'PASS mock-provider outage produced a correlated payment alert',
  'PASS injected Dagster failure reached its correlated redacted alert',
  'PASS correlated inventory invariant signal and synthetic redaction',
  'PASS injected stale publication produced a fresh correlated alert',
  'PASS publisher outage produced a fresh Dagster alert without stopping event storage',
]);

// Treat all child output as untrusted; emit only literal, independently selected values.
export function safeOutput(stdout, stderr, status) {
  const output = [];
  let withheld = 0;
  let failure = false;
  for (const line of `${stdout ?? ''}\n${stderr ?? ''}`.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    if (progress.has(line)) {
      output.push(line);
      continue;
    }
    if (/^Aspire full ready in \d+(?:\.\d+)? seconds$/u.test(line)) {
      output.push('Aspire full ready');
      continue;
    }
    if (line.startsWith('M6_ALERT_FAILURE ')) {
      try {
        const record = JSON.parse(line.slice('M6_ALERT_FAILURE '.length));
        if (stages.has(record?.stage)) {
          const category = categories.has(record.category) ? record.category : 'error details withheld';
          output.push(`M6_ALERT_FAILURE ${JSON.stringify({ stage: record.stage, category })}`);
          failure = true;
          continue;
        }
      } catch {
        // Invalid records are counted, never forwarded.
      }
    }
    withheld += 1;
  }
  if (status !== 0 && !failure) {
    output.push('M6_ALERT_FAILURE {"stage":"unreported","category":"error details withheld"}');
  }
  output.push(`Withheld nonempty lines: ${withheld}`);
  return output.join('\n');
}
