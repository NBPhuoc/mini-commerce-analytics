import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };
import pg from '../../../apps/merchant-api/node_modules/pg/lib/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const secret = () => randomBytes(24).toString('hex');
const passwords = {
  postgres: secret(),
  merchant_migrator: secret(),
  merchant_runtime: secret(),
  merchant_extractor: secret(),
  mock_migrator: secret(),
  mock_runtime: secret(),
};
const container = `mec-m1-access-${randomBytes(8).toString('hex')}`;
const docker = (...args) => {
  const result = spawnSync('docker', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: passwords.postgres },
  });
  if (result.status !== 0) throw new Error(`docker ${args[0]} failed`);
  return result.stdout.trim();
};
const run = (file, env) => {
  const result = spawnSync(process.execPath, [file], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) throw new Error(`${file} failed: ${result.stderr}`);
};
const url = (role, port, database = 'postgres') =>
  `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/${database}`;

let started = false;
let admin;
let fixture;
let verifier;
let app;
try {
  const image = pins.images.postgres;
  docker(
    'run',
    '-d',
    '--name',
    container,
    '-e',
    'POSTGRES_PASSWORD',
    '--tmpfs',
    '/var/lib/postgresql/data',
    '-p',
    '127.0.0.1::5432',
    `${image.repository}:${image.tag}@${image.digest}`,
  );
  started = true;
  const port = docker('port', container, '5432/tcp').split(':').at(-1);
  const adminUrl = url('postgres', port);
  for (let attempt = 0; attempt < 60; attempt++) {
    admin = new pg.Client({ connectionString: adminUrl });
    try {
      await admin.connect();
      break;
    } catch (error) {
      await admin.end().catch(() => {});
      admin = undefined;
      if (attempt === 59) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  const bootstrapEnv = {
    APP_ENV: 'test',
    BOOTSTRAP_ADMIN_DATABASE_URL: adminUrl,
    MERCHANT_MIGRATOR_PASSWORD: passwords.merchant_migrator,
    MERCHANT_RUNTIME_PASSWORD: passwords.merchant_runtime,
    MERCHANT_EXTRACTOR_PASSWORD: passwords.merchant_extractor,
    MOCK_MIGRATOR_PASSWORD: passwords.mock_migrator,
    MOCK_RUNTIME_PASSWORD: passwords.mock_runtime,
  };
  run('infra/postgres/oltp/bootstrap.mjs', bootstrapEnv);
  run('scripts/migrate.mjs', {
    ...bootstrapEnv,
    MERCHANT_MIGRATOR_DATABASE_URL: url('merchant_migrator', port),
    MOCK_MIGRATOR_DATABASE_URL: url('mock_migrator', port),
  });
  const runtimeUrl = url('merchant_runtime', port);
  process.env.APP_ENV = 'test';
  process.env.MERCHANT_DATABASE_URL = runtimeUrl;
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.JWT_ISSUER = 'm1-access-fixture';
  process.env.JWT_AUDIENCE = 'm1-access-fixture';
  fixture = new pg.Pool({ connectionString: adminUrl });
  verifier = new pg.Pool({ connectionString: runtimeUrl });
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { AccessAdminModule } =
    await import('../../../apps/merchant-api/dist/modules/access-admin/access-admin.module.js');
  const { signAccessToken } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-token.js');
  const prefix = `m1-access-${randomUUID()}`;
  const makeAccount = async (email, role) => {
    const id = randomUUID();
    await fixture.query(
      `INSERT INTO merchant.accounts (id, email_normalized, password_hash, display_name)
       VALUES ($1, $2, 'fixture-not-a-login-hash', $3)`,
      [id, `${prefix}-${email}@example.invalid`, `Synthetic ${email}`],
    );
    await fixture.query(
      'INSERT INTO merchant.account_roles (account_id, role_code) VALUES ($1, $2)',
      [id, role],
    );
    const session = await fixture.query(
      `INSERT INTO merchant.sessions (account_id, expires_at)
       VALUES ($1, clock_timestamp() + interval '1 day') RETURNING id`,
      [id],
    );
    return { id, sessionId: session.rows[0].id };
  };

  const [target, firstAdmin, secondAdmin, operator] = await Promise.all([
    makeAccount('customer', 'CUSTOMER'),
    makeAccount('admin-a', 'ADMIN'),
    makeAccount('admin-b', 'ADMIN'),
    makeAccount('operator', 'OPERATOR'),
  ]);
  app = await NestFactory.create(AccessAdminModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  const origin = `http://127.0.0.1:${address.port}/api/v1/admin`;
  const token = (actor) =>
    `Bearer ${signAccessToken(actor.id, actor.sessionId)}`;
  const request = async (actor, path, method = 'GET', body, key) => {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: {
        authorization: token(actor),
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(key ? { 'idempotency-key': key } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };

  const page = await request(firstAdmin, '/accounts?page=1&pageSize=100');
  assert.equal(page.status, 200);
  assert(page.body.items.some((account) => account.id === target.id));
  assert.equal(
    (
      await request(
        { id: firstAdmin.id, sessionId: operator.sessionId },
        '/accounts',
      )
    ).status,
    401,
  );
  assert.equal((await request(operator, '/accounts')).status, 403);
  assert.equal(
    (
      await request(
        operator,
        `/accounts/${target.id}/lock`,
        'POST',
        { reason: 'synthetic denial test' },
        randomUUID(),
      )
    ).status,
    403,
  );
  const key = randomUUID();
  const lock = await request(
    firstAdmin,
    `/accounts/${target.id}/lock`,
    'POST',
    { reason: 'synthetic access test' },
    key,
  );
  assert.equal(lock.status, 200);
  assert.equal(lock.body.status, 'LOCKED');
  const replay = await request(
    firstAdmin,
    `/accounts/${target.id}/lock`,
    'POST',
    { reason: 'synthetic access test' },
    key,
  );
  assert.deepEqual(replay.body, lock.body);
  const mismatch = await request(
    firstAdmin,
    `/accounts/${target.id}/lock`,
    'POST',
    { reason: 'different request' },
    key,
  );
  assert.equal(mismatch.status, 409);
  const conflictKey = randomUUID();
  const rejectLock = () =>
    request(
      firstAdmin,
      `/accounts/${target.id}/lock`,
      'POST',
      { reason: 'synthetic state conflict' },
      conflictKey,
    );
  assert.equal((await rejectLock()).status, 409);
  const revoked = await verifier.query(
    'SELECT revoked_at FROM merchant.sessions WHERE id = $1',
    [target.sessionId],
  );
  assert(revoked.rows[0].revoked_at);

  for (const [verb, expected] of [
    ['unlock', 'ACTIVE'],
    ['disable', 'DISABLED'],
    ['reactivate', 'ACTIVE'],
  ]) {
    const result = await request(
      firstAdmin,
      `/accounts/${target.id}/${verb}`,
      'POST',
      { reason: 'synthetic access test' },
      randomUUID(),
    );
    assert.equal(result.status, 200);
    assert.equal(result.body.status, expected);
  }
  assert.equal((await rejectLock()).status, 409);
  const replace = await request(
    firstAdmin,
    `/accounts/${target.id}/roles`,
    'POST',
    { roles: ['Operator'], reason: 'synthetic access test' },
    randomUUID(),
  );
  assert.equal(replace.status, 200);
  assert.deepEqual(replace.body.roles, ['Operator']);
  const audit = await request(
    firstAdmin,
    `/audit?accountId=${target.id}&pageSize=100`,
  );
  assert.equal(audit.status, 200);
  assert(audit.body.items.length >= 5);
  assert(
    audit.body.items.every(
      (event) => !JSON.stringify(event).includes('synthetic access test'),
    ),
  );
  const journal = await admin.query(
    `SELECT version FROM merchant.change_journal WHERE entity = 'customer' AND entity_key = $1 ORDER BY revision DESC LIMIT 1`,
    [target.id],
  );
  assert(journal.rowCount > 0);

  const removeAdminRole = (actor) =>
    request(
      actor,
      `/accounts/${actor.id}/roles`,
      'POST',
      { roles: ['Customer'], reason: 'synthetic contention test' },
      randomUUID(),
    );
  const concurrent = await Promise.all([
    removeAdminRole(firstAdmin),
    removeAdminRole(secondAdmin),
  ]);
  assert.equal(concurrent.filter((result) => result.status === 200).length, 1);
  assert(concurrent.every((result) => [200, 403, 409].includes(result.status)));
  const admins = await verifier.query(
    `SELECT a.id FROM merchant.accounts a
      JOIN merchant.account_roles r ON r.account_id = a.id
     WHERE a.status = 'ACTIVE' AND r.role_code = 'ADMIN'`,
  );
  assert.equal(admins.rowCount, 1);
  const survivingAdmin = [firstAdmin, secondAdmin].find(
    (actor) => actor.id === admins.rows[0].id,
  );
  assert(survivingAdmin);
  const deniedKey = randomUUID();
  const rejectLastAdmin = () =>
    request(
      survivingAdmin,
      `/accounts/${survivingAdmin.id}/roles`,
      'POST',
      { roles: ['Customer'], reason: 'synthetic last-admin replay' },
      deniedKey,
    );
  for (let attempt = 0; attempt < 2; attempt++) {
    const rejected = await rejectLastAdmin();
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.code, 'CONFLICT');
  }
  const denial = await verifier.query(
    `SELECT outcome, result_ref FROM merchant.operation_keys
      WHERE actor_id = $1 AND action = 'role.assign' AND key = $2`,
    [survivingAdmin.id, deniedKey],
  );
  assert.equal(denial.rowCount, 1);
  assert.equal(denial.rows[0].outcome, 'CONFLICT');
  const deniedAudit = await verifier.query(
    'SELECT outcome FROM merchant.audit_events WHERE id = $1',
    [denial.rows[0].result_ref],
  );
  assert.equal(deniedAudit.rowCount, 1);
  assert.equal(deniedAudit.rows[0].outcome, 'DENIED');
  console.log(
    'm1-customer-access: routes, replay, session revocation, journal, audit redaction, and concurrent last-Admin guard passed',
  );
} finally {
  if (app) await app.close();
  await Promise.all(
    [fixture?.end(), verifier?.end(), admin?.end()].filter(Boolean),
  );
  if (started) docker('rm', '-f', '-v', container);
}
