const markerPattern = /^[0-9a-f]{32}$/;
const runPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const idPattern = /^[1-9][0-9]{0,9}$/;
const tagKey = 'recovery_marker';

function origin(value) {
  const url = new URL(value);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Service URL must be a loopback HTTP origin');
  }
  return url.origin;
}

async function request(base, path, { method = 'GET', body, token } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['x-metabase-session'] = token;
  let response;
  try {
    response = await fetch(origin(base) + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
    });
    const reader = response.body?.getReader();
    const chunks = [];
    let size = 0;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 1024 * 1024) {
          await reader.cancel();
          throw new Error('response too large');
        }
        chunks.push(value);
      }
    }
    const text = Buffer.concat(chunks).toString('utf8');
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: response.status, data };
  } catch {
    throw new Error(`Service request failed: ${method} ${path}`);
  }
}

function success(result, label) {
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`${label} returned HTTP ${result.status}`);
  }
  return result.data;
}

function evidence(expected) {
  if (
    !expected ||
    typeof expected.marker !== 'string' ||
    !markerPattern.test(expected.marker) ||
    typeof expected.runId !== 'string' ||
    !runPattern.test(expected.runId) ||
    typeof expected.metabaseId !== 'string' ||
    !idPattern.test(expected.metabaseId)
  )
    throw new Error('Invalid recovery service evidence');
  return expected;
}

async function dagsterRun(ctx, runId) {
  const result = await request(ctx.urls.dagster, '/graphql', {
    method: 'POST',
    body: {
      query:
        'query RecoveryRun($id: ID!) { runOrError(runId: $id) { __typename ... on Run { runId jobName status tags { key value } } } }',
      variables: { id: runId },
    },
  });
  const data = success(result, 'Dagster GraphQL');
  if (data?.errors?.length || !data?.data?.runOrError?.__typename) {
    throw new Error('Dagster run query failed');
  }
  return data.data.runOrError;
}

async function checkMetabaseAccess(ctx) {
  const health = success(
    await request(ctx.urls.metabase, '/api/health'),
    'Metabase health',
  );
  if (health?.status !== 'ok') throw new Error('Metabase is not healthy');
  const anonymous = await request(ctx.urls.metabase, '/api/collection');
  if (![401, 403].includes(anonymous.status)) {
    throw new Error(
      `Anonymous Metabase metadata was not denied (HTTP ${anonymous.status})`,
    );
  }
}

async function withOperator(ctx, marker, password, action) {
  const session = success(
    await request(ctx.urls.metabase, '/api/session', {
      method: 'POST',
      body: { username: `recovery-${marker}@example.invalid`, password },
    }),
    'Metabase login',
  );
  if (typeof session?.id !== 'string' || !session.id)
    throw new Error('Metabase login returned no session');
  try {
    return await action(session.id);
  } finally {
    success(
      await request(ctx.urls.metabase, '/api/session', {
        method: 'DELETE',
        token: session.id,
      }),
      'Metabase logout',
    );
  }
}

export async function seedServices(ctx, marker, password) {
  if (!markerPattern.test(marker)) throw new Error('Invalid recovery marker');
  const output = await ctx.docker([
    'exec',
    ctx.containers.dagsterCode,
    'python',
    '-c',
    'import json, sys\nfrom dagster import DagsterInstance\nfrom mec_elt.definitions import definitions\nresult = definitions.get_job_def("synthetic_runtime_job").execute_in_process(instance=DagsterInstance.get(), tags={"recovery_marker": sys.argv[1]})\nassert result.success\nprint(json.dumps({"runId": result.run_id}))',
    marker,
  ]);
  let runId;
  try {
    runId = JSON.parse(output.trim().split('\n').at(-1)).runId;
  } catch {
    throw new Error('Dagster did not return a run ID');
  }
  if (!runPattern.test(runId)) throw new Error('Invalid Dagster run ID');

  await checkMetabaseAccess(ctx);
  const props = success(
    await request(ctx.urls.metabase, '/api/session/properties'),
    'Metabase setup properties',
  );
  if (!props?.['setup-token'])
    throw new Error('Metabase requires a fresh uninitialized instance');
  const email = `recovery-${marker}@example.invalid`;
  success(
    await request(ctx.urls.metabase, '/api/setup', {
      method: 'POST',
      body: {
        token: props['setup-token'],
        user: {
          first_name: 'Recovery',
          last_name: 'Operator',
          email,
          password,
        },
        prefs: { site_name: 'Synthetic recovery', site_locale: 'en' },
      },
    }),
    'Metabase setup',
  );
  const expected = await withOperator(ctx, marker, password, async (token) => {
    const collection = success(
      await request(ctx.urls.metabase, '/api/collection', {
        method: 'POST',
        token,
        body: { name: `recovery-${marker}` },
      }),
      'Metabase collection creation',
    );
    return evidence({ runId, marker, metabaseId: String(collection?.id) });
  });
  await verifyServices(ctx, expected, password);
  return expected;
}

export async function verifyFreshServices(ctx, expected) {
  evidence(expected);
  const run = await dagsterRun(ctx, expected.runId);
  if (run.__typename !== 'RunNotFoundError')
    throw new Error('Fresh Dagster can see the source run');
  await checkMetabaseAccess(ctx);
  const props = success(
    await request(ctx.urls.metabase, '/api/session/properties'),
    'Fresh Metabase setup properties',
  );
  if (!props?.['setup-token'])
    throw new Error('Fresh Metabase already has setup metadata');
}

export async function verifyServices(ctx, expected, password) {
  evidence(expected);
  const run = await dagsterRun(ctx, expected.runId);
  if (
    run.__typename !== 'Run' ||
    run.runId !== expected.runId ||
    run.jobName !== 'synthetic_runtime_job' ||
    run.status !== 'SUCCESS' ||
    !Array.isArray(run.tags) ||
    !run.tags.some(
      (tag) => tag?.key === tagKey && tag.value === expected.marker,
    )
  )
    throw new Error('Restored Dagster run does not match recovery evidence');
  await checkMetabaseAccess(ctx);
  await withOperator(ctx, expected.marker, password, async (token) => {
    const collection = success(
      await request(
        ctx.urls.metabase,
        `/api/collection/${expected.metabaseId}`,
        {
          token,
        },
      ),
      'Metabase collection lookup',
    );
    if (
      String(collection?.id) !== expected.metabaseId ||
      collection?.name !== `recovery-${expected.marker}` ||
      collection?.archived === true
    ) {
      throw new Error('Metabase collection does not match recovery evidence');
    }
  });
}

// Service APIs are stopped during capture. Check the backing records after
// writers drain so the subsequently dumped databases contain the evidence.
export async function captureWithVerifiedServices(ctx, expected, action) {
  evidence(expected);
  return ctx.captureWithWritersStopped(async () => {
    const queries = [
      [
        'dagster',
        `SELECT count(*) FROM runs r WHERE r.run_id = '${expected.runId}' AND r.pipeline_name = 'synthetic_runtime_job' AND r.status = 'SUCCESS' AND EXISTS (SELECT 1 FROM run_tags t WHERE t.run_id = r.run_id AND t.key = '${tagKey}' AND t.value = '${expected.marker}');`,
      ],
      [
        'metabase',
        `SELECT count(*) FROM collection WHERE id = ${expected.metabaseId} AND name = 'recovery-${expected.marker}' AND archived IS NOT TRUE;`,
      ],
    ];
    for (const [database, input] of queries) {
      const count = await ctx.docker(
        [
          'exec',
          '-i',
          ctx.containers.analytics,
          'psql',
          '-X',
          '-v',
          'ON_ERROR_STOP=1',
          '-U',
          'postgres',
          '-d',
          database,
          '-qAt',
        ],
        { input },
      );
      if (count !== '1')
        throw new Error(`Missing or changed ${database} service evidence`);
    }
    return action();
  });
}
