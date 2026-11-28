import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseM1Owner } from './m1-owner.mjs';

test('M1 owner requires one running full container ID and matching run label', () => {
  const id = 'a'.repeat(64);
  const owner = 'b'.repeat(24);
  assert.equal(parseM1Owner(`${id} true ${owner}\n`, owner), id);
  for (const value of [
    `${id} false ${owner}`,
    `${id.slice(0, 12)} true ${owner}`,
    `${id} true ${'c'.repeat(24)}`,
    `${id} true ${owner}\n${id} true ${owner}`,
    '',
  ])
    assert.throws(() => parseM1Owner(value, owner));
  assert.throws(() => parseM1Owner(`${id} true ${owner}`, 'invalid'));
});
