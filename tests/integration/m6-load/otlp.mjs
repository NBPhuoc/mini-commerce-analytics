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

export async function startLoadCollector({ token }) {
  if (typeof token !== 'string' || token.length === 0)
    throw new TypeError('A non-empty collector token is required');

  const registrations = new Map();
  const durations = new Map(categories.map((category) => [category, []]));
  const receivedTraces = new Map(
    categories.map((category) => [category, new Set()]),
  );
  const seenSpans = new Set();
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
        payload = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
      } catch {
        reply(400, '{}');
        return;
      }
      collect(payload, registrations, durations, receivedTraces, seenSpans);
      reply(200, '{}');
    });
    request.on('error', () => {
      if (!response.headersSent) reply(400, '{}');
    });
  });

  server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise((resolve) => server.close(resolve));
    throw new Error('Collector failed to bind a loopback TCP port');
  }

  return {
    origin: `http://127.0.0.1:${address.port}`,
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
      if (!server.listening) return Promise.resolve();
      return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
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
  return value.stringValue;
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
