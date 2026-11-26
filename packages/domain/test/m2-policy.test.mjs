import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  adjustInventory,
  canonicalSkuAttributes,
  normalizeSkuCode,
  parseUnitPriceVnd,
} from '../dist/index.js';

test('SKU codes and attributes use the S10 canonical forms', () => {
  assert.equal(normalizeSkuCode(' ac-123_4 '), 'AC-123_4');
  assert.equal(normalizeSkuCode('màu-xanh'), undefined);
  assert.deepEqual(canonicalSkuAttributes({ ' Màu ': ' ĐỎ ', Cỡ: ' M ' }), {
    cỡ: 'm',
    màu: 'đỏ',
  });
  assert.equal(
    canonicalSkuAttributes({ Màu: 'đỏ', ' màu ': 'xanh' }),
    undefined,
  );
  assert.equal(canonicalSkuAttributes({ Size: 5 }), undefined);
});

test('VND price includes zero and is exact through the accepted cap', () => {
  assert.equal(parseUnitPriceVnd('0'), 0n);
  assert.equal(parseUnitPriceVnd('1000000000'), 1_000_000_000n);
  assert.equal(parseUnitPriceVnd('1000000001'), undefined);
  assert.equal(parseUnitPriceVnd('0.1'), undefined);
  assert.equal(parseUnitPriceVnd(100), undefined);
});

test('stock adjustment preserves reserved units and checks integer bounds', () => {
  assert.deepEqual(adjustInventory(7, 4, -3), {
    physical: 4,
    reserved: 4,
    available: 0,
  });
  assert.deepEqual(adjustInventory(7, 4, -4), {
    error: 'INSUFFICIENT_AVAILABLE',
  });
  assert.deepEqual(adjustInventory(7, 4, 0), { error: 'INVALID_INPUT' });
  assert.deepEqual(adjustInventory(2_147_483_647, 0, 1), {
    error: 'INVALID_INPUT',
  });
  assert.deepEqual(adjustInventory(3, 4, 1), { error: 'INVENTORY_INVARIANT' });
});
