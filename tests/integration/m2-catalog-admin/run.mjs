import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };
import pg from '../../../apps/merchant-api/node_modules/pg/lib/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const secret = () => randomBytes(24).toString('hex');
const passwords = Object.fromEntries(
  [
    'postgres',
    'merchant_migrator',
    'merchant_runtime',
    'merchant_extractor',
    'mock_migrator',
    'mock_runtime',
  ].map((role) => [role, secret()]),
);
const container = `mec-m2-catalog-admin-${randomBytes(8).toString('hex')}`;
const docker = (...args) => {
  const result = spawnSync('docker', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: passwords.postgres },
  });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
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
const url = (role, port) =>
  `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/postgres`;
let started = false;
let admin;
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
  const env = {
    APP_ENV: 'test',
    BOOTSTRAP_ADMIN_DATABASE_URL: adminUrl,
    MERCHANT_MIGRATOR_PASSWORD: passwords.merchant_migrator,
    MERCHANT_RUNTIME_PASSWORD: passwords.merchant_runtime,
    MERCHANT_EXTRACTOR_PASSWORD: passwords.merchant_extractor,
    MOCK_MIGRATOR_PASSWORD: passwords.mock_migrator,
    MOCK_RUNTIME_PASSWORD: passwords.mock_runtime,
  };
  run('infra/postgres/oltp/bootstrap.mjs', env);
  run('scripts/migrate.mjs', {
    ...env,
    MERCHANT_MIGRATOR_DATABASE_URL: url('merchant_migrator', port),
    MOCK_MIGRATOR_DATABASE_URL: url('mock_migrator', port),
  });
  process.env.APP_ENV = 'test';
  process.env.MERCHANT_DATABASE_URL = url('merchant_runtime', port);
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.JWT_ISSUER = 'm2-catalog-fixture';
  process.env.JWT_AUDIENCE = 'm2-catalog-fixture';
  const { NestFactory } =
    await import('../../../apps/merchant-api/node_modules/@nestjs/core/index.js');
  const { CatalogAdminModule } =
    await import('../../../apps/merchant-api/dist/modules/catalog-admin/catalog-admin.module.js');
  const { signAccessToken } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity-token.js');
  async function actor(role) {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO merchant.accounts (id,email_normalized,password_hash,display_name) VALUES ($1,$2,'fixture-only','Synthetic')`,
      [id, `${id}@example.invalid`],
    );
    await admin.query(
      'INSERT INTO merchant.account_roles (account_id,role_code) VALUES ($1,$2)',
      [id, role],
    );
    const session = await admin.query(
      `INSERT INTO merchant.sessions (account_id,expires_at) VALUES ($1,clock_timestamp() + interval '1 day') RETURNING id`,
      [id],
    );
    return `Bearer ${signAccessToken(id, session.rows[0].id)}`;
  }
  const operator = await actor('OPERATOR');
  const customer = await actor('CUSTOMER');
  app = await NestFactory.create(CatalogAdminModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1/admin/categories`;
  async function request(auth, path = '', method = 'GET', body, key) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        authorization: auth,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(key ? { 'idempotency-key': key } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  }
  assert.equal((await request(customer)).status, 403);
  const key = randomUUID();
  const created = await request(
    operator,
    '',
    'POST',
    { name: ' Synthetic ' },
    key,
  );
  assert.equal(created.status, 201);
  assert.equal(created.body.name, 'Synthetic');
  assert.equal(created.body.version, '1');
  const replay = await request(
    operator,
    '',
    'POST',
    { name: 'Synthetic' },
    key,
  );
  assert.equal(replay.status, 201);
  assert.deepEqual(replay.body, created.body);
  assert.equal(
    (await request(operator, '', 'POST', { name: 'Different' }, key)).body.code,
    'IDEMPOTENCY_CONFLICT',
  );
  assert.equal((await request(operator)).body.total, 1);
  const id = created.body.id;
  await admin.query(
    `INSERT INTO merchant.products (category_id,name,status) VALUES ($1,'Synthetic product','ACTIVE')`,
    [id],
  );
  const blockedKey = randomUUID();
  const activation = { status: 'INACTIVE', expectedVersion: '1' };
  assert.equal(
    (
      await request(
        operator,
        `/${id}/activation`,
        'PUT',
        activation,
        blockedKey,
      )
    ).body.code,
    'INVALID_TRANSITION',
  );
  await admin.query(
    `UPDATE merchant.products SET status='INACTIVE' WHERE category_id=$1`,
    [id],
  );
  assert.equal(
    (
      await request(
        operator,
        `/${id}/activation`,
        'PUT',
        activation,
        blockedKey,
      )
    ).body.code,
    'INVALID_TRANSITION',
  );
  const updated = await request(
    operator,
    `/${id}/activation`,
    'PUT',
    activation,
    randomUUID(),
  );
  assert.equal(updated.status, 200);
  assert.equal(updated.body.version, '2');
  assert.equal(
    (
      await request(
        operator,
        `/${id}/activation`,
        'PUT',
        activation,
        randomUUID(),
      )
    ).body.code,
    'CONFLICT',
  );
  const renamed = await request(
    operator,
    `/${id}`,
    'PATCH',
    { name: 'Danh mục đã đổi', expectedVersion: '2' },
    randomUUID(),
  );
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.name, 'Danh mục đã đổi');
  assert.equal(renamed.body.version, '3');
  const audit = await admin.query(
    `SELECT count(*) FILTER (WHERE outcome='SUCCEEDED')::int AS succeeded,
            count(*) FILTER (WHERE outcome='DENIED')::int AS denied
       FROM merchant.audit_events WHERE entity_id=$1`,
    [id],
  );
  const journal = await admin.query(
    `SELECT count(*)::int AS n FROM merchant.change_journal WHERE entity='category' AND entity_key=$1`,
    [id],
  );
  assert.equal(audit.rows[0].succeeded, 3);
  assert.equal(audit.rows[0].denied, 2);
  assert.equal(journal.rows[0].n, 3);
  const categoryWrites = async () =>
    (
      await admin.query(
        `SELECT (SELECT count(*)::int FROM merchant.categories) AS categories,
                (SELECT count(*)::int FROM merchant.audit_events) AS audits,
                (SELECT count(*)::int FROM merchant.change_journal) AS journal,
                (SELECT count(*)::int FROM merchant.operation_keys) AS operations`,
      )
    ).rows[0];
  const boundaryCategory = await request(
    operator,
    '',
    'POST',
    { name: '😀'.repeat(120) },
    randomUUID(),
  );
  assert.equal(boundaryCategory.status, 201);
  assert.equal(boundaryCategory.body.name, '😀'.repeat(120));
  async function rejectCategory(body) {
    const before = await categoryWrites();
    const rejected = await request(operator, '', 'POST', body, randomUUID());
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.code, 'INVALID_INPUT');
    assert.deepEqual(await categoryWrites(), before);
  }
  await rejectCategory({ name: '😀'.repeat(121) });
  await rejectCategory({ name: '  ' });
  await rejectCategory({ name: 120 });
  await rejectCategory({ name: 'Valid', extra: true });
  console.log(
    'M2 category authorization, replay, lifecycle and atomic journal passed',
  );
} finally {
  if (app) await app.close();
  if (admin) await admin.end();
  if (started) docker('rm', '-f', '-v', container);
}
