import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectedTrace } from './connected-trace.mjs';
import { startLoadCollector } from './otlp.mjs';

const trace = '1234567890abcdef1234567890abcdef';
const parent = '1234567890abcdef';
const other = 'abcdefabcdefabcdefabcdefabcdefab';
const last = 'fedcbafedcbafedcbafedcbafedcbafe';
const candidate = [{ traceparent: `00-${trace}-${parent}-01`, revision: '42' }];
const link = (traceId, spanId, revision) => ({ traceId, spanId, revision });
const spans = [
  {
    service: 'merchant-api',
    name: 'HTTP POST',
    traceId: trace,
    spanId: parent,
  },
  {
    service: 'merchant-worker',
    name: 'OrderPlaced notification',
    traceId: trace,
    parentSpanId: parent,
  },
  {
    service: 'merchant-api',
    name: 'payment.attempt',
    traceId: other,
    spanId: parent,
    links: [link(trace, parent)],
  },
  {
    service: 'merchant-api',
    name: 'mock-payment.hosted.outcome',
    traceId: last,
    spanId: parent,
    links: [link(other, parent)],
  },
  {
    service: 'merchant-api',
    name: 'mock-payment.webhook.dispatch',
    traceId: last,
    spanId: '1111111111111111',
    parentSpanId: parent,
  },
  {
    service: 'merchant-api',
    name: 'mock-payment.webhook.receive',
    traceId: last,
    parentSpanId: '1111111111111111',
  },
  {
    service: 'dagster-elt',
    name: 'dagster.operational_pipeline.extract',
    links: [link(trace, parent, '42')],
  },
];

test('requires every edge and the exact journal revision for the same order', () => {
  assert.equal(connectedTrace(spans, candidate), true);
  for (let i = 0; i < spans.length; i++)
    assert.equal(
      connectedTrace(
        spans.filter((_, index) => index !== i),
        candidate,
      ),
      false,
    );
  assert.equal(connectedTrace(spans, []), false);
  assert.equal(connectedTrace(spans, [...candidate, ...candidate]), false);
  assert.equal(
    connectedTrace(spans, [{ ...candidate[0], revision: '43' }]),
    false,
  );
  assert.equal(
    connectedTrace(spans, [
      { ...candidate[0], traceparent: `00-${other}-${parent}-01` },
    ]),
    false,
  );
  const broken = structuredClone(spans);
  broken[5].traceId = trace;
  assert.equal(connectedTrace(broken, candidate), false);
});

const varint = (number) => {
  const bytes = [];
  do {
    let byte = number & 127;
    number = Math.floor(number / 128);
    if (number) byte |= 128;
    bytes.push(byte);
  } while (number);
  return Buffer.from(bytes);
};
const field = (number, bytes) =>
  Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
const str = (number, value) => field(number, Buffer.from(value));
const attr = (key, value) =>
  Buffer.concat([str(1, key), field(2, str(1, value))]);

test('collector decodes authenticated protobuf links without retaining raw attributes', async () => {
  const token = 'synthetic-test-token';
  const collector = await startLoadCollector({ token, connectedProof: true });
  try {
    const revision = Buffer.concat([
      str(1, 'merchant.journal.revision'),
      field(2, Buffer.from([0x18, 42])),
    ]);
    const spanLink = Buffer.concat([
      field(1, Buffer.from(trace, 'hex')),
      field(2, Buffer.from(parent, 'hex')),
      field(4, revision),
    ]);
    const span = Buffer.concat([
      field(1, Buffer.from(other, 'hex')),
      field(2, Buffer.from(parent, 'hex')),
      str(5, 'dagster.operational_pipeline.extract'),
      field(9, attr('private', 'secret')),
      field(13, spanLink),
    ]);
    const resource = field(1, attr('service.name', 'dagster-elt'));
    const payload = field(
      1,
      Buffer.concat([field(1, resource), field(2, field(2, span))]),
    );
    const send = (authorization) =>
      fetch(`${collector.origin}/v1/traces`, {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/x-protobuf' },
        body: payload,
      });
    assert.equal((await send('Bearer wrong')).status, 401);
    assert.equal((await send(`Bearer ${token}`)).status, 200);
    assert.deepEqual(collector.proofSpans()[0].links, [
      link(trace, parent, '42'),
    ]);
    assert(!JSON.stringify(collector.proofSpans()).includes('secret'));
  } finally {
    await collector.close();
  }
});
