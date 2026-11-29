import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const baseline = read('docs/baseline/spec/s12.md');
const csv = read('docs/traceability.csv').trimEnd().split('\n').slice(1);
const rows = csv.map((line) => line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/u));
const retired = new Set(['T18', 'PG-21', 'PG-22']);

for (const [, suffix] of baseline.matchAll(/^\| (FR-\d{2}\.[A-Z]) \|/gmu)) {
  assert(
    rows.some((row) => row[1] === suffix),
    `Missing FR suffix ${suffix}`,
  );
}
for (const [prefix, count] of [
  ['T', 62],
  ['E', 6],
  ['PG-', 32],
  ['AX-', 10],
  ['NFR-', 10],
  ['SC-T', 8],
  ['SP-', 6],
]) {
  for (let index = 1; index <= count; index++) {
    const id = prefix + String(index).padStart(2, '0');
    assert(
      rows.some((row) => row[4] === id),
      `Missing test ${id}`,
    );
  }
}
for (let index = 1; index <= 14; index++) {
  const id = 'AT-' + String(index).padStart(2, '0');
  assert(
    rows.some((row) => row[0] === id),
    `Missing acceptance requirement ${id}`,
  );
}
for (const row of rows) {
  assert.equal(row.length, 11);
  const [, , , , testId, , , path, status, evidence] = row;
  assert(
    ['planned', 'retired', 'pass', 'passed', 'failed'].includes(status),
    `Unknown status for ${testId}`,
  );
  assert.equal(status === 'retired', retired.has(testId), testId);
  if (status === 'pass' || status === 'passed' || status === 'failed') {
    assert(path && read(path).length, `Missing test path for ${testId}`);
    assert(evidence && read(evidence).length, `Missing evidence for ${testId}`);
  }
}
console.log(`Verified ${rows.length} traceability mappings.`);
