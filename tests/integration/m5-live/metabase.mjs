import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { provision } from '../../../infra/full/metabase-setup.mjs';

function inspectResource(container, args) {
  assert.match(container, /^[a-z0-9][a-z0-9_.-]+$/iu);
  const result = spawnSync('docker', ['exec', container, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  assert.equal(
    result.status,
    0,
    'Could not inspect the isolated Metabase source coordinates',
  );
  return result.stdout.trim();
}

export async function verifyMetabase(base, codeContainer, expectedVnd) {
  const biPassword = process.env.MEC_TEST_BI_PASSWORD;
  assert.match(biPassword, /^[0-9a-f]{64}$/u);
  const [host, port] = inspectResource(process.env.METABASE_CONTAINER, [
    'printenv',
    'MB_DB_HOST',
    'MB_DB_PORT',
  ]).split(/\r?\n/u);
  assert.match(host, /^[a-z0-9_.-]+$/iu);
  const database = inspectResource(codeContainer, [
    'python',
    '-c',
    "import os; from urllib.parse import urlsplit; print(urlsplit(os.environ['ANALYTICS_DATABASE_URL']).path.lstrip('/'))",
  ]);
  assert.match(database, /^analytics_[0-9a-f]{24}$/u);

  const email = 'business-fixture@example.test';
  const password = 'Aa1!' + randomBytes(24).toString('hex');
  const request = (path, { method = 'GET', token, body } = {}) =>
    fetch(new URL(path, base), {
      method,
      headers: {
        ...(token ? { 'x-metabase-session': token } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  const read = async (path, options) => {
    const response = await request(path, options);
    assert(response.ok, path + ' returned HTTP ' + response.status);
    return response.json();
  };

  const props = await read('/api/session/properties');
  assert(typeof props['setup-token'] === 'string' && props['setup-token']);
  await read('/api/setup', {
    method: 'POST',
    body: {
      token: props['setup-token'],
      user: { first_name: 'Business', last_name: 'Fixture', email, password },
      prefs: { site_name: 'Mini Commerce analytics', site_locale: 'en' },
    },
  });
  const config = {
    base: base.origin,
    email,
    password,
    host,
    port: Number(port),
    database,
    biPassword,
  };
  const first = await provision(config);
  assert.equal(first.cards, 4);
  assert.deepEqual(await provision(config), first);

  const { id: token } = await read('/api/session', {
    method: 'POST',
    body: { username: email, password },
  });
  const listings = await read('/api/dashboard', { token });
  const dashboards = Array.isArray(listings) ? listings : listings.data;
  const dashboard = dashboards.find(({ name }) => name === first.dashboard);
  assert(dashboard);
  const path = '/api/dashboard/' + dashboard.id;
  assert.equal((await request(path)).status, 401);
  const report = await read(path, { token });
  assert.equal(report.dashcards.length, 4);
  for (const widget of report.dashcards) {
    const result = await read('/api/card/' + widget.card_id + '/query', {
      method: 'POST',
      token,
      body: { parameters: [] },
    });
    assert.equal(result.status, 'completed');
    assert(result.data.rows.length > 0);
    if (widget.card.name.includes('Orders, merchandise and cash')) {
      const index = result.data.cols.findIndex(
        ({ name }) => name === 'collected_vnd',
      );
      assert(index >= 0);
      assert.equal(
        result.data.rows.reduce((sum, row) => sum + BigInt(row[index]), 0n),
        BigInt(expectedVnd),
      );
    }
  }
  console.log(
    'PASS M5 real protected Metabase dashboard, idempotent provisioning and exact published cash',
  );
}
