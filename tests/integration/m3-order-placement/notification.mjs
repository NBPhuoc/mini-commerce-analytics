import { randomUUID } from 'node:crypto';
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
    "SELECT id, occurred_at FROM merchant.business_events WHERE order_id=$1 AND event_type='OrderPlaced'",
    [orderId],
  );
  assert.equal(event.rowCount, 1);
  const eventId = event.rows[0].id;
  const eventTime = event.rows[0].occurred_at.toISOString();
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
  const syntheticCode = before[0].order.code;
  const syntheticOrderUrl =
    'https://storefront.example.test/orders/' +
    encodeURIComponent(syntheticCode);
  const syntheticEvent = await admin.query(
    `INSERT INTO merchant.business_events
       (event_type,event_version,order_id,aggregate_version,service_id,occurred_at,correlation_id)
     VALUES ('OrderCancelled',1,$1,2,'t59-fixture',$2::timestamptz + interval '1 minute',$3)
     RETURNING id, occurred_at`,
    [orderId, event.rows[0].occurred_at, randomUUID()],
  );
  assert.equal(syntheticEvent.rowCount, 1);
  const laterEventId = syntheticEvent.rows[0].id;
  const laterEventTime = syntheticEvent.rows[0].occurred_at.toISOString();
  await admin.query(
    'INSERT INTO merchant.business_event_deliveries (event_id) VALUES ($1)',
    [laterEventId],
  );
  // Hold OrderPlaced until the later synthetic event has been dispatched.
  await admin.query(
    "UPDATE merchant.business_event_deliveries SET available_at=clock_timestamp() + interval '10 minutes' WHERE event_id=$1",
    [eventId],
  );

  const sockets = new Set();
  const messages = [];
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
        const terminator = buffer.indexOf('\r\n.\r\n');
        if (terminator >= 0) {
          messages.push(buffer.slice(0, terminator));
          acceptedData++;
          data = false;
          buffer = buffer.slice(terminator + 5);
          if (acceptedData === 2) socket.destroy();
          else socket.write('250 queued\r\n');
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
    STOREFRONT_ORIGIN: 'https://storefront.example.test',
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

    async function delivered(targetEventId, attempts, status) {
      for (let count = 0; count < 100; count++) {
        const { rows } = await admin.query(
          `SELECT d.status AS delivery, d.lease_id, d.attempt_count,
             n.id AS notification_id, n.recipient_id, n.channel, a.id AS attempt_id,
             a.status, a.attempt_number, a.finished_at IS NOT NULL AS finished
           FROM merchant.business_event_deliveries d
           LEFT JOIN merchant.notifications n ON n.event_id=d.event_id
           LEFT JOIN merchant.notification_attempts a ON a.notification_id=n.id
           WHERE d.event_id=$1`,
          [targetEventId],
        );
        if (
          rows[0]?.delivery === 'DELIVERED' &&
          rows[0].attempt_count === attempts &&
          rows[0].status === status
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
    const later = await delivered(laterEventId, 1, 'SENT');
    assert.equal(later.recipient_id, before[0].order.account_id);
    assert.equal(later.channel, 'EMAIL');
    assert.equal(later.attempt_number, 1);
    assert.equal(later.finished, true);
    assert.equal(later.lease_id, null);
    assert.equal(acceptedData, 1);
    assert(messages[0].includes(`Thời gian sự kiện: ${laterEventTime}`));
    assert(messages[0].includes(`Xem đơn hàng: ${syntheticOrderUrl}`));

    await admin.query(
      'UPDATE merchant.business_event_deliveries SET available_at=clock_timestamp() WHERE event_id=$1',
      [eventId],
    );
    const first = await delivered(eventId, 1, 'UNKNOWN');
    assert.equal(first.recipient_id, before[0].order.account_id);
    assert.equal(first.channel, 'EMAIL');
    assert.equal(first.attempt_number, 1);
    assert.equal(first.finished, true);
    assert.equal(first.lease_id, null);
    assert.equal(acceptedData, 2);
    assert(messages[1].includes(`Thời gian sự kiện: ${eventTime}`));
    assert(messages[1].includes(`Xem đơn hàng: ${syntheticOrderUrl}`));
    assert(laterEventTime > eventTime);
    assert.deepEqual((await commerce()).rows, before);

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
    assert.deepEqual(await delivered(eventId, 2, 'UNKNOWN'), {
      ...first,
      attempt_count: 2,
    });
    for (let i = 0; !completed.length && i < 40; i++) await delay(100);
    assert.deepEqual(
      completed,
      [eventId],
      'expected a real deterministic BullMQ completion',
    );
    assert.equal(acceptedData, 2);
    const logicalEvents = await admin.query(
      `SELECT e.id, count(DISTINCT n.id)::int AS notifications,
         count(a.id)::int AS attempts, min(a.status) AS status
       FROM merchant.business_events e
       LEFT JOIN merchant.notifications n ON n.event_id=e.id
       LEFT JOIN merchant.notification_attempts a ON a.notification_id=n.id
       WHERE e.id=ANY($1::uuid[])
       GROUP BY e.id ORDER BY e.id`,
      [[eventId, laterEventId]],
    );
    assert.equal(logicalEvents.rowCount, 2);
    const logicalByEvent = new Map(
      logicalEvents.rows.map((row) => [row.id, row]),
    );
    assert.deepEqual(
      [eventId, laterEventId].map((id) => {
        const row = logicalByEvent.get(id);
        return {
          notifications: row.notifications,
          attempts: row.attempts,
          status: row.status,
        };
      }),
      [
        { notifications: 1, attempts: 1, status: 'UNKNOWN' },
        { notifications: 1, attempts: 1, status: 'SENT' },
      ],
    );
    assert.deepEqual((await commerce()).rows, before);
    console.log(
      'PASS T59: a later synthetic cancellation notification precedes the original OrderPlaced event; event times and current-order links remain truthful, duplicate delivery dedupes, and commerce/audit state is unchanged',
    );
    console.log(
      'PASS AX-03 committed checkout during Redis outage and recovered the same outbox identity through BullMQ',
    );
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
