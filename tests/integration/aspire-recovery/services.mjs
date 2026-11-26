import { randomBytes } from 'node:crypto';

const markerPattern = /^[0-9a-f]{32}$/;
const runPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const idPattern = /^[1-9][0-9]{0,9}$/;
const tagKey = 'recovery_marker';

function origin(value) {
  const url = new URL(value);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username || url.password || url.pathname !== '/' || url.search || url.hash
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
    !expected || !markerPattern.test(expected.marker) ||
    !runPattern.test(expected.runId) || !idPattern.test(expected.metabaseId)
  ) throw new Error('Invalid recovery service evidence');
  return expected;
}

async function dagsterRun(ctx, runId) {
  const result = await request(ctx.urls.dagster, '/graphql', {
    method: 'POST',
    body: {
      query: 'query RecoveryRun($id: ID!) { runOrError(runId: $id) { __typename ... on Run { runId jobName status tags { key value } } } }',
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
  const health = success(await request(ctx.urls.metabase, '/api/health'), 'Metabase health');
  if (health?.status !== 'ok') throw new Error('Metabase is not healthy');
  const anonymous = await request(ctx.urls.metabase, '/api/collection');
  if (![401, 403].includes(anonymous.status)) {
    throw new Error(`Anonymous Metabase metadata was not denied (HTTP ${anonymous.status})`);
  }
}

// After restore no operator password or session is retained. Read only the
// synthetic collection's ID and name from the owned Metabase metadata database;
// health and anonymous access are independently checked through the live API.
async function collectionIds(ctx, marker) {
  const sql = `BEGIN READ ONLY; SELECT id FROM collection WHERE name = 'recovery-${marker}' ORDER BY id; COMMIT;`;
  const output = await ctx.docker([
    'exec', '-i', ctx.containers.analytics, 'sh', '-c',
    'exec psql -X -q -t -A -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d metabase',
  ], { input: sql });
  const ids = output ? output.split(/\s+/) : [];
  if (ids.some((id) => !idPattern.test(id))) throw new Error('Invalid Metabase metadata lookup result');
  return ids;
}

export async function seedServices(ctx, marker) {
  if (!markerPattern.test(marker)) throw new Error('Invalid recovery marker');
  const output = await ctx.docker([
    'exec', ctx.containers.dagsterCode, 'python', '-c',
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
  const props = success(await request(ctx.urls.metabase, '/api/session/properties'), 'Metabase setup properties');
  if (!props?.['setup-token']) throw new Error('Metabase requires a fresh uninitialized instance');
  const password = `Aa1!${randomBytes(32).toString('hex')}`;
  const email = `recovery-${marker}@example.invalid`;
  success(await request(ctx.urls.metabase, '/api/setup', {
    method: 'POST',
    body: {
      token: props['setup-token'],
      user: { first_name: 'Recovery', last_name: 'Operator', email, password },
      prefs: { site_name: 'Synthetic recovery', site_locale: 'en' },
    },
  }), 'Metabase setup');
  const session = success(await request(ctx.urls.metabase, '/api/session', {
    method: 'POST', body: { username: email, password },
  }), 'Metabase login');
  if (typeof session?.id !== 'string' || !session.id) throw new Error('Metabase login returned no session');
  const collection = success(await request(ctx.urls.metabase, '/api/collection', {
    method: 'POST', token: session.id, body: { name: `recovery-${marker}` },
  }), 'Metabase collection creation');
  const metabaseId = String(collection?.id);
  const expected = evidence({ runId, marker, metabaseId });
  const observed = success(await request(ctx.urls.metabase, `/api/collection/${metabaseId}`, {
    token: session.id,
  }), 'Metabase collection lookup');
  if (String(observed?.id) !== metabaseId || observed?.name !== `recovery-${marker}`) {
    throw new Error('Metabase collection does not match recovery evidence');
  }
  await verifyServices(ctx, expected);
  return expected;
}

export async function verifyFreshServices(ctx, expected) {
  evidence(expected);
  const run = await dagsterRun(ctx, expected.runId);
  if (run.__typename !== 'RunNotFoundError') throw new Error('Fresh Dagster can see the source run');
  await checkMetabaseAccess(ctx);
  if ((await collectionIds(ctx, expected.marker)).length) {
    throw new Error('Fresh Metabase can see the source collection');
  }
}

export async function verifyServices(ctx, expected) {
  evidence(expected);
  const run = await dagsterRun(ctx, expected.runId);
  if (
    run.__typename !== 'Run' || run.runId !== expected.runId ||
    run.jobName !== 'synthetic_runtime_job' || run.status !== 'SUCCESS' ||
    !run.tags?.some((tag) => tag.key === tagKey && tag.value === expected.marker)
  ) throw new Error('Restored Dagster run does not match recovery evidence');
  await checkMetabaseAccess(ctx);
  const ids = await collectionIds(ctx, expected.marker);
  if (ids.length !== 1 || ids[0] !== expected.metabaseId) {
    throw new Error('Restored Metabase collection does not match recovery evidence');
  }
}
