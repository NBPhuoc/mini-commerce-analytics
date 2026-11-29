import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const workers = 30;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const syntheticEmail = /^m6-[a-z0-9-]+@example\.test$/u;
const version = (value) =>
  typeof value === 'string' && /^[1-9][0-9]{0,18}$/u.test(value);
const positiveVnd = (value) =>
  typeof value === 'string' && /^[1-9][0-9]*$/u.test(value);
const defaultDurationSeconds = 900;
const requestTimeoutMs = 10_000;
const histogramBoundsMs = [
  10, 25, 50, 100, 200, 500, 1_000, 1_500, 3_000, 5_000, 10_000,
];
const mix = [
  'catalog',
  'catalog',
  'catalog',
  'catalog',
  'catalog',
  'catalog',
  'orders',
  'orders',
  'cart',
  'checkout',
];

function usage() {
  return `Usage: node tests/integration/m6-load/run.mjs --out <absolute-path-outside-repo> [--smoke | --duration-seconds <1..900>]\n\nRequires M6_LOAD_FIXTURE and M6_LOAD_RUN_TOKEN. Fixture must describe a pre-seeded synthetic graph, 30 customer sessions, controlled stock, and the exact run identity.`;
}

function parseArgs(args) {
  let smoke = false;
  let durationSeconds = defaultDurationSeconds;
  let outputPath;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--help') return { help: true };
    if (arg === '--smoke') {
      smoke = true;
      durationSeconds = 30;
    } else if (arg === '--duration-seconds') {
      const value = Number(args[++index]);
      assert(
        Number.isSafeInteger(value) &&
          value >= 1 &&
          value <= defaultDurationSeconds,
        '--duration-seconds must be an integer from 1 to 900',
      );
      durationSeconds = value;
    } else if (arg === '--out') {
      outputPath = args[++index];
      assert(
        outputPath && !outputPath.startsWith('--'),
        '--out requires a file path',
      );
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  assert(
    !(smoke && durationSeconds !== 30),
    'Use either --smoke or --duration-seconds',
  );
  assert(
    outputPath,
    '--out is required so sanitized evidence is written explicitly outside the repository',
  );
  return { durationSeconds, outputPath, smoke };
}

function outsideRepository(path, label) {
  assert(isAbsolute(path), label + ' requires an absolute path');
  const absolute = resolve(path);
  const relativePath = relative(root, absolute);
  assert(
    relativePath.startsWith('..' + sep) || isAbsolute(relativePath),
    `${label} must be outside the repository`,
  );
  return absolute;
}

function validateLoopbackUrl(value, label) {
  const url = new URL(value);
  assert.equal(url.protocol, 'http:', `${label} must use local plain HTTP`);
  assert(
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname),
    `${label} must be loopback`,
  );
  assert.equal(url.username, '', `${label} cannot contain URL credentials`);
  assert.equal(url.password, '', `${label} cannot contain URL credentials`);
  assert.equal(url.search, '', `${label} cannot contain query parameters`);
  assert.equal(url.hash, '', `${label} cannot contain a fragment`);
  assert.equal(
    url.pathname,
    '/',
    `${label} must be an origin, not an arbitrary resource path`,
  );
  return url;
}

function validateFixture(fixture, runToken, durationSeconds) {
  assert.equal(fixture.schemaVersion, 1, 'Unsupported fixture schemaVersion');
  for (const key of ['fixtureId', 'runId', 'seed']) {
    assert.equal(typeof fixture[key], 'string', `Fixture ${key} is required`);
    assert(fixture[key].length > 0, `Fixture ${key} cannot be empty`);
  }
  assert.notEqual(
    fixture.fixtureId,
    fixture.runId,
    'Use distinct fixture and run identifiers',
  );
  assert(
    fixture.runTokenSha256 ===
      createHash('sha256').update(runToken).digest('hex'),
    'Run token does not identify this fixture',
  );
  const required =
    durationSeconds === defaultDurationSeconds
      ? { skus: 10_000, customers: 10_000, historicalOrders: 100_000 }
      : { skus: 1, customers: workers, historicalOrders: 0 };
  for (const [name, minimum] of Object.entries(required))
    assert(
      Number.isSafeInteger(fixture.cardinalities?.[name]) &&
        fixture.cardinalities[name] >= minimum,
      'Insufficient fixture count for ' + name,
    );
  assert(
    Array.isArray(fixture.customerSessions) &&
      fixture.customerSessions.length === workers,
    'Fixture must provide 30 distinct pre-seeded customer sessions',
  );
  assert(
    fixture.stock?.controlled === true,
    'Fixture must declare controlled pre-seeded stock',
  );
  assert(
    Array.isArray(fixture.stock.stockedSkuIds) &&
      fixture.stock.stockedSkuIds.length > 0,
    'Fixture must provide stock-backed SKU IDs',
  );
  assert(
    fixture.stock.availableUnitsBySku &&
      typeof fixture.stock.availableUnitsBySku === 'object',
    'Fixture must declare available units for stocked SKU IDs',
  );
  assert(
    fixture.stock.stockedSkuIds.every(
      (id) =>
        uuid.test(id) &&
        Number.isSafeInteger(fixture.stock.availableUnitsBySku[id]) &&
        fixture.stock.availableUnitsBySku[id] > 0,
    ),
    'Every workload SKU must be a UUID with positive stock',
  );
  for (const session of [
    fixture.operatorSession,
    ...fixture.customerSessions,
  ]) {
    assert(
      session?.accessToken && typeof session.accessToken === 'string',
      'Synthetic sessions must include access tokens',
    );
    assert(
      syntheticEmail.test(session.email),
      'Synthetic sessions require a fixture email',
    );
    if (durationSeconds > 300)
      assert(
        typeof session.password === 'string' && session.password.length > 0,
        'Synthetic sessions require a renewal password for long runs',
      );
  }
  for (const session of fixture.customerSessions)
    assert(
      uuid.test(session.addressId) && version(session.addressVersion),
      'Customer address and canonical version are required',
    );
  return {
    admin: validateLoopbackUrl(fixture.endpoints?.admin, 'admin endpoint'),
    storefront: validateLoopbackUrl(
      fixture.endpoints?.storefront,
      'storefront endpoint',
    ),
  };
}

function newHistogram() {
  return {
    boundsMs: histogramBoundsMs,
    buckets: Array(histogramBoundsMs.length + 1).fill(0),
    count: 0,
    maxMs: 0,
    sumMs: 0,
  };
}

function recordLatency(histogram, milliseconds) {
  const bucket = histogramBoundsMs.findIndex((bound) => milliseconds <= bound);
  histogram.buckets[bucket === -1 ? histogram.buckets.length - 1 : bucket] += 1;
  histogram.count += 1;
  histogram.sumMs += milliseconds;
  histogram.maxMs = Math.max(histogram.maxMs, milliseconds);
}

function percentile95(histogram) {
  if (histogram.count === 0) return null;
  const target = Math.ceil(histogram.count * 0.95);
  let cumulative = 0;
  for (let index = 0; index < histogram.buckets.length; index += 1) {
    cumulative += histogram.buckets[index];
    if (cumulative >= target)
      return index < histogramBoundsMs.length
        ? `<=${histogramBoundsMs[index]}ms`
        : `>${histogramBoundsMs.at(-1)}ms`;
  }
  return null;
}

function classifyStatus(status) {
  if (status >= 500) return 'http_5xx';
  if (status >= 400) return 'http_4xx';
  if (status < 200 || status >= 300) return 'http_unexpected_status';
  return null;
}

function accountFor(workerIndex, fixture) {
  return fixture.customerSessions[
    workerIndex % fixture.customerSessions.length
  ];
}

async function call(
  base,
  path,
  { token, method = 'GET', body, idempotencyKey, traceparent } = {},
  deadline,
) {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0)
    throw Object.assign(new Error('run_deadline_exceeded'), {
      kind: 'run_deadline',
    });
  const started = performance.now();
  const response = await fetch(new URL(`/api/v1${path}`, base), {
    method,
    headers: {
      Origin: base.origin,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(traceparent ? { traceparent } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(method === 'GET'
        ? {}
        : { 'Idempotency-Key': idempotencyKey ?? randomUUID() }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'error',
    signal: AbortSignal.timeout(Math.min(requestTimeoutMs, remainingMs)),
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw Object.assign(new Error('response_not_json'), {
      kind: 'protocol_error',
    });
  }
  return {
    data,
    durationMs: performance.now() - started,
    status: response.status,
  };
}

function checked(result, expectedStatuses) {
  const statusError = classifyStatus(result.status);
  if (statusError)
    throw Object.assign(new Error(statusError), {
      kind: statusError,
      status: result.status,
    });
  if (!expectedStatuses.includes(result.status))
    throw Object.assign(new Error('unexpected_success_status'), {
      kind: 'correctness_error',
      status: result.status,
    });
  return result.data;
}

export async function runLoad(
  args,
  env = process.env,
  { noteTrace, onStart, renewSession } = {},
) {
  const options = parseArgs(args);
  if (options.help) {
    console.log(usage());
    return;
  }

  const fixturePath = env.M6_LOAD_FIXTURE;
  const runToken = env.M6_LOAD_RUN_TOKEN;
  assert(
    fixturePath,
    'M6_LOAD_FIXTURE must point to the protected fixture manifest outside the repository',
  );
  assert(
    runToken && runToken.length >= 32,
    'M6_LOAD_RUN_TOKEN must be a generated per-run token of at least 32 characters',
  );
  outsideRepository(fixturePath, 'Fixture manifest');
  const fixtureFile = outsideRepository(
    await realpath(fixturePath),
    'Fixture manifest',
  );
  outsideRepository(options.outputPath, 'Evidence output');
  const outputFile = outsideRepository(
    resolve(
      await realpath(dirname(options.outputPath)),
      basename(options.outputPath),
    ),
    'Evidence output',
  );
  assert.notEqual(
    fixtureFile,
    outputFile,
    'Fixture and evidence output must be different paths',
  );
  const fixtureText = await readFile(fixtureFile, 'utf8');
  let fixture;
  try {
    fixture = JSON.parse(fixtureText);
  } catch {
    throw new Error('Fixture manifest must be valid JSON');
  }
  const endpoints = validateFixture(fixture, runToken, options.durationSeconds);
  const identities = [];
  const preflightDeadline = Date.now() + 25_000;
  for (const [base, session, expectedRoles] of [
    [endpoints.admin, fixture.operatorSession, ['Admin', 'Operator']],
    ...fixture.customerSessions.map((session) => [
      endpoints.storefront,
      session,
      ['Customer'],
    ]),
  ]) {
    const profile = checked(
      await call(
        base,
        '/me',
        { token: session.accessToken },
        preflightDeadline,
      ),
      [200],
    );
    assert(
      profile.email === session.email &&
        uuid.test(profile.id) &&
        expectedRoles.some((role) => profile.roles?.includes(role)) &&
        !identities.includes(profile.id),
      'The workload is limited to distinct authenticated synthetic fixture actors',
    );
    identities.push(profile.id);
  }
  for (const [index, session] of [
    fixture.operatorSession,
    ...fixture.customerSessions,
  ].entries())
    session.renewAt =
      options.durationSeconds > 300
        ? Date.now() + 240_000 + index * 1200
        : Infinity;
  const startedAt = new Date().toISOString();
  const deadline = Date.now() + options.durationSeconds * 1000;
  const selected = Object.fromEntries(mix.map((name) => [name, 0]));
  const completed = { ...selected };
  const failures = Object.create(null);
  const histograms = {
    catalog: newHistogram(),
    orders: newHistogram(),
    cart: newHistogram(),
    checkout: newHistogram(),
    orderPlacement: newHistogram(),
  };
  let correctnessErrors = 0;
  let nextOperation = 0;

  function timing(category) {
    if (!noteTrace) return {};
    const traceId = randomBytes(16).toString('hex');
    noteTrace(traceId, category);
    return {
      traceparent: `00-${traceId}-${randomBytes(8).toString('hex')}-01`,
    };
  }

  function sessionToken(base, session) {
    if (Date.now() < session.renewAt) return session.accessToken;
    session.renewal ??= (
      renewSession
        ? renewSession(base.origin, session.email, deadline)
        : call(
            base,
            '/auth/login',
            {
              method: 'POST',
              body: { email: session.email, password: session.password },
            },
            deadline,
          ).then((response) => checked(response, [200]))
    ).then(({ accessToken }) => {
      assert(
        typeof accessToken === 'string',
        'Synthetic access renewal did not return a token',
      );
      session.renewAt = deadline;
      session.accessToken = accessToken;
      return accessToken;
    });
    return session.renewal;
  }

  const sample = async (category, operation) => {
    selected[category] += 1;
    const started = performance.now();
    try {
      await operation();
      completed[category] += 1;
    } catch (error) {
      const kind =
        error.kind ??
        (error.name === 'AssertionError' ? 'correctness_error' : undefined) ??
        (error.name === 'TimeoutError' || error.name === 'AbortError'
          ? Date.now() >= deadline
            ? 'run_deadline'
            : 'timeout'
          : 'network_error');
      failures[kind] = (failures[kind] ?? 0) + 1;
      if (kind === 'correctness_error' || kind === 'protocol_error')
        correctnessErrors += 1;
      throw error;
    } finally {
      recordLatency(histograms[category], performance.now() - started);
    }
  };

  const runOperation = async (category, workerIndex) => {
    const customer = accountFor(workerIndex, fixture);
    const stocked = fixture.stock.stockedSkuIds;
    const skuId = stocked[workerIndex % stocked.length];
    if (category === 'catalog') {
      await sample(category, async () => {
        const result = await call(
          endpoints.storefront,
          '/products?page=1&pageSize=20',
          timing('catalog'),
          deadline,
        );
        checked(result, [200]);
        if (!result.data || !Array.isArray(result.data.items))
          throw Object.assign(new Error('catalog_shape_invalid'), {
            kind: 'correctness_error',
          });
      });
      return;
    }
    if (category === 'orders') {
      await sample(category, async () => {
        const result = await call(
          endpoints.admin,
          '/admin/orders?page=1&pageSize=20',
          {
            token: await sessionToken(endpoints.admin, fixture.operatorSession),
            ...timing('orders'),
          },
          deadline,
        );
        checked(result, [200]);
        if (!result.data || !Array.isArray(result.data.items))
          throw Object.assign(new Error('orders_shape_invalid'), {
            kind: 'correctness_error',
          });
      });
      return;
    }
    if (category === 'cart') {
      await sample(category, async () => {
        const before = await call(
          endpoints.storefront,
          '/cart',
          { token: await sessionToken(endpoints.storefront, customer) },
          deadline,
        );
        const cart = checked(before, [200]);
        if (!version(cart?.version))
          throw Object.assign(new Error('cart_version_invalid'), {
            kind: 'correctness_error',
          });
        const result = await call(
          endpoints.storefront,
          `/cart/lines/${encodeURIComponent(skuId)}`,
          {
            token: await sessionToken(endpoints.storefront, customer),
            method: 'PUT',
            body: { quantity: 1, expectedVersion: cart.version },
          },
          deadline,
        );
        const updated = checked(result, [200]);
        if (!version(updated?.version))
          throw Object.assign(new Error('updated_cart_version_invalid'), {
            kind: 'correctness_error',
          });
      });
      return;
    }

    await sample(category, async () => {
      const before = await call(
        endpoints.storefront,
        '/cart',
        { token: await sessionToken(endpoints.storefront, customer) },
        deadline,
      );
      const cart = checked(before, [200]);
      if (!version(cart?.version))
        throw Object.assign(new Error('cart_version_invalid'), {
          kind: 'correctness_error',
        });
      const changed = await call(
        endpoints.storefront,
        `/cart/lines/${encodeURIComponent(skuId)}`,
        {
          token: await sessionToken(endpoints.storefront, customer),
          method: 'PUT',
          body: { quantity: 1, expectedVersion: cart.version },
        },
        deadline,
      );
      const cartAfter = checked(changed, [200]);
      const quoteResult = await call(
        endpoints.storefront,
        '/checkout/quotes',
        {
          token: await sessionToken(endpoints.storefront, customer),
          method: 'POST',
          body: {
            cartVersion: cartAfter.version,
            addressId: customer.addressId,
            addressVersion: customer.addressVersion,
          },
        },
        deadline,
      );
      const quote = checked(quoteResult, [201]);
      if (
        !quote?.id ||
        !quote?.fingerprint ||
        !version(quote?.version) ||
        !positiveVnd(quote.total) ||
        quote.paymentMethod !== 'ONLINE_MOCK'
      )
        throw Object.assign(
          new Error('positive_online_quote_invariant_failed'),
          {
            kind: 'correctness_error',
          },
        );
      const placementStarted = performance.now();
      const placed = await call(
        endpoints.storefront,
        '/orders',
        {
          token: await sessionToken(endpoints.storefront, customer),
          method: 'POST',
          idempotencyKey: randomUUID(),
          ...timing('orderPlacement'),
          body: {
            quoteId: quote.id,
            quoteVersion: quote.version,
            confirmFingerprint: quote.fingerprint,
          },
        },
        deadline,
      );
      recordLatency(
        histograms.orderPlacement,
        performance.now() - placementStarted,
      );
      const order = checked(placed, [201]);
      if (
        !order?.id ||
        order.paymentMethod !== 'ONLINE_MOCK' ||
        !positiveVnd(order.total) ||
        order.paymentStatus !== 'UNPAID' ||
        order.status !== 'AWAITING_PAYMENT'
      )
        throw Object.assign(new Error('new_order_invariant_failed'), {
          kind: 'correctness_error',
        });
    });
  };

  const worker = async (workerIndex) => {
    while (Date.now() < deadline) {
      const category = mix[nextOperation++ % mix.length];
      try {
        await runOperation(category, workerIndex);
      } catch {
        // Keep the bounded workload running; failures are classified in evidence.
      }
    }
  };
  onStart?.();
  await Promise.all(
    Array.from({ length: workers }, (_, index) => worker(index)),
  );

  const endedAt = new Date().toISOString();
  const evidence = {
    format: 'm6-load-client-evidence-v1',
    nfr03Acceptance: false,
    run: {
      fixtureId: fixture.fixtureId,
      runId: fixture.runId,
      seed: fixture.seed,
      startedAt,
      endedAt,
      durationSeconds: options.durationSeconds,
      smoke: options.smoke,
      workers,
    },
    fixture: {
      declaredCardinalities: fixture.cardinalities,
      skuPoolSize: fixture.stock.stockedSkuIds.length,
    },
    workload: {
      plannedMixPercent: { catalog: 60, orders: 20, cart: 10, checkout: 10 },
      selectedOperations: selected,
      completedOperations: completed,
    },
    clientRoundTrip: Object.fromEntries(
      Object.entries(histograms).map(([category, histogram]) => [
        category,
        { ...histogram, p95Bucket: percentile95(histogram) },
      ]),
    ),
    serverTelemetry: {
      available: false,
      readP95Ms: null,
      orderCreationP95Ms: null,
      note: 'Not composed; client round-trip is not server-side latency evidence.',
    },
    errors: { classifiedCounts: failures, correctnessErrors },
    limitations: [
      'Fixture cardinalities are declared by the pre-seed manifest and are not independently queried from the database.',
      'Stock, ledger and before/after database assertions must be captured by the fixture owner; this client driver does not mutate or inspect database state.',
      'Concurrent ELT, host/image evidence, warmup and server telemetry collector are not composed.',
    ],
  };
  await writeFile(outputFile, JSON.stringify(evidence, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  console.log(
    JSON.stringify({
      outputFile,
      runId: fixture.runId,
      selectedOperations: selected,
      errors: failures,
      correctnessErrors,
    }),
  );
  return evidence;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runLoad(process.argv.slice(2))
    .then((evidence) => {
      if (evidence?.errors.correctnessErrors > 0) process.exitCode = 1;
    })
    .catch((error) => {
      console.error(`${error.name}: ${error.message}`);
      console.error(usage());
      process.exitCode = 1;
    });
}
