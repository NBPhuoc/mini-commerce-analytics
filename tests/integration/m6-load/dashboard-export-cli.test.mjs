import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const directory = dirname(fileURLToPath(import.meta.url));
const command = join(directory, 'compare-dashboard-export.mjs');
const traceId = '1234567890abcdef1234567890abcdef';
const checkoutSpan = '1234567890abcdef';
const paymentTraceId = 'abcdefabcdefabcdefabcdefabcdefab';
const callbackTraceId = 'fedcbafedcbafedcbafedcbafedcbafe';
const candidate = JSON.stringify({
  traceparent: `00-${traceId}-${checkoutSpan}-01`,
  revision: '42',
});
const link = (trace, span, revision) => ({
  traceId: trace,
  spanId: span,
  attributes:
    revision === undefined
      ? []
      : [
          {
            key: 'merchant.journal.revision',
            value: { stringValue: revision },
          },
        ],
});
const group = (service, spans) => ({
  resource: {
    attributes: [{ key: 'service.name', value: { stringValue: service } }],
  },
  scopeSpans: [{ spans }],
});
const fixture = JSON.stringify({
  resourceSpans: [
    group('merchant-api', [
      { name: 'HTTP POST', traceId, spanId: checkoutSpan },
      {
        name: 'payment.attempt',
        traceId: paymentTraceId,
        spanId: '1111111111111111',
        links: [link(traceId, checkoutSpan)],
      },
      {
        name: 'mock-payment.hosted.outcome',
        traceId: callbackTraceId,
        spanId: '2222222222222222',
        links: [link(paymentTraceId, '1111111111111111')],
      },
      {
        name: 'mock-payment.webhook.dispatch',
        traceId: callbackTraceId,
        spanId: '3333333333333333',
        parentSpanId: '2222222222222222',
      },
      {
        name: 'mock-payment.webhook.receive',
        traceId: callbackTraceId,
        spanId: '4444444444444444',
        parentSpanId: '3333333333333333',
      },
    ]),
    group('merchant-worker', [
      {
        name: 'OrderPlaced notification',
        traceId,
        spanId: '5555555555555555',
        parentSpanId: checkoutSpan,
      },
    ]),
    group('dagster-elt', [
      {
        name: 'dagster.operational_pipeline.extract',
        traceId: callbackTraceId,
        spanId: '6666666666666666',
        links: [link(traceId, checkoutSpan, '42')],
      },
    ]),
  ],
});

async function runCli(writeInput) {
  const privateDir = await mkdtemp(
    join(tmpdir(), 'mec-dashboard-export-test-'),
  );
  try {
    const exportPath = join(privateDir, 'export.json');
    const candidatePath = join(privateDir, 'candidate.json');
    await writeInput(exportPath, candidatePath);
    const result = spawnSync(
      process.execPath,
      [command, '--export', exportPath, '--candidate', candidatePath],
      { encoding: 'utf8' },
    );
    return {
      ...result,
      output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    };
  } finally {
    await rm(privateDir, { recursive: true, force: true });
  }
}

test('CLI reports a matching trace without printing candidate data', async () => {
  const result = await runCli(async (exportPath, candidatePath) => {
    await writeFile(exportPath, fixture);
    await writeFile(candidatePath, candidate);
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /connected trace matched/u);
  assert.doesNotMatch(result.output, /1234567890abcdef|42/u);
});

test('CLI exits nonzero when the candidate does not match the export', async () => {
  const result = await runCli(async (exportPath, candidatePath) => {
    await writeFile(exportPath, fixture);
    await writeFile(
      candidatePath,
      candidate.replace(
        '1234567890abcdef1234567890abcdef',
        'abcdefabcdefabcdefabcdefabcdefab',
      ),
    );
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no connected trace match/u);
  assert.doesNotMatch(result.output, /1234567890abcdef|abcdefabcdefabcdef|42/u);
});

test('CLI rejects malformed candidate files with a usage exit code and safe output', async () => {
  const marker = 'private-order-marker';
  const result = await runCli(async (exportPath, candidatePath) => {
    await writeFile(exportPath, fixture);
    await writeFile(candidatePath, JSON.stringify({ traceparent: marker }));
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /invalid export or candidate file/u);
  assert.doesNotMatch(result.output, new RegExp(marker, 'u'));
});
test('CLI rejects malformed OTLP span data without exposing it', async () => {
  const marker = 'private-span-marker';
  const result = await runCli(async (exportPath, candidatePath) => {
    await writeFile(
      exportPath,
      JSON.stringify({
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: 'merchant-api' } },
              ],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    name: marker,
                    traceId: 'bad',
                    spanId: '4444444444444444',
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    await writeFile(candidatePath, candidate);
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /invalid export or candidate file/u);
  assert.doesNotMatch(result.output, new RegExp(marker, 'u'));
});
