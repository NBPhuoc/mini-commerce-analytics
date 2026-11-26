import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
const workerRequire = createRequire(
  new URL('../../../apps/merchant-worker/package.json', import.meta.url),
);
const { QueueEvents } = workerRequire('bullmq');
const { Redis } = workerRequire('ioredis');

export async function verifyAmbiguousNotification(
  admin,
  orderId,
  { redisUrl, restartRedis },
) {
  const permission = await admin.query(
    "SELECT has_any_column_privilege('merchant_runtime','merchant.notifications','UPDATE') AS mutable",
  );
  assert.equal(permission.rows[0].mutable, false);
  const event = await admin.query(
    "SELECT id FROM merchant.business_events WHERE order_id=$1 AND event_type='OrderPlaced'",
    [orderId],
  );
  assert.equal(event.rowCount, 1);
  const eventId = event.rows[0].id;
  const commerce = () =>
    admin.query(
      `SELECT to_jsonb(o) AS "order",
        (SELECT to_jsonb(p) FROM merchant.payment_obligations p WHERE p.order_id=o.id) AS payment,
        (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id)
         FROM merchant.order_lines l
         JOIN merchant.reservations r ON r.order_line_id=l.id
         JOIN merchant.stock_movements m ON m.effect_ref=r.id AND m.sku_id=l.sku_id
         WHERE l.order_id=o.id) AS ledger,
        (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM merchant.audit_events a WHERE a.entity_id=o.id) AS audit
       FROM merchant.orders o WHERE o.id=$1`,
      [orderId],
    );
  const before = (await commerce()).rows;
  assert.equal(before[0].payment.status, 'UNPAID');
  assert.equal(before[0].ledger.length, 1);
  assert(before[0].audit.length > 0);

  const sockets = new Set();
  let acceptedData = 0;
  const smtp = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
    socket.setEncoding('utf8');
    socket.write('220 loopback test server\r\n');
    let buffer = '';
    let data = false;
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 65536) return socket.destroy();
      if (data) {
        if (buffer.includes('\r\n.\r\n')) {
          acceptedData++;
          socket.destroy();
        }
        return;
      }
      let end = buffer.indexOf('\r\n');
      while (end >= 0) {
        const command = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (/^EHLO /u.test(command)) socket.write('250-loopback\r\n250 OK\r\n');
        else if (/^(MAIL FROM:|RCPT TO:)/u.test(command))
          socket.write('250 OK\r\n');
        else if (command === 'DATA') {
          data = true;
          socket.write('354 send data\r\n');
          return;
        } else return socket.destroy();
        end = buffer.indexOf('\r\n');
      }
    });
  });
  const env = {
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: '',
    MERCHANT_JOB_POLL_MS: '1000',
    MERCHANT_API_INTERNAL_URL: '',
    REDIS_URL: redisUrl,
  };
  const previous = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  let worker;
  let redis;
  let queueEvents;
  try {
    await new Promise((resolve, reject) => {
      smtp.once('error', reject);
      smtp.listen(0, '127.0.0.1', resolve);
    });
    env.SMTP_PORT = String(smtp.address().port);
    Object.assign(process.env, env);
    const { JobsService } =
      await import('../../../apps/merchant-worker/dist/jobs.service.js');
    worker = new JobsService();
    worker.onModuleInit();

    async function delivered(attempts) {
      for (let count = 0; count < 100; count++) {
        const { rows } = await admin.query(
          `SELECT d.status AS delivery, d.lease_id, d.attempt_count,
             n.id AS notification_id, n.recipient_id, n.channel, a.id AS attempt_id,
             a.status, a.attempt_number, a.finished_at IS NOT NULL AS finished
           FROM merchant.business_event_deliveries d
           LEFT JOIN merchant.notifications n ON n.event_id=d.event_id
           LEFT JOIN merchant.notification_attempts a ON a.notification_id=n.id
           WHERE d.event_id=$1`,
          [eventId],
        );
        if (
          rows[0]?.delivery === 'DELIVERED' &&
          rows[0].attempt_count === attempts
        ) {
          assert.equal(rows.length, 1);
          return rows[0];
        }
        await delay(60);
      }
      throw new Error(
        'Worker did not acknowledge synthetic delivery ' + attempts,
      );
    }
    const first = await delivered(1);
    assert.equal(first.status, 'UNKNOWN');
    assert.equal(first.recipient_id, before[0].order.account_id);
    assert.equal(first.channel, 'EMAIL');
    assert.equal(first.attempt_number, 1);
    assert.equal(first.finished, true);
    assert.equal(first.lease_id, null);
    assert.equal(acceptedData, 1);

    await restartRedis();
    redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
    redis.on('error', () => {});
    queueEvents = new QueueEvents('merchant-business-notifications', {
      connection: redis,
    });
    queueEvents.on('error', () => {});
    const completed = [];
    queueEvents.on('completed', ({ jobId }) => completed.push(jobId));
    await queueEvents.waitUntilReady();
    await worker.businessQueue.waitUntilReady();
    await worker.businessWorker.waitUntilReady();
    await delay(6500); // Exercise a complete idle blocking-read interval before the job arrives.
    await admin.query(
      "UPDATE merchant.business_event_deliveries SET status='PENDING',available_at=clock_timestamp() WHERE event_id=$1",
      [eventId],
    );
    assert.deepEqual(await delivered(2), { ...first, attempt_count: 2 });
    for (let i = 0; !completed.length && i < 40; i++) await delay(100);
    assert.deepEqual(
      completed,
      [eventId],
      'expected a real deterministic BullMQ completion',
    );
    assert.equal(acceptedData, 1);
    console.log(
      'PASS AX-03 committed checkout during Redis outage and recovered the same outbox identity through BullMQ',
    );
    assert.deepEqual((await commerce()).rows, before);
    console.log(
      'PASS AX-10: ambiguous SMTP DATA acknowledgement persists one UNKNOWN notification across duplicate outbox delivery',
    );
  } finally {
    try {
      await worker?.onApplicationShutdown();
    } finally {
      try {
        await queueEvents?.close();
      } finally {
        redis?.disconnect();
        for (const socket of sockets) socket.destroy();
        if (smtp.listening) await new Promise((resolve) => smtp.close(resolve));
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    }
  }
}
