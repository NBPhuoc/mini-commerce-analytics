import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };

const requireApp = createRequire(
  new URL('../../../apps/merchant-api/package.json', import.meta.url),
);
const { NestFactory } = requireApp('@nestjs/core');
const { Module } = requireApp('@nestjs/common');
const pg = requireApp('pg');
const secret = () => randomBytes(24).toString('hex');
const suffix = randomBytes(8).toString('hex');
const names = {
  postgres: `mec-m1-identity-pg-${suffix}`,
  redis: `mec-m1-identity-redis-${suffix}`,
  mailpit: `mec-m1-identity-mailpit-${suffix}`,
};
const passwords = {
  admin: secret(),
  merchant_migrator: secret(),
  merchant_runtime: secret(),
  merchant_extractor: secret(),
  mock_migrator: secret(),
  mock_runtime: secret(),
};
const docker = (...args) => {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: passwords.admin },
  });
  assert.equal(result.status, 0, `docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
};
const run = (file, env) => {
  const result = spawnSync(process.execPath, [file], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.equal(result.status, 0, `${file} failed: ${result.stderr}`);
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let app;
let worker;
let resetSmtpServer;
let admin;
let apiOutput = '';
const originalStdoutWrite = process.stdout.write;
const originalStderrWrite = process.stderr.write;
let pgStarted = false;
let redisStarted = false;
let mailpitStarted = false;
function captureWrite(chunk, ...args) {
  apiOutput += chunk.toString();
  const callback = args.at(-1);
  if (typeof callback === 'function') queueMicrotask(callback);
  return true;
}
const restoreOutputCapture = () => {
  process.stdout.write = originalStdoutWrite;
  process.stderr.write = originalStderrWrite;
};
try {
  for (const [name, image, ports] of [
    [names.postgres, pins.images.postgres, ['5432']],
    [names.redis, pins.images.redis, ['6379']],
    [names.mailpit, pins.images.mailpit, ['1025', '8025']],
  ]) {
    const args = ['run', '-d', '--name', name];
    if (name === names.postgres)
      args.push(
        '-e',
        'POSTGRES_PASSWORD',
        '--tmpfs',
        '/var/lib/postgresql/data',
      );
    for (const port of ports) args.push('-p', `127.0.0.1::${port}`);
    docker(...args, `${image.repository}:${image.tag}@${image.digest}`);
    if (name === names.postgres) pgStarted = true;
    if (name === names.redis) redisStarted = true;
    if (name === names.mailpit) mailpitStarted = true;
  }
  const portOf = (name, port) =>
    docker('port', name, `${port}/tcp`).split(':').at(-1);
  const pgPort = portOf(names.postgres, 5432);
  const redisPort = portOf(names.redis, 6379);
  const smtpPort = portOf(names.mailpit, 1025);
  const mailpitPort = portOf(names.mailpit, 8025);
  const url = (role) =>
    `postgresql://${role}:${passwords[role]}@127.0.0.1:${pgPort}/postgres`;
  for (let attempt = 0; attempt < 60; attempt++) {
    admin = new pg.Client({
      connectionString: `postgresql://postgres:${passwords.admin}@127.0.0.1:${pgPort}/postgres`,
    });
    try {
      await admin.connect();
      break;
    } catch (error) {
      await admin.end().catch(() => {});
      admin = undefined;
      if (attempt === 59) throw error;
      await pause(500);
    }
  }
  const migrationEnv = {
    APP_ENV: 'test',
    BOOTSTRAP_ADMIN_DATABASE_URL: `postgresql://postgres:${passwords.admin}@127.0.0.1:${pgPort}/postgres`,
    MERCHANT_MIGRATOR_PASSWORD: passwords.merchant_migrator,
    MERCHANT_RUNTIME_PASSWORD: passwords.merchant_runtime,
    MERCHANT_EXTRACTOR_PASSWORD: passwords.merchant_extractor,
    MOCK_MIGRATOR_PASSWORD: passwords.mock_migrator,
    MOCK_RUNTIME_PASSWORD: passwords.mock_runtime,
    MERCHANT_MIGRATOR_DATABASE_URL: url('merchant_migrator'),
    MOCK_MIGRATOR_DATABASE_URL: url('mock_migrator'),
    MERCHANT_DATABASE_URL: url('merchant_runtime'),
  };
  run('infra/postgres/oltp/bootstrap.mjs', migrationEnv);
  run('scripts/migrate.mjs', migrationEnv);

  process.env.MERCHANT_DATABASE_URL = migrationEnv.MERCHANT_DATABASE_URL;
  process.env.REDIS_URL = `redis://127.0.0.1:${redisPort}/0`;
  process.env.APP_ENV = 'test';
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = smtpPort;
  process.env.MEC_RESET_DELIVERY_KEY = randomBytes(32).toString('hex');
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.JWT_ISSUER = 'm1-identity-test';
  process.env.JWT_AUDIENCE = 'm1-identity-test-browser';
  process.env.STOREFRONT_ORIGIN = 'http://localhost:3100';
  process.env.ADMIN_ORIGIN = 'http://localhost:3200';
  requireApp('reflect-metadata');
  const { IdentityModule } =
    await import('../../../apps/merchant-api/dist/modules/identity/identity.module.js');
  class IsolatedIdentityTestModule {}
  Module({ imports: [IdentityModule] })(IsolatedIdentityTestModule);
  process.stdout.write = captureWrite;
  process.stderr.write = captureWrite;
  app = await NestFactory.create(IsolatedIdentityTestModule, { logger: true });
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const apiListener = new URL(base).host;
  new (requireApp('@nestjs/common').Logger)('M1IdentityProbe').log(
    `M1 isolated identity listener ${base}`,
  );
  const request = async (path, { method = 'POST', body, headers = {} } = {}) =>
    fetch(`${base}/api/v1/auth/${path}`, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        origin: process.env.STOREFRONT_ORIGIN,
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const readCookies = (response) => response.headers.getSetCookie();
  const cookieValue = (cookies, name) =>
    cookies.find((cookie) => cookie.startsWith(`${name}=`)).split(';', 1)[0];
  const sessionCookies = (response, scope = 'shop') => {
    const cookies = readCookies(response);
    return {
      cookies,
      refresh: cookieValue(cookies, `mec_${scope}_refresh`),
      csrf: cookieValue(cookies, `mec_${scope}_csrf`),
    };
  };
  const credentials = {
    email: `  M1-${suffix}@Example.test `,
    password: `${randomBytes(16).toString('hex')} synthetic`,
    displayName: ' Synthetic Customer ',
  };

  const registered = await request('register', { body: credentials });
  assert.equal(registered.status, 201);
  const registerJson = await registered.json();
  assert.equal(
    registerJson.profile.email,
    credentials.email.trim().toLowerCase(),
  );
  assert.deepEqual(registerJson.profile.roles, ['Customer']);
  assert.ok(!JSON.stringify(registerJson).includes('refreshToken'));
  const registeredCookies = sessionCookies(registered);
  assert.match(registeredCookies.cookies[0], /HttpOnly/u);
  assert.match(registeredCookies.cookies[0], /Path=\/api\/v1\/auth\/refresh/u);
  assert.equal((await request('register', { body: credentials })).status, 409);
  const controlCredentials = {
    ...credentials,
    email: `control-${suffix}@example.test`,
  };
  const controlRegistration = await request('register', {
    body: controlCredentials,
  });
  assert.equal(controlRegistration.status, 201);
  const controlJson = await controlRegistration.json();
  const controlCookies = sessionCookies(controlRegistration);
  const controlRefresh = await request('refresh', {
    headers: {
      cookie: `${controlCookies.refresh}; ${controlCookies.csrf}`,
      'x-csrf-token': controlCookies.csrf.split('=')[1],
    },
  });
  assert.equal(controlRefresh.status, 200, 'a valid registration can refresh');
  const controlRefreshedCookies = sessionCookies(controlRefresh);
  assert.equal(
    (
      await request('logout', {
        headers: {
          authorization: `Bearer ${controlJson.accessToken}`,
          cookie: controlRefreshedCookies.csrf,
          'x-csrf-token': controlRefreshedCookies.csrf.split('=')[1],
        },
      })
    ).status,
    204,
    'a valid registration session can authorize',
  );
  const registeredRefreshDigest = createHash('sha256')
    .update(registeredCookies.refresh.split('=')[1])
    .digest('hex');
  const expiredSession = await admin.query(
    `UPDATE merchant.sessions SET created_at = statement_timestamp() - interval '8 days',
       expires_at = statement_timestamp() - interval '1 day'
     WHERE id = (SELECT session_id FROM merchant.refresh_tokens WHERE digest = $1)
       AND account_id = $2 AND revoked_at IS NULL RETURNING id`,
    [registeredRefreshDigest, registerJson.profile.id],
  );
  assert.equal(expiredSession.rowCount, 1);
  assert.equal(
    (
      await request('logout', {
        headers: {
          authorization: `Bearer ${registerJson.accessToken}`,
          cookie: registeredCookies.csrf,
          'x-csrf-token': registeredCookies.csrf.split('=')[1],
        },
      })
    ).status,
    401,
    'an unexpired access token cannot authorize an expired session',
  );
  assert.equal(
    (
      await request('refresh', {
        headers: {
          cookie: `${registeredCookies.refresh}; ${registeredCookies.csrf}`,
          'x-csrf-token': registeredCookies.csrf.split('=')[1],
        },
      })
    ).status,
    401,
    'an expired session cannot refresh',
  );
  await admin.query(
    `UPDATE merchant.sessions SET created_at = statement_timestamp(),
       expires_at = statement_timestamp() + interval '7 days' WHERE id = $1`,
    [expiredSession.rows[0].id],
  );
  assert.equal(
    (
      await request('refresh', {
        headers: {
          cookie: `${registeredCookies.refresh}; ${registeredCookies.csrf}`,
          'x-csrf-token': registeredCookies.csrf.split('=')[1],
        },
      })
    ).status,
    200,
    'the same refresh credential works after restoring the session expiry',
  );
  assert.equal(
    (
      await request('login', {
        body: { email: credentials.email, password: 'wrong synthetic phrase' },
      })
    ).status,
    401,
  );

  const login = await request('login', {
    body: { email: credentials.email, password: credentials.password },
  });
  assert.equal(login.status, 200);
  const loginJson = await login.json();
  const loginCookies = sessionCookies(login);
  assert.equal(loginJson.profile.id, registerJson.profile.id);
  assert.match(loginCookies.refresh, /^mec_shop_refresh=/u);
  assert.match(loginCookies.csrf, /^mec_shop_csrf=/u);
  assert.ok(
    loginCookies.cookies.some(
      (cookie) =>
        cookie.startsWith('mec_shop_csrf=') && !cookie.includes('HttpOnly'),
    ),
  );

  const refreshHeader = {
    cookie: `${loginCookies.refresh}; ${loginCookies.csrf}`,
    'x-csrf-token': loginCookies.csrf.split('=')[1],
  };
  const rotations = await Promise.all([
    request('refresh', { headers: refreshHeader }),
    request('refresh', { headers: refreshHeader }),
  ]);
  assert.deepEqual(
    rotations.map((response) => response.status).sort(),
    [200, 401],
  );
  const refreshed = rotations.find((response) => response.status === 200);
  assert.ok(refreshed);
  const rotatedCookies = sessionCookies(refreshed);
  assert.notEqual(rotatedCookies.refresh, loginCookies.refresh);
  const revokedRotation = await request('refresh', {
    headers: {
      cookie: `${rotatedCookies.refresh}; ${rotatedCookies.csrf}`,
      'x-csrf-token': rotatedCookies.csrf.split('=')[1],
    },
  });
  assert.equal(revokedRotation.status, 401);

  const logoutLogin = await request('login', {
    body: { email: credentials.email, password: credentials.password },
    headers: { origin: process.env.ADMIN_ORIGIN },
  });
  assert.equal(logoutLogin.status, 200);
  const logoutJson = await logoutLogin.json();
  const logoutCookies = sessionCookies(logoutLogin, 'admin');
  assert.match(logoutCookies.refresh, /^mec_admin_refresh=/u);
  assert.match(logoutCookies.csrf, /^mec_admin_csrf=/u);
  const logout = await request('logout', {
    headers: {
      origin: process.env.ADMIN_ORIGIN,
      authorization: `Bearer ${logoutJson.accessToken}`,
      cookie: `${logoutCookies.csrf}; ${logoutCookies.refresh}`,
      'x-csrf-token': logoutCookies.csrf.split('=')[1],
    },
  });
  assert.equal(logout.status, 204);
  assert.ok(readCookies(logout).every((cookie) => /Max-Age=0/u.test(cookie)));
  const deniedAfterLogout = await request('logout', {
    headers: {
      origin: process.env.ADMIN_ORIGIN,
      authorization: `Bearer ${logoutJson.accessToken}`,
      cookie: logoutCookies.csrf,
      'x-csrf-token': logoutCookies.csrf.split('=')[1],
    },
  });
  assert.equal(deniedAfterLogout.status, 401);

  const unknownDeliveryCount = await admin.query(
    'SELECT count(*)::int AS count FROM merchant.reset_deliveries WHERE account_id = $1',
    [registerJson.profile.id],
  );
  const unknownReset = await request('password-reset/request', {
    body: { email: `unknown-${suffix}@example.test` },
  });
  assert.equal(unknownReset.status, 202);
  assert.equal(
    (
      await admin.query(
        'SELECT count(*)::int AS count FROM merchant.reset_deliveries WHERE account_id = $1',
        [registerJson.profile.id],
      )
    ).rows[0].count,
    unknownDeliveryCount.rows[0].count,
    'unknown email creates no reset delivery',
  );
  const knownReset = await request('password-reset/request', {
    body: { email: credentials.email },
  });
  assert.equal(knownReset.status, 202);
  const unknownResetBody = await unknownReset.json();
  const knownResetBody = await knownReset.json();
  assert.deepEqual(unknownResetBody, knownResetBody);
  const pendingDelivery = await admin.query(
    `SELECT id, status, attempt_count, ciphertext IS NOT NULL AS protected
     FROM merchant.reset_deliveries WHERE account_id = $1`,
    [registerJson.profile.id],
  );
  assert.equal(pendingDelivery.rows.length, 1);
  assert.deepEqual(pendingDelivery.rows[0], {
    id: pendingDelivery.rows[0].id,
    status: 'PENDING',
    attempt_count: 0,
    protected: true,
  });
  const { JobsService } =
    await import('../../../apps/merchant-worker/dist/jobs.service.js');
  const resetDeliveryKey = process.env.MEC_RESET_DELIVERY_KEY;
  assert.match(resetDeliveryKey ?? '', /^[0-9a-f]{64}$/u);
  const previousPollingMs = process.env.MERCHANT_JOB_POLL_MS;
  process.env.MERCHANT_JOB_POLL_MS = '250';
  process.env.MEC_RESET_DELIVERY_KEY = randomBytes(32).toString('hex');
  try {
    worker = new JobsService();
    worker.onModuleInit();
    let preservedEnvelope;
    for (let attempt = 0; attempt < 40; attempt++) {
      preservedEnvelope = await admin.query(
        `SELECT status, attempt_count, ciphertext IS NOT NULL AS protected
         FROM merchant.reset_deliveries WHERE id = $1`,
        [pendingDelivery.rows[0].id],
      );
      if (preservedEnvelope.rows[0]?.status === 'FAILED') break;
      await pause(250);
    }
    assert.deepEqual(
      preservedEnvelope.rows[0],
      {
        status: 'FAILED',
        attempt_count: 0,
        protected: true,
      },
      'wrong key preserves the envelope for a later retry',
    );
  } finally {
    try {
      if (worker) await worker.onApplicationShutdown();
    } finally {
      worker = undefined;
      process.env.MEC_RESET_DELIVERY_KEY = resetDeliveryKey;
    }
  }
  await admin.query(
    `UPDATE merchant.reset_deliveries
     SET available_at = statement_timestamp() WHERE id = $1`,
    [pendingDelivery.rows[0].id],
  );
  worker = new JobsService();
  worker.onModuleInit();
  let messageList;
  for (let attempt = 0; attempt < 80; attempt++) {
    const response = await fetch(
      `http://127.0.0.1:${mailpitPort}/api/v1/messages`,
    );
    if (response.ok) {
      messageList = await response.json();
      if (messageList.messages?.length) break;
    }
    await pause(250);
  }
  assert.ok(messageList?.messages?.length, 'Mailpit received reset email');
  const message = await (
    await fetch(
      `http://127.0.0.1:${mailpitPort}/api/v1/message/${messageList.messages[0].ID}`,
    )
  ).json();
  assert.ok(
    message.Text && !message.HTML,
    'reset email contains plain text only',
  );
  const resetUrl = message.Text.match(/https?:\/\/\S+/u)?.[0];
  assert.ok(resetUrl, 'reset link exists only in Mailpit message');
  const resetLink = new URL(resetUrl);
  assert.equal(resetLink.searchParams.has('reset'), false);
  const resetToken = new URLSearchParams(resetLink.hash.slice(1)).get('reset');
  assert.ok(resetToken);
  assert.equal(messageList.messages.length, 1, 'one reset email delivered');
  const sentDelivery = await admin.query(
    `SELECT id, status, attempt_count, ciphertext IS NULL AS secret_removed
     FROM merchant.reset_deliveries WHERE account_id = $1`,
    [registerJson.profile.id],
  );
  assert.deepEqual(sentDelivery.rows[0], {
    id: pendingDelivery.rows[0].id,
    status: 'SENT',
    attempt_count: 1,
    secret_removed: true,
  });
  const sentAttempt = await admin.query(
    `SELECT status FROM merchant.reset_delivery_attempts
     WHERE delivery_id = $1 ORDER BY attempt_number`,
    [pendingDelivery.rows[0].id],
  );
  assert.deepEqual(sentAttempt.rows, [{ status: 'SENT' }]);
  const resetDigest = createHash('sha256').update(resetToken).digest('hex');
  const leakedResetMaterial = await admin.query(
    `SELECT
       (SELECT count(*)::int FROM merchant.business_events
        WHERE payload::text LIKE '%' || $1 || '%' OR payload::text LIKE '%' || $2 || '%') AS event_leaks,
       (SELECT count(*)::int FROM merchant.audit_events
        WHERE coalesce(before_state, '') LIKE '%' || $1 || '%'
           OR coalesce(after_state, '') LIKE '%' || $1 || '%'
           OR coalesce(reason, '') LIKE '%' || $1 || '%'
           OR coalesce(before_state, '') LIKE '%' || $2 || '%'
           OR coalesce(after_state, '') LIKE '%' || $2 || '%'
           OR coalesce(reason, '') LIKE '%' || $2 || '%') AS audit_leaks`,
    [resetToken, resetDigest],
  );
  assert.deepEqual(leakedResetMaterial.rows[0], {
    event_leaks: 0,
    audit_leaks: 0,
  });
  await worker.onApplicationShutdown();
  worker = undefined;
  const knownAmbiguous = await request('password-reset/request', {
    body: { email: credentials.email },
  });
  assert.equal(knownAmbiguous.status, 202);
  assert.deepEqual(await knownAmbiguous.json(), unknownResetBody);
  const ambiguousDelivery = await admin.query(
    `SELECT id FROM merchant.reset_deliveries
     WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [registerJson.profile.id],
  );
  const acceptedMessages = [];
  resetSmtpServer = createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write('220 reset test server\r\n');
    let buffer = '';
    let data = false;
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (data) {
        const terminator = buffer.indexOf('\r\n.\r\n');
        if (terminator >= 0) acceptedMessages.push(buffer.slice(0, terminator));
        return;
      }
      let end = buffer.indexOf('\r\n');
      while (end >= 0) {
        const command = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (/^EHLO /u.test(command)) socket.write('250 reset-test\r\n');
        else if (/^(MAIL FROM:|RCPT TO:)/u.test(command))
          socket.write('250 OK\r\n');
        else if (command === 'DATA') {
          data = true;
          socket.write('354 send data\r\n');
          return;
        } else {
          socket.destroy();
          return;
        }
        end = buffer.indexOf('\r\n');
      }
    });
  });
  await new Promise((resolve, reject) => {
    resetSmtpServer.once('error', reject);
    resetSmtpServer.listen(0, '127.0.0.1', resolve);
  });
  process.env.SMTP_PORT = String(resetSmtpServer.address().port);
  process.env.MERCHANT_JOB_POLL_MS = '1000';
  const { JobsService: ResetWorker } =
    await import('../../../apps/merchant-worker/dist/jobs.service.js');
  worker = new ResetWorker();
  worker.onModuleInit();
  let ambiguousStatus;
  for (let attempt = 0; attempt < 80; attempt++) {
    ambiguousStatus = await admin.query(
      `SELECT status, attempt_count FROM merchant.reset_deliveries WHERE id = $1`,
      [ambiguousDelivery.rows[0].id],
    );
    if (ambiguousStatus.rows[0]?.status === 'UNKNOWN') break;
    await pause(250);
  }
  assert.deepEqual(ambiguousStatus.rows[0], {
    status: 'UNKNOWN',
    attempt_count: 1,
  });
  assert.equal(acceptedMessages.length, 1);
  const ambiguousMessageId = /^Message-ID: <([^>]+)>$/mu.exec(
    acceptedMessages[0],
  )?.[1];
  assert.equal(ambiguousMessageId, `${ambiguousDelivery.rows[0].id}@mec.local`);
  await pause(1250);
  const noAmbiguousRetry = await admin.query(
    `SELECT d.status, d.attempt_count, count(a.id)::int AS attempts
     FROM merchant.reset_deliveries d
     JOIN merchant.reset_delivery_attempts a ON a.delivery_id = d.id
     WHERE d.id = $1 GROUP BY d.status, d.attempt_count`,
    [ambiguousDelivery.rows[0].id],
  );
  assert.deepEqual(noAmbiguousRetry.rows[0], {
    status: 'UNKNOWN',
    attempt_count: 1,
    attempts: 1,
  });
  assert.equal(
    acceptedMessages.length,
    1,
    'UNKNOWN is not automatically resent',
  );
  await worker.onApplicationShutdown();
  worker = undefined;
  await new Promise((resolve) => resetSmtpServer.close(resolve));
  resetSmtpServer = undefined;
  if (previousPollingMs === undefined) delete process.env.MERCHANT_JOB_POLL_MS;
  else process.env.MERCHANT_JOB_POLL_MS = previousPollingMs;
  process.env.SMTP_PORT = smtpPort;
  const resetPassword = `${randomBytes(16).toString('hex')} replacement`;
  const replayPassword = `${randomBytes(16).toString('hex')} replay`;
  const resetBeforeExpiry = await admin.query(
    `UPDATE merchant.reset_tokens SET created_at = statement_timestamp() - interval '31 minutes',
       expires_at = statement_timestamp() - interval '1 minute'
     WHERE digest = $1 AND account_id = $2 AND consumed_at IS NULL RETURNING digest`,
    [resetDigest, registerJson.profile.id],
  );
  assert.equal(resetBeforeExpiry.rowCount, 1);
  const beforeRejectedReset = await admin.query(
    'SELECT password_hash, authz_version FROM merchant.accounts WHERE id = $1',
    [registerJson.profile.id],
  );
  assert.equal(
    (
      await request('password-reset/confirm', {
        body: { token: resetToken, newPassword: resetPassword },
      })
    ).status,
    409,
    'an expired reset token cannot change the password',
  );
  const afterRejectedReset = await admin.query(
    `SELECT a.password_hash, a.authz_version, r.consumed_at, s.revoked_at
     FROM merchant.accounts a JOIN merchant.reset_tokens r ON r.account_id = a.id
     JOIN merchant.sessions s ON s.account_id = a.id
     WHERE a.id = $1 AND r.digest = $2 AND s.id = $3`,
    [registerJson.profile.id, resetDigest, expiredSession.rows[0].id],
  );
  assert.deepEqual(afterRejectedReset.rows[0], {
    ...beforeRejectedReset.rows[0],
    consumed_at: null,
    revoked_at: null,
  });
  await admin.query(
    `UPDATE merchant.reset_tokens SET created_at = statement_timestamp(),
       expires_at = statement_timestamp() + interval '30 minutes' WHERE digest = $1`,
    [resetDigest],
  );
  const confirm = await request('password-reset/confirm', {
    body: { token: resetToken, newPassword: resetPassword },
  });
  assert.equal(confirm.status, 204);
  assert.equal(
    (
      await request('password-reset/confirm', {
        body: { token: resetToken, newPassword: replayPassword },
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await request('logout', {
        headers: { authorization: `Bearer ${logoutJson.accessToken}` },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await request('logout', {
        headers: {
          authorization: `Bearer ${registerJson.accessToken}`,
          cookie: registeredCookies.csrf,
          'x-csrf-token': registeredCookies.csrf.split('=')[1],
        },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await request('login', {
        body: { email: credentials.email, password: credentials.password },
      })
    ).status,
    401,
  );
  const afterReset = await request('login', {
    body: { email: credentials.email, password: resetPassword },
  });
  assert.equal(afterReset.status, 200);
  const rateLimited = await request('login', {
    body: { email: credentials.email, password: resetPassword },
  });
  assert.equal(rateLimited.status, 429);
  assert.ok(Number(rateLimited.headers.get('retry-after')) > 0);
  const privateValues = [
    credentials.email.trim().toLowerCase(),
    credentials.password,
    controlCredentials.email,
    `unknown-${suffix}@example.test`,
    resetPassword,
    replayPassword,
    resetToken,
    resetDigest,
    process.env.MEC_RESET_DELIVERY_KEY,
    resetUrl,
    passwords.admin,
    passwords.merchant_migrator,
    passwords.merchant_runtime,
    passwords.merchant_extractor,
    passwords.mock_migrator,
    passwords.mock_runtime,
    process.env.JWT_SECRET,
    ...registeredCookies.cookies,
    ...controlCookies.cookies,
    ...controlRefreshedCookies.cookies,
    controlJson.accessToken,
    ...logoutCookies.cookies,
    registerJson.accessToken,
    logoutJson.accessToken,
  ];
  assert.ok(
    apiOutput.includes(`M1 isolated identity listener ${base}`) &&
      apiOutput.includes(apiListener),
    'captured API output identifies the actual isolated listener',
  );
  assert.ok(
    privateValues.every(
      (value) => typeof value !== 'string' || !apiOutput.includes(value),
    ),
    'API output excludes reset secrets, credentials, tokens, cookies, and PII',
  );

  const badOrigin = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://untrusted.invalid',
    },
    body: JSON.stringify({
      email: credentials.email,
      password: 'new synthetic phrase 4321',
    }),
  });
  assert.equal(badOrigin.status, 403);
  const audit = await admin.query(
    `SELECT action FROM merchant.audit_events WHERE entity_id = $1 ORDER BY occurred_at`,
    [registerJson.profile.id],
  );
  assert.deepEqual(
    audit.rows.map((row) => row.action),
    [
      'AccountRegistered',
      'PasswordResetRequested',
      'PasswordResetRequested',
      'PasswordResetCompleted',
    ],
  );
  const journal = await admin.query(
    `SELECT entity, entity_key, op FROM merchant.change_journal WHERE entity_key = $1`,
    [registerJson.profile.id],
  );
  assert.equal(journal.rows.length, 2);
  assert.ok(
    journal.rows.every(
      (row) => row.entity === 'customer' && row.op === 'upsert',
    ),
  );
  const sensitive = await admin.query(
    `SELECT password_hash FROM merchant.accounts WHERE id = $1`,
    [registerJson.profile.id],
  );
  assert.ok(sensitive.rows[0].password_hash.startsWith('$argon2id$'));
  restoreOutputCapture();
  console.log(
    'M1 identity integration passed: register/login, expired session and reset rejection, fixed-window Redis limits, scoped cookies/CSRF, rotation/reuse revocation, logout, generic reset, Mailpit delivery, stable Message-ID, ambiguous SMTP UNKNOWN without resend, single use, whole-account revoke, audit and journal.',
  );
} finally {
  if (resetSmtpServer)
    await new Promise((resolve) => resetSmtpServer.close(resolve));
  restoreOutputCapture();
  if (worker) await worker.onApplicationShutdown();
  if (app) await app.close();
  if (admin) await admin.end().catch(() => {});
  if (mailpitStarted) docker('rm', '-f', '-v', names.mailpit);
  if (redisStarted) docker('rm', '-f', '-v', names.redis);
  if (pgStarted) docker('rm', '-f', '-v', names.postgres);
}
