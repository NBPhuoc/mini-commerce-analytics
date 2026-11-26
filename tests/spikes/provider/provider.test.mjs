// Isolated feasibility fixture; not a payment implementation or production API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  randomUUID,
  randomBytes,
  createHmac,
  timingSafeEqual,
} from 'node:crypto';
import { createServer } from 'node:http';
import { createConnection, createServer as createTcpServer } from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const requireApi = createRequire(
  new URL('../../../apps/merchant-api/package.json', import.meta.url),
);
const { Pool } = requireApi('pg');
const { Queue } = createRequire(
  new URL('../../../apps/merchant-worker/package.json', import.meta.url),
)('bullmq');

import pins from '../../../infra/versions.lock.json' with { type: 'json' };
const { images } = pins;
const image = ({ repository, digest }) => `${repository}@${digest}`;
const pgImage = image(images.postgres),
  redisImage = image(images.redis);
const randomSecret = () => randomBytes(32).toString('hex');
const password = randomSecret(),
  merchantPassword = randomSecret(),
  providerPassword = randomSecret(),
  restorePassword = randomSecret();
const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
    env: {
      ...process.env,
      POSTGRES_PASSWORD: password,
      PGPASSWORD: restorePassword,
    },
  }).trim();
const secret = randomBytes(32);
const token = randomSecret();
const sign = (ts, body) =>
  createHmac('sha256', secret)
    .update(ts + '.')
    .update(body)
    .digest('hex');
const port = (name, containerPort) =>
  Number(docker('port', name, `${containerPort}/tcp`).split(':').pop());
const fetchFixture = (url, init) =>
  fetch(url, { ...init, signal: AbortSignal.timeout(7000) });

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const redisPing = (port) =>
  new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const timeout = setTimeout(() => finish(false), 500);
    let response = '';

    function finish(ready) {
      clearTimeout(timeout);
      socket.destroy();
      resolve(ready);
    }

    socket.once('connect', () => socket.write('*1\r\n$4\r\nPING\r\n'));
    socket.on('data', (chunk) => {
      response += chunk.toString();
      if (response.includes('\r\n')) finish(response === '+PONG\r\n');
    });
    socket.once('error', () => finish(false));
    socket.once('end', () => finish(false));
    socket.once('close', () => finish(false));
  });
async function waitFor(label, check) {
  const deadline = Date.now() + 30_000;
  let lastFailure;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      lastFailure = error.code ?? error.name;
    }
    await delay(250);
  }
  throw new Error(
    `${label} did not become ready (${lastFailure ?? 'no response'})`,
  );
}

test(
  'Redis probe handles a peer closing before PONG',
  { timeout: 5000 },
  async () => {
    let connection;
    const peer = createTcpServer((socket) => {
      connection = socket;
      socket.end();
    });
    await new Promise((resolve) => peer.listen(0, '127.0.0.1', resolve));
    try {
      assert.equal(await redisPing(peer.address().port), false);
    } finally {
      connection?.destroy();
      await new Promise((resolve) => peer.close(resolve));
    }
  },
);

test(
  'embedded provider boundaries, recovery and signed callbacks',
  { timeout: 180000 },
  async () => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const pgName = `sp-provider-pg-${suffix}`,
      redisName = `sp-provider-redis-${suffix}`;
    const resources = [];
    let admin, merchant, provider, server, child, childExit, queue;
    const pools = [];
    let providerDown = false,
      loseResponse = false;
    try {
      resources.push(pgName);
      docker(
        'run',
        '-d',
        '--name',
        pgName,
        '--platform',
        images.postgres.platform,
        '--tmpfs',
        '/var/lib/postgresql/data',
        '-e',
        'POSTGRES_PASSWORD',
        '-e',
        'POSTGRES_DB=fixture',
        '-p',
        '127.0.0.1::5432',
        pgImage,
      );
      resources.push(redisName);
      docker(
        'run',
        '-d',
        '--name',
        redisName,
        '--platform',
        images.redis.platform,
        '--tmpfs',
        '/data',
        '-p',
        '127.0.0.1::6379',
        redisImage,
      );
      const pgPort = port(pgName, 5432);
      let redisPort = port(redisName, 6379);
      const config = {
        host: '127.0.0.1',
        port: pgPort,
        database: 'fixture',
        connectionTimeoutMillis: 2000,
        statement_timeout: 10000,
      };
      admin = new Pool({ ...config, user: 'postgres', password });
      pools.push(admin);
      await waitFor(
        'PostgreSQL',
        async () => (await admin.query('SELECT 1')).rowCount === 1,
      );
      await waitFor('Redis', () => redisPing(redisPort));
      await admin.query(`CREATE ROLE merchant_role LOGIN PASSWORD '${merchantPassword}'; CREATE ROLE provider_role LOGIN PASSWORD '${providerPassword}';
      CREATE SCHEMA merchant AUTHORIZATION merchant_role; CREATE SCHEMA mock_payment AUTHORIZATION provider_role;
      CREATE TABLE merchant.attempts (ref text PRIMARY KEY, state text NOT NULL);
      CREATE TABLE merchant.inbox (event_id text PRIMARY KEY, version integer NOT NULL);
      CREATE TABLE mock_payment.sessions (attempt_ref text PRIMARY KEY, transaction_id text UNIQUE NOT NULL, merchant_id text NOT NULL DEFAULT 'merchant-a');
      CREATE TABLE mock_payment.outbox (event_id text PRIMARY KEY, attempt_ref text NOT NULL, delivered boolean NOT NULL DEFAULT false);
      ALTER TABLE merchant.attempts OWNER TO merchant_role; ALTER TABLE merchant.inbox OWNER TO merchant_role;
      ALTER TABLE mock_payment.sessions OWNER TO provider_role; ALTER TABLE mock_payment.outbox OWNER TO provider_role`);
      const merchantConfig = {
        ...config,
        user: 'merchant_role',
        password: merchantPassword,
      };
      const providerConfig = {
        ...config,
        user: 'provider_role',
        password: providerPassword,
      };
      merchant = new Pool(merchantConfig);
      provider = new Pool(providerConfig);
      pools.push(merchant, provider);
      await assert.rejects(
        merchant.query('SELECT * FROM mock_payment.sessions'),
        { code: '42501' },
      );
      await assert.rejects(
        provider.query(
          "INSERT INTO merchant.attempts VALUES ('forbidden','x')",
        ),
        { code: '42501' },
      );

      async function adapter(ref) {
        assert.equal(
          (
            await admin.query(
              'SELECT state FROM merchant.attempts WHERE ref=$1',
              [ref],
            )
          ).rows[0].state,
          'UNKNOWN',
        );
        if (providerDown) throw new Error('provider unavailable');
        const result = await provider.query(
          'INSERT INTO mock_payment.sessions VALUES ($1,$2) ON CONFLICT (attempt_ref) DO UPDATE SET attempt_ref=EXCLUDED.attempt_ref RETURNING transaction_id',
          [ref, randomUUID()],
        );
        if (loseResponse) {
          loseResponse = false;
          throw new Error('response lost after commit');
        }
        return result.rows[0].transaction_id;
      }
      async function listen() {
        server = createServer(async (req, res) => {
          try {
            if (req.url === '/health') return json(res, 200, { ok: true });
            if (req.url.startsWith('/internal/')) {
              if (req.headers.authorization !== `Bearer ${token}`)
                return json(res, 403, {});
              const ref = decodeURIComponent(
                req.url.slice('/internal/'.length),
              );
              const result = await provider.query(
                'SELECT transaction_id FROM mock_payment.sessions WHERE attempt_ref=$1',
                [ref],
              );
              return json(
                res,
                result.rowCount ? 200 : 404,
                result.rows[0] || {},
              );
            }
            if (req.url === '/start' && req.method === 'POST') {
              const ref = 'synthetic-attempt';
              const c = await merchant.connect();
              try {
                await c.query('BEGIN');
                await c.query(
                  "INSERT INTO merchant.attempts VALUES ($1,'UNKNOWN') ON CONFLICT DO NOTHING",
                  [ref],
                );
                await c.query('COMMIT');
              } catch (error) {
                await c.query('ROLLBACK').catch(() => {});
                throw error;
              } finally {
                c.release();
              }
              try {
                return json(res, 200, { transaction: await adapter(ref) });
              } catch {
                return json(res, 503, { state: 'UNKNOWN' });
              }
            }
            if (req.url === '/webhook' && req.method === 'POST') {
              const chunks = [];
              for await (const chunk of req) chunks.push(chunk);
              const raw = Buffer.concat(chunks),
                ts = req.headers['x-mock-timestamp'],
                sig = req.headers['x-mock-signature'];
              if (
                raw.length > 65536 ||
                !ts ||
                !/^\d+$/.test(ts) ||
                Math.abs(Date.now() / 1000 - Number(ts)) > 300 ||
                typeof sig !== 'string' ||
                !/^[a-f0-9]{64}$/.test(sig) ||
                !timingSafeEqual(
                  Buffer.from(sig, 'hex'),
                  Buffer.from(sign(ts, raw), 'hex'),
                )
              )
                return json(res, 403, {});
              const event = JSON.parse(raw);
              const c = await merchant.connect();
              try {
                await c.query('BEGIN');
                const inserted = await c.query(
                  'INSERT INTO merchant.inbox VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING event_id',
                  [event.id, event.version],
                );
                if (inserted.rowCount && event.state === 'SUCCEEDED')
                  await c.query(
                    "UPDATE merchant.attempts SET state='EVIDENCE_RECEIVED' WHERE ref=$1",
                    [event.ref],
                  );
                await c.query('COMMIT');
                return json(res, 200, { duplicate: !inserted.rowCount });
              } catch (err) {
                await c.query('ROLLBACK');
                throw err;
              } finally {
                c.release();
              }
            }
            json(res, 404, {});
          } catch {
            json(res, 500, {});
          }
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        return `http://127.0.0.1:${server.address().port}`;
      }
      let base = await listen();
      const start = () => fetchFixture(`${base}/start`, { method: 'POST' });
      providerDown = true;
      assert.equal((await start()).status, 503);
      assert.equal((await fetchFixture(`${base}/health`)).status, 200);
      assert.equal(
        (await merchant.query('SELECT state FROM merchant.attempts')).rows[0]
          .state,
        'UNKNOWN',
      );
      providerDown = false;
      loseResponse = true;
      assert.equal((await start()).status, 503);
      assert.equal(
        (
          await provider.query(
            'SELECT count(*)::int AS n FROM mock_payment.sessions',
          )
        ).rows[0].n,
        1,
      );
      assert.equal(
        (await fetchFixture(`${base}/internal/synthetic-attempt`)).status,
        403,
      );
      let lookup = await fetchFixture(`${base}/internal/synthetic-attempt`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(lookup.status, 200);
      const first = (await lookup.json()).transaction_id;
      assert.equal((await (await start()).json()).transaction, first);
      assert.equal(
        (
          await provider.query(
            'SELECT count(*)::int AS n FROM mock_payment.sessions',
          )
        ).rows[0].n,
        1,
      );

      const event = {
        id: 'event-1',
        ref: 'synthetic-attempt',
        version: 2,
        state: 'SUCCEEDED',
      };
      await provider.query(
        'INSERT INTO mock_payment.outbox (event_id,attempt_ref) VALUES ($1,$2)',
        [event.id, event.ref],
      );
      assert.equal(
        (await merchant.query('SELECT state FROM merchant.attempts')).rows[0]
          .state,
        'UNKNOWN',
      );
      async function callback(
        payload,
        timestamp = Math.floor(Date.now() / 1000).toString(),
        signature,
      ) {
        const raw = JSON.stringify(payload);
        return fetchFixture(`${base}/webhook`, {
          method: 'POST',
          headers: {
            'x-mock-timestamp': timestamp,
            'x-mock-signature': signature || sign(timestamp, raw),
          },
          body: raw,
        });
      }
      assert.equal(
        (await callback(event, undefined, '0'.repeat(64))).status,
        403,
      );
      const signedRaw = JSON.stringify(event);
      const currentTime = Math.floor(Date.now() / 1000).toString();
      assert.equal(
        (
          await callback(
            { ...event, state: 'FAILED' },
            currentTime,
            sign(currentTime, signedRaw),
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await callback(
            event,
            (Math.floor(Date.now() / 1000) - 301).toString(),
          )
        ).status,
        403,
      );
      assert.equal(
        (await merchant.query('SELECT count(*)::int AS n FROM merchant.inbox'))
          .rows[0].n,
        0,
      );
      // Restart the HTTP fixture, preserving only database state; this is not a process restart.
      await closeServer(server);
      server = undefined;
      base = await listen();
      docker('stop', redisName);
      assert.equal(await redisPing(redisPort), false);
      assert.equal(
        (
          await provider.query(
            'SELECT count(*)::int AS n FROM mock_payment.outbox WHERE NOT delivered',
          )
        ).rows[0].n,
        1,
      );
      docker('start', redisName);
      redisPort = port(redisName, 6379);
      await waitFor('Redis', () => redisPing(redisPort));
      // DB sweep retries the same event ID after Redis is available.
      const due = await provider.query(
        'SELECT event_id FROM mock_payment.outbox WHERE NOT delivered',
      );
      assert.equal(due.rows[0].event_id, event.id);
      assert.equal((await callback(event)).status, 200);
      assert.deepEqual(await (await callback(event)).json(), {
        duplicate: true,
      });
      assert.equal(
        (
          await callback({
            ...event,
            id: 'event-old',
            version: 1,
            state: 'FAILED',
          })
        ).status,
        200,
      );
      await provider.query(
        'UPDATE mock_payment.outbox SET delivered=true WHERE event_id=$1',
        [event.id],
      );
      assert.equal(
        (await merchant.query('SELECT state FROM merchant.attempts')).rows[0]
          .state,
        'EVIDENCE_RECEIVED',
      );
      assert.equal(
        (await merchant.query('SELECT count(*)::int AS n FROM merchant.inbox'))
          .rows[0].n,
        2,
      );

      // Abruptly terminate the same HTTP fixture after provider commit, before dispatch.
      const ref = 'restart-attempt',
        eventId = 'restart-event',
        transaction = 'restart-transaction';
      await merchant.query(
        "INSERT INTO merchant.attempts VALUES ($1,'UNKNOWN')",
        [ref],
      );
      const childConfig = {
        merchant: merchantConfig,
        provider: providerConfig,
        secret: randomSecret(),
        control: randomSecret(),
        workers: [
          { token: randomSecret(), merchant: 'merchant-a' },
          { token: randomSecret(), merchant: 'merchant-b' },
        ],
        redisPort,
        queueName: `sp-provider-${suffix}`,
        runWorker: false,
        ref,
        event: eventId,
        transaction,
      };
      const startChild = async () => {
        child = spawn(
          process.execPath,
          [path.join(import.meta.dirname, 'restart-child.mjs')],
          {
            env: {
              ...process.env,
              SPIKE_CHILD_CONFIG: JSON.stringify(childConfig),
            },
            stdio: ['ignore', 'pipe', 'ignore'],
          },
        );
        childExit = once(child, 'exit');
        const [output] = await once(child.stdout, 'data', {
          signal: AbortSignal.timeout(10000),
        });
        const ready = JSON.parse(output.toString());
        return { ...ready, base: `http://127.0.0.1:${ready.port}` };
      };
      const stopChild = async () => {
        child.kill('SIGKILL');
        await Promise.race([
          childExit,
          delay(5000, null, { ref: false }).then(() => {
            throw new Error('fixture API did not exit');
          }),
        ]);
        child = undefined;
      };
      const control = (base, operation) =>
        fetchFixture(`${base}/fixture/${operation}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${childConfig.control}` },
        });
      const producer = await startChild();
      queue = new Queue(childConfig.queueName, {
        connection: {
          host: '127.0.0.1',
          port: redisPort,
          maxRetriesPerRequest: 1,
          connectTimeout: 2000,
        },
      });
      assert.equal((await control(producer.base, 'commit')).status, 200);
      const lookupChild = (base, worker, attempt = ref) =>
        fetchFixture(`${base}/internal/${attempt}`, {
          headers: worker ? { authorization: `Bearer ${worker}` } : {},
        });
      assert.equal((await lookupChild(producer.base)).status, 403);
      assert.equal(
        (await lookupChild(producer.base, randomSecret())).status,
        403,
      );
      assert.equal(
        (await lookupChild(producer.base, childConfig.workers[1].token)).status,
        404,
      );
      assert.equal(
        (
          await lookupChild(
            producer.base,
            childConfig.workers[1].token,
            'missing',
          )
        ).status,
        404,
      );
      const scopedLookup = await lookupChild(
        producer.base,
        childConfig.workers[0].token,
      );
      assert.equal(scopedLookup.status, 200);
      assert.deepEqual(await scopedLookup.json(), {
        transaction_id: transaction,
      });
      await waitFor('automatic enqueue', async () =>
        Boolean(await queue.getJob(eventId)),
      );
      assert.equal((await queue.getJob(eventId)).id, eventId);
      assert.equal(await (await queue.getJob(eventId)).getState(), 'waiting');
      await stopChild();
      assert.deepEqual(
        (
          await provider.query(
            'SELECT attempt_ref, delivered FROM mock_payment.outbox WHERE event_id=$1',
            [eventId],
          )
        ).rows,
        [{ attempt_ref: ref, delivered: false }],
      );
      assert.equal(
        (
          await merchant.query(
            'SELECT count(*)::int AS n FROM merchant.inbox WHERE event_id=$1',
            [eventId],
          )
        ).rows[0].n,
        0,
      );
      // Explicit loss of the actual waiting Redis job, not the durable outbox.
      await (await queue.getJob(eventId)).remove();
      assert.equal(await queue.getJob(eventId), undefined);

      // One consistent pg_dump includes both schemas; restore with a distinct role
      // into a fresh database in this already isolated PostgreSQL container.
      await admin.query(
        `CREATE ROLE restore_role LOGIN PASSWORD '${restorePassword}'`,
      );
      await admin.query('CREATE DATABASE restored OWNER restore_role');
      const dump = execFileSync(
        'docker',
        [
          'exec',
          pgName,
          'pg_dump',
          '-U',
          'postgres',
          '--no-owner',
          '--no-privileges',
          '-n',
          'merchant',
          '-n',
          'mock_payment',
          'fixture',
        ],
        {
          timeout: 30000,
          maxBuffer: 5 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      execFileSync(
        'docker',
        [
          'exec',
          '-i',
          '-e',
          'PGPASSWORD',
          pgName,
          'psql',
          '-X',
          '-v',
          'ON_ERROR_STOP=1',
          '-h',
          '127.0.0.1',
          '-U',
          'restore_role',
          '-d',
          'restored',
        ],
        {
          input: dump,
          timeout: 30000,
          maxBuffer: 5 * 1024 * 1024,
          env: { ...process.env, PGPASSWORD: restorePassword },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      const restored = new Pool({
        ...config,
        database: 'restored',
        user: 'restore_role',
        password: restorePassword,
      });
      pools.push(restored);
      assert.deepEqual(
        (
          await restored.query(
            'SELECT attempt_ref, transaction_id FROM mock_payment.sessions WHERE attempt_ref=$1',
            [ref],
          )
        ).rows,
        [{ attempt_ref: ref, transaction_id: transaction }],
      );
      assert.deepEqual(
        (
          await restored.query(
            'SELECT event_id, attempt_ref, delivered FROM mock_payment.outbox WHERE event_id=$1',
            [eventId],
          )
        ).rows,
        [{ event_id: eventId, attempt_ref: ref, delivered: false }],
      );
      assert.deepEqual(
        (
          await restored.query(
            'SELECT ref, state FROM merchant.attempts WHERE ref=$1',
            [ref],
          )
        ).rows,
        [{ ref, state: 'UNKNOWN' }],
      );

      childConfig.runWorker = true;
      const consumer = await startChild();
      assert.notEqual(consumer.pid, producer.pid);
      const deliveries = async () =>
        (
          await fetchFixture(`${consumer.base}/fixture/deliveries`, {
            headers: { authorization: `Bearer ${childConfig.control}` },
          })
        ).json();
      await waitFor('automatic callback after job loss', async () =>
        (await deliveries()).some(
          (item) => item.jobId === eventId && !item.duplicate,
        ),
      );
      await waitFor(
        'completed job cleanup',
        async () => !(await queue.getJob(eventId)),
      );
      await waitFor(
        'outbox acknowledgement',
        async () =>
          (
            await provider.query(
              'SELECT delivered FROM mock_payment.outbox WHERE event_id=$1',
              [eventId],
            )
          ).rows[0].delivered,
      );
      assert.deepEqual(
        (
          await provider.query(
            'SELECT event_id, attempt_ref, delivered FROM mock_payment.outbox WHERE event_id=$1',
            [eventId],
          )
        ).rows,
        [{ event_id: eventId, attempt_ref: ref, delivered: true }],
      );
      assert.deepEqual(
        (
          await merchant.query(
            'SELECT ref, state FROM merchant.attempts WHERE ref=$1',
            [ref],
          )
        ).rows,
        [{ ref, state: 'EVIDENCE_RECEIVED' }],
      );
      assert.equal(
        (
          await merchant.query(
            'SELECT count(*)::int AS n FROM merchant.inbox WHERE event_id=$1',
            [eventId],
          )
        ).rows[0].n,
        1,
      );
      // Simulate a lost delivery acknowledgement: replay the same event after inbox commit.
      await provider.query(
        'UPDATE mock_payment.outbox SET delivered=false WHERE event_id=$1',
        [eventId],
      );
      await waitFor('automatic duplicate replay', async () =>
        (await deliveries()).some(
          (item) =>
            item.jobId === eventId &&
            item.eventId === eventId &&
            item.duplicate,
        ),
      );
      await waitFor(
        'replayed job cleanup',
        async () => !(await queue.getJob(eventId)),
      );
      await waitFor(
        'replayed acknowledgement',
        async () =>
          (
            await provider.query(
              'SELECT delivered FROM mock_payment.outbox WHERE event_id=$1',
              [eventId],
            )
          ).rows[0].delivered,
      );
      assert.equal(
        (
          await merchant.query(
            'SELECT count(*)::int AS n FROM merchant.inbox WHERE event_id=$1',
            [eventId],
          )
        ).rows[0].n,
        1,
      );
      const observed = await deliveries();
      assert.ok(observed.length >= 2);
      assert.ok(
        observed.every(
          (item) => item.jobId === eventId && item.eventId === eventId,
        ),
      );
      assert.equal(observed.filter((item) => !item.duplicate).length, 1);
      await stopChild();
    } finally {
      if (child) {
        child.kill('SIGKILL');
        await Promise.race([childExit, delay(5000, null, { ref: false })]);
      }
      if (queue) await queue.disconnect();
      if (server) await closeServer(server);
      for (const pool of pools) await pool.end();
      for (const name of resources.reverse()) {
        try {
          docker('rm', '-fv', name);
        } catch {}
      }
    }
  },
);
