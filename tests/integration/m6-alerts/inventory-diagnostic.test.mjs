import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inventoryDiagnostic } from './inventory-diagnostic.mjs';
import { safeOutput } from './safe-output.mjs';

const sku = 'synthetic-sku-id';
const correlation = 'synthetic-correlation-id';
const secret = 'synthetic-secret-canary';
const record = (value) => JSON.stringify([{ content: JSON.stringify(value) }]);
const event = 'inventory.invariant_violation';

test('distinguishes absent, differently correlated and exact structured inventory events', () => {
  const diagnose = (raw) =>
    inventoryDiagnostic(raw, sku, correlation, [secret]);
  assert.deepEqual(diagnose('[]'), {
    type: 'inventory',
    event: 'not-observed',
    sku: 'not-observed',
    correlation: 'not-observed',
  });
  assert.deepEqual(
    diagnose(record({ event, sku_id: sku, correlation_id: 'other' })),
    {
      type: 'inventory',
      event: 'observed',
      sku: 'observed',
      correlation: 'not-observed',
    },
  );
  assert.deepEqual(
    diagnose(record({ event, sku_id: sku, correlation_id: correlation })),
    {
      type: 'inventory',
      event: 'observed',
      sku: 'observed',
      correlation: 'observed',
    },
  );
});

test('withholds malformed or secret-bearing logs and rejects untrusted output fields', () => {
  for (const raw of ['not-json', record({ event, secret })]) {
    const diagnostic = inventoryDiagnostic(raw, sku, correlation, [secret]);
    assert.deepEqual(diagnostic, {
      type: 'inventory',
      event: 'unavailable',
      sku: 'unavailable',
      correlation: 'unavailable',
    });
    const output = safeOutput(diagnostic);
    assert.match(output, /^M6_ALERT_INVENTORY_DIAGNOSTIC /u);
    assert(!output.includes(secret));
    assert(!output.includes(sku));
    assert(!output.includes(correlation));
    assert.equal(safeOutput({ ...diagnostic, extra: secret }), null);
    assert.equal(safeOutput({ ...diagnostic, event: secret }), null);
  }
});
