import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, open, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRun } from '../aspire-recovery/runtime.mjs';
import { countSignals, inspectLogs } from './signals.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const apphost = resolve(root, 'infra/apphost/apphost.mts');
const lockPath = resolve(root, 'infra/apphost/.aspire/mec-recovery.lock');
assert.equal(
  process.env.MEC_M6_ALERT_FULL,
  '1',
  'Full alert fixture requires explicit authorization',
);
assert(
  (await lstat(resolve(root, '.git'))).isFile(),
  'Dedicated worktree required',
);
const lock = await open(lockPath, 'wx');
let run;
try {
  run = createRun();
  // The graph's lifetime is deliberately not tied to any individual HTTP request.
  const ctx = await run.start();
  function cli(args) {
    const result = spawnSync('aspire', args, {
      cwd: root,
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    assert.equal(result.status, 0, 'Aspire CLI request failed');
    return result.stdout;
  }
  function sessions() {
    return JSON.parse(
      cli(['ps', '--format', 'Json', '--non-interactive', '--nologo']),
    ).filter(
      (item) =>
        typeof item.appHostPath === 'string' &&
        relative(apphost, item.appHostPath) === '',
    );
  }
  const initial = sessions();
  assert.equal(initial.length, 1, 'Expected the owned AppHost session');
  const session = initial[0];
  assert(
    Number.isSafeInteger(session.appHostPid) &&
      Number.isSafeInteger(session.cliPid),
  );
  function logs(resource) {
    const current = sessions();
    assert(
      current.length === 1 &&
        current[0].appHostPid === session.appHostPid &&
        current[0].cliPid === session.cliPid,
      'Refusing logs from another AppHost session',
    );
    return cli([
      'logs',
      resource,
      '--format',
      'Json',
      '--tail',
      '1000',
      '--apphost',
      apphost,
      '--non-interactive',
      '--nologo',
    ]);
  }
  Object.assign(process.env, {
    STOREFRONT_BASE_URL: ctx.urls.storefront,
    ADMIN_BASE_URL: ctx.urls.admin,
    MERCHANT_API_BASE_URL: ctx.urls.api,
    MEC_DEMO_ADMIN_PASSWORD: ctx.adminPassword,
  });
  const { admin, sku, staff, stockRoute } =
    await import('../m3-live/cart-quote.mjs');
  const sql = (input) =>
    ctx.docker(
      [
        'exec',
        '-i',
        ctx.containers.oltp,
        'psql',
        '-X',
        '-U',
        'postgres',
        '-d',
        'mec',
        '-qAt',
        '-v',
        'ON_ERROR_STOP=1',
      ],
      { input },
    );
  assert.match(sku.id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
  const before = JSON.parse(
    sql(
      `SELECT json_build_object('physical',physical,'version',version::text) FROM merchant.inventory_balances WHERE sku_id='${sku.id}';`,
    ),
  );
  assert(
    Number.isSafeInteger(before.physical) &&
      before.physical >= 0 &&
      /^\d+$/u.test(before.version),
  );
  const correlation = randomUUID();
  const canary = 'm6-alert-' + randomBytes(16).toString('hex');
  let attempted = false;
  try {
    attempted = true;
    sql(
      `BEGIN; ALTER TABLE merchant.inventory_balances DROP CONSTRAINT inventory_balances_quantities_check; UPDATE merchant.inventory_balances SET physical=-1 WHERE sku_id='${sku.id}'; COMMIT;`,
    );
    const response = await fetch(
      new URL('/api/v1' + stockRoute + '/adjustments', admin),
      {
        method: 'POST',
        headers: {
          Origin: admin.origin,
          Authorization: 'Bearer ' + staff.accessToken,
          'Content-Type': 'application/json',
          'Idempotency-Key': randomUUID(),
          'x-correlation-id': correlation,
        },
        body: JSON.stringify({
          deltaPhysical: 1,
          expectedVersion: before.version,
          reason: canary,
        }),
        signal: AbortSignal.timeout(12000),
      },
    );
    assert.equal(
      response.status,
      500,
      'Corrupt inventory must fail the adjustment',
    );
    const deadline = Date.now() + 30000;
    let matched = false;
    do {
      matched = inspectLogs(
        logs('merchant-api'),
        {
          event: 'inventory.invariant_violation',
          sku_id: sku.id,
          correlation_id: correlation,
        },
        [canary, staff.accessToken, ctx.adminPassword],
      );
      if (!matched) await delay(500);
    } while (!matched && Date.now() < deadline);
    assert(matched, 'Missing correlated inventory invariant resource log');
    assert.equal(
      sql(
        `SELECT physical || ':' || version::text FROM merchant.inventory_balances WHERE sku_id='${sku.id}';`,
      ),
      `-1:${before.version}`,
      'Failed adjustment must roll back',
    );
    console.log(
      'PASS correlated inventory invariant signal and synthetic redaction',
    );
  } finally {
    if (attempted) {
      sql(
        `BEGIN; UPDATE merchant.inventory_balances SET physical=${before.physical} WHERE sku_id='${sku.id}'; DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='merchant.inventory_balances'::regclass AND conname='inventory_balances_quantities_check') THEN ALTER TABLE merchant.inventory_balances ADD CONSTRAINT inventory_balances_quantities_check CHECK (physical >= 0 AND reserved >= 0 AND reserved <= physical); END IF; END $$; COMMIT;`,
      );
    }
  }
  const outageSignal = { event: 'pipeline_freshness_check_failed' };
  const earlierOutages = countSignals(logs('dagster-code'), outageSignal);
  await ctx.withAnalyticsPaused(async () => {
    const response = await fetch(new URL('/api/v1/analytics/status', admin), {
      headers: {
        Authorization: 'Bearer ' + staff.accessToken,
        Origin: admin.origin,
      },
      signal: AbortSignal.timeout(12000),
    });
    assert.equal(response.status, 503, 'Analytics outage must be visible');
    const deadline = Date.now() + 360000;
    let matched = false;
    do {
      const snapshot = logs('dagster-code');
      inspectLogs(snapshot, outageSignal, [
        canary,
        staff.accessToken,
        ctx.adminPassword,
      ]);
      matched = countSignals(snapshot, outageSignal) > earlierOutages;
      if (!matched) await delay(2000);
    } while (!matched && Date.now() < deadline);
    assert(matched, 'Missing pipeline freshness check failure resource log');
    console.log(
      'PASS analytics database outage produced freshness check failure',
    );
  });
} finally {
  try {
    await run?.cleanup();
  } finally {
    await lock.close();
    await rm(lockPath, { force: true });
  }
}
