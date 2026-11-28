import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { connect } from 'node:net';
import { once } from 'node:events';
import { startLoadCollector } from './otlp.mjs';

const token = 'synthetic-collector-token-not-a-real-secret';
const collectors = [];

afterEach(async () => {
  await Promise.all(collectors.splice(0).map((collector) => collector.close()));
});

async function makeCollector() {
  const collector = await startLoadCollector({ token });
  collectors.push(collector);
  return collector;
}

test(
  'collector waits for an authenticated stalled request until connections close',
  { timeout: 2_000 },
  async (t) => {
    const collector = await makeCollector();
    t.after(() => collector.closeConnections());
    const address = new URL(collector.origin);
    const socket = connect(Number(address.port), address.hostname);
    t.after(() => socket.destroy());
    socket.on('error', () => {});
    await once(socket, 'connect');
    socket.write(
      `POST /v1/traces HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\nExpect: 100-continue\r\nContent-Length: 100\r\n\r\n{`,
    );
    const [response] = await once(socket, 'data');
    assert.equal(response.toString(), 'HTTP/1.1 100 Continue\r\n\r\n');
    let laterResponse = '';
    socket.on('data', (chunk) => {
      laterResponse += chunk.toString();
    });
    let closed = false;
    const closing = collector.close().then(() => {
      closed = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(
        closed,
        false,
        'active authenticated request must block close',
      );
      assert.equal(
        laterResponse,
        '',
        'authenticated request must not be rejected',
      );
    } finally {
      collector.closeConnections();
    }
    await closing;
    assert.equal(closed, true);
  },
);

function span(
  traceId,
  durationMs,
  { kind = 2, name = 'HTTP GET', method = 'GET' } = {},
) {
  const start = 1_000_000_000n;
  return {
    traceId,
    spanId: '0123456789abcdef',
    name,
    kind,
    startTimeUnixNano: String(start),
    endTimeUnixNano: String(start + BigInt(durationMs) * 1_000_000n),
    attributes: [
      { key: 'http.request.method', value: { stringValue: method } },
    ],
  };
}

function exportBody(spans, serviceName = 'merchant-api') {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: serviceName } },
          ],
        },
        scopeSpans: [{ spans }],
      },
    ],
  };
}

async function post(collector, body, authorization = `Bearer ${token}`) {
  return fetch(`${collector.origin}/v1/traces`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('accepts scoped OTLP JSON and reports nearest-rank p95 with category coverage', async () => {
  const collector = await makeCollector();
  const ids = {
    catalog: ['1'.repeat(32), '2'.repeat(32), '3'.repeat(32)],
    orders: ['4'.repeat(32)],
    create: ['5'.repeat(32)],
    orderPlacement: ['6'.repeat(32)],
  };
  for (const [category, traceIds] of Object.entries(ids)) {
    for (const traceId of traceIds) collector.note(traceId, category);
  }
  const spans = [
    span(ids.catalog[0], 100),
    span(ids.catalog[0], 100),
    span(ids.catalog[1], 1_000),
    span(ids.catalog[2], 200),
    span(ids.orders[0], 50),
    span(ids.create[0], 2_000, { name: 'HTTP POST', method: 'POST' }),
    span(ids.orderPlacement[0], 300, { name: 'HTTP POST', method: 'POST' }),
    span('a'.repeat(32), 60),
    span(ids.catalog[0], 4_000, { kind: 1 }),
    span(ids.catalog[0], 5_000, { name: 'HTTP _OTHER', method: '_OTHER' }),
  ];
  assert.equal((await post(collector, exportBody(spans))).status, 200);

  assert.deepEqual(collector.finish(), {
    reads: { p95Ms: 1_000, count: 4, coverage: { registered: 4, received: 4 } },
    orderCreation: {
      p95Ms: 2_000,
      count: 2,
      coverage: { registered: 2, received: 2 },
    },
    categories: {
      catalog: {
        p95Ms: 1_000,
        count: 3,
        coverage: { registered: 3, received: 3 },
      },
      orders: { p95Ms: 50, count: 1, coverage: { registered: 1, received: 1 } },
      create: {
        p95Ms: 2_000,
        count: 1,
        coverage: { registered: 1, received: 1 },
      },
      orderPlacement: {
        p95Ms: 300,
        count: 1,
        coverage: { registered: 1, received: 1 },
      },
    },
  });
});

test('ignores missing trace coverage and rejects unauthenticated or unrelated requests', async () => {
  const collector = await makeCollector();
  const seen = 'b'.repeat(32);
  const missing = 'c'.repeat(32);
  collector.note(seen, 'catalog');
  collector.note(missing, 'orders');

  assert.equal(
    (await post(collector, exportBody([span(seen, 25)]), 'Bearer wrong-token'))
      .status,
    401,
  );
  assert.equal((await fetch(`${collector.origin}/health`)).status, 404);
  assert.equal(
    (await post(collector, exportBody([span(seen, 25)]))).status,
    200,
  );
  assert.equal(
    (await post(collector, exportBody([span(seen, 25)], 'other-service')))
      .status,
    200,
  );
  assert.deepEqual(collector.finish(), {
    reads: { p95Ms: 25, count: 1, coverage: { registered: 2, received: 1 } },
    orderCreation: {
      p95Ms: null,
      count: 0,
      coverage: { registered: 0, received: 0 },
    },
    categories: {
      catalog: {
        p95Ms: 25,
        count: 1,
        coverage: { registered: 1, received: 1 },
      },
      orders: {
        p95Ms: null,
        count: 0,
        coverage: { registered: 1, received: 0 },
      },
      create: {
        p95Ms: null,
        count: 0,
        coverage: { registered: 0, received: 0 },
      },
      orderPlacement: {
        p95Ms: null,
        count: 0,
        coverage: { registered: 0, received: 0 },
      },
    },
  });
});

test('bounds request bodies and keeps exporter credentials out of responses', async () => {
  const collector = await makeCollector();
  const response = await fetch(`${collector.origin}/v1/traces`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: ' '.repeat(1_100_000),
  });
  assert.equal(response.status, 413);
  assert.equal((await response.text()).includes(token), false);
});
