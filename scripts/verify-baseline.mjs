import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(
  readFileSync(new URL('docs/baseline/manifest.json', root)),
);
assert.equal(
  new Set(manifest.pages.map(({ id }) => id)).size,
  manifest.pages.length,
);
for (const { path, sha256 } of manifest.pages) {
  const bytes = readFileSync(new URL(path, root));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, path);
}
console.log(
  `Verified ${manifest.pages.length} baseline files (${manifest.baseline}).`,
);
