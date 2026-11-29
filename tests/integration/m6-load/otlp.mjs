import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const bodyLimitBytes = 1_048_576;
const categories = ['catalog', 'orders', 'create', 'orderPlacement'];
const readCategories = new Set(['catalog', 'orders']);
const createCategories = new Set(['create', 'orderPlacement']);
const methodByCategory = {
  catalog: 'GET',
  orders: 'GET',
  create: 'POST',
  orderPlacement: 'POST',
};

// Decode only the OTLP fields needed by the connected-trace proof.
function fields(buffer) {
  const result = [];
  let offset = 0;
  const varint = () => {
    let value = 0n,
      shift = 0n;
    while (offset < buffer.length && shift < 70n) {
      const byte = buffer[offset++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
      shift += 7n;
    }
    throw new Error('Invalid protobuf varint');
  };
  while (offset < buffer.length) {
    const tag = Number(varint()),
      number = tag >>> 3,
      wire = tag & 7;
    if (!number) throw new Error('Invalid protobuf field');
    let value;
    if (wire === 0) value = varint().toString();
    else if (wire === 2) {
      const length = Number(varint());
      if (!Number.isSafeInteger(length) || length > buffer.length - offset)
        throw new Error('Invalid protobuf length');
      value = buffer.subarray(offset, offset + length);
      offset += length;
    } else if (wire === 1 || wire === 5) {
      const length = wire === 1 ? 8 : 4;
      if (length > buffer.length - offset) throw new Error('Invalid protobuf');
      value = buffer.subarray(offset, offset + length);
      offset += length;
    } else throw new Error('Unsupported protobuf wire type');
    result.push([number, value]);
  }
  return result;
}

function protobufTraces(buffer) {
  const all = (f, n) =>
    f.filter(([key]) => key === n).map(([, value]) => value);
  const one = (f, n) => all(f, n)[0];
  const text = (value) =>
    Buffer.isBuffer(value) ? value.toString('utf8') : value;
  const hex = (value) => (Buffer.isBuffer(value) ? value.toString('hex') : '');
  const attributes = (values) =>
    values.map((value) => {
      const entry = fields(value),
        data = fields(one(entry, 2) ?? Buffer.alloc(0));
      return {
        key: text(one(entry, 1)),
        value: {
          stringValue: text(one(data, 1)),
          intValue: one(data, 3),
        },
      };
    });
  return {
    resourceSpans: all(fields(buffer), 1).map((resource) => {
      const rs = fields(resource);
      return {
        resource: {
          attributes: attributes(all(fields(one(rs, 1) ?? Buffer.alloc(0)), 1)),
        },
        scopeSpans: all(rs, 2).map((scope) => ({
          spans: all(fields(scope), 2).map((item) => {
            const span = fields(item);
            return {
              traceId: hex(one(span, 1)),
              spanId: hex(one(span, 2)),
              parentSpanId: hex(one(span, 4)),
              name: text(one(span, 5)),
              kind: Number(one(span, 6)),
              attributes: attributes(all(span, 9)),
              links: all(span, 13).map((item) => {
                const link = fields(item);
                return {
                  traceId: hex(one(link, 1)),
                  spanId: hex(one(link, 2)),
                  attributes: attributes(all(link, 4)),
                };
              }),
            };
          }),
        })),
      };
    }),
  };
}

export async function startLoadCollector({ token, connectedProof = false }) {
  if (typeof token !== 'string' || token.length === 0)
    throw new TypeError('A non-empty collector token is required');

  const registrations = new Map();
  const durations = new Map(categories.map((category) => [category, []]));
  const receivedTraces = new Map(
    categories.map((category) => [category, new Set()]),
  );
  const seenSpans = new Set();
  const proofSpans = [];
  const expectedAuthorization = Buffer.from(`Bearer ${token}`);
  const server = createServer((request, response) => {
    const reply = (status, body = '') => {
      response.writeHead(status, {
        'cache-control': 'no-store',
        'content-type': 'application/json',
      });
      response.end(body);
    };

    if (request.method !== 'POST' || request.url !== '/v1/traces') {
      reply(404, '{}');
      request.resume();
      return;
    }
    const authorization = request.headers.authorization;
    const supplied =
      typeof authorization === 'string'
        ? Buffer.from(authorization)
        : Buffer.alloc(0);
    if (
      supplied.length !== expectedAuthorization.length ||
      !timingSafeEqual(supplied, expectedAuthorization)
    ) {
      reply(401, '{}');
      request.resume();
      return;
    }

    const declaredLength = Number(request.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > bodyLimitBytes) {
      reply(413, '{}');
      request.resume();
      return;
    }

    const chunks = [];
    let bytes = 0;
    let oversized = false;
    request.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > bodyLimitBytes) {
        oversized = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (oversized) {
        reply(413, '{}');
        return;
      }
      let payload;
      try {
        const body = Buffer.concat(chunks, bytes);
        payload =
          request.headers['content-type']?.split(';', 1)[0] ===
          'application/x-protobuf'
            ? protobufTraces(body)
            : JSON.parse(body.toString('utf8'));
      } catch {
        reply(400, '{}');
        return;
      }
      collect(payload, registrations, durations, receivedTraces, seenSpans);
      if (connectedProof) collectProof(payload, proofSpans);
      reply(200, '{}');
    });
    request.on('error', () => {
      if (!response.headersSent) reply(400, '{}');
    });
  });

  server.listen(0, connectedProof ? '0.0.0.0' : '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise((resolve) => server.close(resolve));
    throw new Error('Collector failed to bind a loopback TCP port');
  }

  let closing;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    proofSpans() {
      return proofSpans.slice();
    },
    note(traceId, category) {
      if (!/^[0-9a-f]{32}$/iu.test(traceId) || /^0{32}$/u.test(traceId))
        throw new TypeError('traceId must be a non-zero 32-character hex ID');
      if (!durations.has(category))
        throw new TypeError(`Unsupported load category: ${String(category)}`);
      registrations.set(traceId.toLowerCase(), category);
    },
    finish() {
      const categoryResults = Object.fromEntries(
        categories.map((category) => [
          category,
          summarize(
            durations.get(category),
            countRegistrations(registrations, category),
            receivedTraces.get(category).size,
          ),
        ]),
      );
      return {
        reads: combine(categoryResults, readCategories, durations),
        orderCreation: combine(categoryResults, createCategories, durations),
        categories: categoryResults,
      };
    },
    close() {
      if (closing) return closing;
      if (!server.listening) return Promise.resolve();
      closing = new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      return closing;
    },
    closeConnections() {
      server.closeAllConnections();
    },
  };
}

function collectProof(payload, result) {
  const names = new Set([
    'HTTP POST',
    'payment.attempt',
    'mock-payment.hosted.outcome',
    'mock-payment.webhook.dispatch',
    'mock-payment.webhook.receive',
    'OrderPlaced notification',
    'dagster.operational_pipeline.extract',
  ]);
  for (const resource of payload?.resourceSpans ?? []) {
    const service = attribute(resource.resource?.attributes, 'service.name');
    if (!['merchant-api', 'merchant-worker', 'dagster-elt'].includes(service))
      continue;
    for (const scope of resource.scopeSpans ?? [])
      for (const span of scope.spans ?? []) {
        if (!names.has(span.name) || result.length >= 10000) continue;
        result.push({
          service,
          name: span.name,
          traceId: span.traceId?.toLowerCase(),
          spanId: span.spanId?.toLowerCase(),
          parentSpanId: span.parentSpanId?.toLowerCase(),
          links: (span.links ?? []).map((link) => ({
            traceId: link.traceId?.toLowerCase(),
            spanId: link.spanId?.toLowerCase(),
            revision: attribute(link.attributes, 'merchant.journal.revision'),
          })),
        });
      }
  }
}

function collect(payload, registrations, durations, receivedTraces, seenSpans) {
  if (!payload || !Array.isArray(payload.resourceSpans)) return;
  for (const resourceSpans of payload.resourceSpans) {
    if (
      attribute(resourceSpans?.resource?.attributes, 'service.name') !==
      'merchant-api'
    )
      continue;
    if (!Array.isArray(resourceSpans.scopeSpans)) continue;
    for (const scopeSpans of resourceSpans.scopeSpans) {
      if (!Array.isArray(scopeSpans?.spans)) continue;
      for (const span of scopeSpans.spans) {
        if (!span || (span.kind !== 2 && span.kind !== 'SPAN_KIND_SERVER'))
          continue;
        const traceId = span.traceId;
        const normalizedTraceId =
          typeof traceId === 'string' ? traceId.toLowerCase() : '';
        const category = registrations.get(normalizedTraceId);
        if (!category || !/^[0-9a-f]{16}$/iu.test(span.spanId)) continue;
        const method = attribute(span.attributes, 'http.request.method');
        if (
          method !== methodByCategory[category] ||
          span.name !== `HTTP ${method}`
        )
          continue;
        const start = nanos(span.startTimeUnixNano);
        const end = nanos(span.endTimeUnixNano);
        if (start === null || end === null || end < start) continue;
        const spanKey = `${normalizedTraceId}:${span.spanId.toLowerCase()}`;
        if (seenSpans.has(spanKey)) continue;
        seenSpans.add(spanKey);
        receivedTraces.get(category).add(normalizedTraceId);
        durations.get(category).push(Number(end - start) / 1_000_000);
      }
    }
  }
}

function attribute(attributes, key) {
  if (!Array.isArray(attributes)) return undefined;
  const entry = attributes.find((item) => item?.key === key);
  const value = entry?.value;
  if (!value || typeof value !== 'object') return undefined;
  return value.stringValue ?? value.intValue;
}

function nanos(value) {
  if (typeof value !== 'string' || !/^\d+$/u.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function percentile95(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

function countRegistrations(registrations, category) {
  let count = 0;
  for (const registeredCategory of registrations.values())
    if (registeredCategory === category) count += 1;
  return count;
}

function summarize(values, registered, received) {
  return {
    p95Ms: percentile95(values),
    count: values.length,
    coverage: { registered, received },
  };
}

function combine(results, selectedCategories, durations) {
  const values = [];
  let registered = 0;
  let received = 0;
  for (const category of selectedCategories) {
    registered += results[category].coverage.registered;
    received += results[category].coverage.received;
    for (const value of durations.get(category)) values.push(value);
  }
  return {
    p95Ms: percentile95(values),
    count: values.length,
    coverage: { registered, received },
  };
}
