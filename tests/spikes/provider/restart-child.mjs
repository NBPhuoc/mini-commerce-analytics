// Test-only shared API process, not the Nest merchant API.
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

const { Pool } = createRequire(
  new URL('../../../apps/merchant-api/package.json', import.meta.url),
)('pg');
const { Queue, Worker } = createRequire(
  new URL('../../../apps/merchant-worker/package.json', import.meta.url),
)('bullmq');
const config = JSON.parse(process.env.SPIKE_CHILD_CONFIG);
if (
  [config.merchant, config.provider].some(
    (target) => target.host !== '127.0.0.1' || target.database !== 'fixture',
  )
) {
  throw new Error('Expected isolated loopback database fixture');
}
const provider = new Pool(config.provider);
const merchant = new Pool(config.merchant);
const connection = { host: '127.0.0.1', port: config.redisPort };
const queue = new Queue(config.queueName, { connection });
const deliveries = [];
let worker,
  timer,
  stopping = false,
  sweeping = Promise.resolve();
const sign = (timestamp, raw) =>
  createHmac('sha256', config.secret)
    .update(timestamp + '.')
    .update(raw)
    .digest('hex');
const send = (res, status, body = {}) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const server = createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url.startsWith('/internal/')) {
      const identity = config.workers.find(
        (worker) => req.headers.authorization === `Bearer ${worker.token}`,
      );
      if (!identity) return send(res, 403);
      const ref = decodeURIComponent(req.url.slice('/internal/'.length));
      const result = await provider.query(
        'SELECT transaction_id FROM mock_payment.sessions WHERE attempt_ref=$1 AND merchant_id=$2',
        [ref, identity.merchant],
      );
      return send(res, result.rowCount ? 200 : 404, result.rows[0] ?? {});
    }
    if (req.method === 'POST' && req.url === '/fixture/commit') {
      if (req.headers.authorization !== `Bearer ${config.control}`)
        return send(res, 403);
      const client = await provider.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'INSERT INTO mock_payment.sessions (attempt_ref,transaction_id,merchant_id) VALUES ($1,$2,$3)',
          [config.ref, config.transaction, 'merchant-a'],
        );
        await client.query(
          'INSERT INTO mock_payment.outbox (event_id,attempt_ref) VALUES ($1,$2)',
          [config.event, config.ref],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return send(res, 200);
    }
    if (req.method === 'GET' && req.url === '/fixture/deliveries') {
      if (req.headers.authorization !== `Bearer ${config.control}`)
        return send(res, 403);
      return send(res, 200, deliveries);
    }
    if (req.method === 'POST' && req.url === '/fixture/shutdown') {
      if (req.headers.authorization !== `Bearer ${config.control}`)
        return send(res, 403);
      send(res, 200);
      stopping = true;
      clearTimeout(timer);
      await sweeping;
      await worker?.close();
      await queue.close();
      await Promise.all([provider.end(), merchant.end()]);
      server.close();
      return;
    }
    if (req.method === 'POST' && req.url === '/webhook') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const timestamp = req.headers['x-mock-timestamp'];
      const signature = req.headers['x-mock-signature'];
      if (
        raw.length > 65536 ||
        !timestamp ||
        !/^\d+$/.test(timestamp) ||
        Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
        typeof signature !== 'string' ||
        !/^[a-f0-9]{64}$/.test(signature) ||
        !timingSafeEqual(
          Buffer.from(signature, 'hex'),
          Buffer.from(sign(timestamp, raw), 'hex'),
        )
      )
        return send(res, 403);
      const event = JSON.parse(raw);
      const client = await merchant.connect();
      try {
        await client.query('BEGIN');
        const inserted = await client.query(
          'INSERT INTO merchant.inbox VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING event_id',
          [event.id, event.version],
        );
        if (inserted.rowCount)
          await client.query(
            "UPDATE merchant.attempts SET state='EVIDENCE_RECEIVED' WHERE ref=$1",
            [event.ref],
          );
        await client.query('COMMIT');
        return send(res, 200, { duplicate: !inserted.rowCount });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
    return send(res, 404);
  } catch {
    return send(res, 500);
  }
});
server.listen(0, '127.0.0.1', () => {
  if (config.runWorker) {
    worker = new Worker(
      config.queueName,
      async (job) => {
        const row = job.data;
        const raw = JSON.stringify({
          id: row.event_id,
          ref: row.attempt_ref,
          version: 2,
        });
        const timestamp = Math.floor(Date.now() / 1000).toString();
        const response = await fetch(
          `http://127.0.0.1:${server.address().port}/webhook`,
          {
            method: 'POST',
            headers: {
              'x-mock-timestamp': timestamp,
              'x-mock-signature': sign(timestamp, raw),
            },
            body: raw,
            signal: AbortSignal.timeout(5000),
          },
        );
        if (response.status !== 200) throw new Error('callback failed');
        const result = await response.json();
        deliveries.push({
          jobId: job.id,
          eventId: row.event_id,
          duplicate: result.duplicate,
        });
        await provider.query(
          'UPDATE mock_payment.outbox SET delivered=true WHERE event_id=$1',
          [row.event_id],
        );
      },
      { connection },
    );
    worker.on('error', () => {});
  }
  queue.on('error', () => {});
  const sweep = () => {
    if (stopping) return;
    sweeping = (async () => {
      const pending = await provider.query(
        'SELECT event_id, attempt_ref FROM mock_payment.outbox WHERE event_id=$1 AND NOT delivered',
        [config.event],
      );
      for (const row of pending.rows) {
        await queue.add('callback', row, {
          jobId: row.event_id,
          removeOnComplete: true,
          attempts: 3,
          backoff: { type: 'fixed', delay: 100 },
        });
      }
    })()
      .catch(() => {})
      .finally(() => {
        if (!stopping) timer = setTimeout(sweep, 100);
      });
  };
  sweep();
  console.log(
    JSON.stringify({ pid: process.pid, port: server.address().port }),
  );
});
