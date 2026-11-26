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
  assert.equal(row[8] === 'retired', retired.has(row[4]), row[4]);
  if (row[8] === 'pass')
    assert(row[9] && read(row[9]).length, `Missing evidence for ${row[4]}`);
}
console.log(`Verified ${rows.length} traceability mappings.`);
