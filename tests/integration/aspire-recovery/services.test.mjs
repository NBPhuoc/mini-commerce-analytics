import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureWithVerifiedServices, verifyServices } from './services.mjs';

const expected = {
  marker: 'a'.repeat(32),
  runId: '12345678-1234-1234-1234-123456789abc',
  metabaseId: '42',
};
const ctx = {
  urls: { dagster: 'http://127.0.0.1:3010', metabase: 'http://127.0.0.1:3011' },
};
const password = 'operator-password';

function mockServices(t, overrides = {}) {
  const calls = [];
  const run = {
    __typename: 'Run',
    runId: expected.runId,
    jobName: 'synthetic_runtime_job',
    status: 'SUCCESS',
    tags: [{ key: 'recovery_marker', value: expected.marker }],
    ...overrides.run,
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    calls.push({ path, ...options });
    let status = 200;
    let data;
    if (path === '/graphql') {
      data = overrides.graphql ?? { data: { runOrError: run } };
    } else if (path === '/api/health') {
      data = { status: 'ok' };
    } else if (path === '/api/collection') {
      status = overrides.anonymousStatus ?? 401;
      data = {};
    } else if (path === '/api/session' && options.method === 'POST') {
      status = overrides.loginStatus ?? 200;
      data = { id: 'session-token' };
    } else if (path === '/api/session' && options.method === 'DELETE') {
      data = {};
    } else if (path === '/api/collection/42') {
      status = overrides.collectionStatus ?? 200;
      data = overrides.collection ?? {
        id: 42,
        name: `recovery-${expected.marker}`,
        archived: false,
      };
    } else {
      throw new Error(`Unexpected request ${path}`);
    }
    return new Response(JSON.stringify(data), { status });
  });
  return calls;
}

test('saved service evidence is checked live with the operator and session is closed', async (t) => {
  const calls = mockServices(t);
  await verifyServices(ctx, expected, password);
  assert.deepEqual(
    calls.map(({ path, method }) => [path, method]),
    [
      ['/graphql', 'POST'],
      ['/api/health', 'GET'],
      ['/api/collection', 'GET'],
      ['/api/session', 'POST'],
      ['/api/collection/42', 'GET'],
      ['/api/session', 'DELETE'],
    ],
  );
  assert.deepEqual(JSON.parse(calls[0].body).variables, { id: expected.runId });
  assert.deepEqual(JSON.parse(calls[3].body), {
    username: `recovery-${expected.marker}@example.invalid`,
    password,
  });
  assert.equal(calls[4].headers['x-metabase-session'], 'session-token');
});

test('invalid saved evidence is rejected before contacting a service', async (t) => {
  const calls = mockServices(t);
  for (const bad of [
    { ...expected, marker: 'foreign' },
    { ...expected, runId: 'missing' },
    { ...expected, metabaseId: '../42' },
    { ...expected, metabaseId: 42 },
  ])
    await assert.rejects(
      verifyServices(ctx, bad, password),
      /Invalid recovery service evidence/u,
    );
  assert.equal(calls.length, 0);
});

test('missing, unsuccessful or mismatched Dagster runs reject saved evidence', async (t) => {
  for (const run of [
    { __typename: 'RunNotFoundError' },
    { runId: 'ffffffff-ffff-ffff-ffff-ffffffffffff' },
    { jobName: 'other' },
    { status: 'FAILURE' },
    { tags: [] },
    { tags: [{ key: 'recovery_marker', value: 'b'.repeat(32) }] },
    { tags: {} },
  ]) {
    await t.test(JSON.stringify(run), async (subtest) => {
      mockServices(subtest, { run });
      await assert.rejects(
        verifyServices(ctx, expected, password),
        /Dagster run does not match/u,
      );
    });
  }
});

test('GraphQL failure is not treated as valid Dagster evidence', async (t) => {
  mockServices(t, { graphql: { errors: [{ message: 'unavailable' }] } });
  await assert.rejects(
    verifyServices(ctx, expected, password),
    /Dagster run query failed/u,
  );
});

test('anonymous access or failed operator authentication rejects evidence', async (t) => {
  await t.test('anonymous metadata access', async (subtest) => {
    mockServices(subtest, { anonymousStatus: 200 });
    await assert.rejects(
      verifyServices(ctx, expected, password),
      /Anonymous Metabase metadata was not denied/u,
    );
  });
  await t.test('invalid credentials', async (subtest) => {
    mockServices(subtest, { loginStatus: 401 });
    await assert.rejects(
      verifyServices(ctx, expected, password),
      /Metabase login returned HTTP 401/u,
    );
  });
});

test('missing, foreign or archived Metabase collection rejects evidence and closes session', async (t) => {
  for (const overrides of [
    { collectionStatus: 404 },
    { collection: { id: 43, name: `recovery-${expected.marker}` } },
    { collection: { id: 42, name: 'foreign' } },
    {
      collection: {
        id: 42,
        name: `recovery-${expected.marker}`,
        archived: true,
      },
    },
  ]) {
    await t.test(JSON.stringify(overrides), async (subtest) => {
      const calls = mockServices(subtest, overrides);
      await assert.rejects(
        verifyServices(ctx, expected, password),
        /Metabase collection/u,
      );
      assert.equal(calls.at(-1).method, 'DELETE');
    });
  }
});

test('non-loopback service URLs are rejected before credentials are sent', async (t) => {
  const calls = mockServices(t);
  await assert.rejects(
    verifyServices(
      { urls: { ...ctx.urls, metabase: 'http://example.com' } },
      expected,
      password,
    ),
    /Service request failed/u,
  );
  assert(!calls.some(({ path }) => path === '/api/session'));
});

test('capture verifies both service records after writers stop and before producing backup', async () => {
  const events = [];
  const context = {
    containers: { analytics: 'analytics-container' },
    async captureWithWritersStopped(action) {
      events.push('stopped');
      try {
        return await action();
      } finally {
        events.push('resumed');
      }
    },
    async docker(args, { input }) {
      const database = args[args.indexOf('-d') + 1];
      events.push(database);
      assert.match(input, database === 'dagster' ? /run_tags/u : /collection/u);
      return '1';
    },
  };
  const result = await captureWithVerifiedServices(
    context,
    expected,
    async () => {
      events.push('backup');
      return 'archive input';
    },
  );
  assert.equal(result, 'archive input');
  assert.deepEqual(events, [
    'stopped',
    'dagster',
    'metabase',
    'backup',
    'resumed',
  ]);
});

test('service evidence removed before quiescence prevents backup and resumes writers', async () => {
  for (const missing of ['dagster', 'metabase']) {
    const events = [];
    const context = {
      containers: { analytics: 'analytics-container' },
      async captureWithWritersStopped(action) {
        events.push('stopped');
        try {
          return await action();
        } finally {
          events.push('resumed');
        }
      },
      async docker(args) {
        const database = args[args.indexOf('-d') + 1];
        events.push(database);
        return database === missing ? '0' : '1';
      },
    };
    await assert.rejects(
      captureWithVerifiedServices(context, expected, async () => {
        events.push('backup');
      }),
      /service evidence/u,
    );
    assert(!events.includes('backup'));
    assert.equal(events.at(-1), 'resumed');
  }
});
