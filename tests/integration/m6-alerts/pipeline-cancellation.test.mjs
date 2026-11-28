import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pipelineDiagnostic } from './pipeline-diagnostic.mjs';

test('cancellation during the query skips all diagnostic log reads', async () => {
  const controller = new AbortController();
  let reads = 0;
  await assert.rejects(
    pipelineDiagnostic({
      signal: controller.signal,
      request: async () => {
        controller.abort();
        throw new Error('withheld');
      },
      logs: () => {
        reads += 1;
      },
      baselines: {},
    }),
    { name: 'AbortError' },
  );
  assert.equal(reads, 0);
});
