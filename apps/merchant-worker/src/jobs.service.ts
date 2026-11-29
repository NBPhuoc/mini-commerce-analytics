import {
  closePilotDiagnostics,
  getDroppedPilotDiagnosticsCount,
  purgePilotDiagnostics,
  recordPilotDiagnostic,
  startPilotDiagnostics,
} from '@mec/config';
import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  decryptResetToken,
  readResetDeliveryKey,
  resetDeliveryKeyId,
} from '@mec/identity-security/reset-delivery';
import pg from 'pg';
import { propagation, ROOT_CONTEXT, SpanKind, trace } from '@opentelemetry/api';

const notificationQueueName = 'merchant-business-notifications';
const redisCommandTimeoutMs = 2500;
const diagnosticsPurgeIntervalMs = 60 * 60 * 1000;
const diagnosticsPurgeBatchLimit = 100;
const diagnosticsPurgeMaxAgeMs = 2 * diagnosticsPurgeIntervalMs;
const redisOptions = {
  maxRetriesPerRequest: null,
  connectTimeout: 2000,
};

type NotificationJob = { eventId: string };

type Delivery = {
  event_id: string;
  event_type: string;
  order_id: string;
  occurred_at: Date;
  lease_id: string;
  attempt_count: number;
  traceparent: string | null;
};
type NotificationData = {
  id: string;
  attemptId: string;
  attemptNumber: number;
  recipient: string;
  from: string;
  subject: string;
  text: string;
};
type SendStatus = 'SENT' | 'FAILED' | 'UNKNOWN';
type ResetDeliveryClaim = {
  id: string;
  reset_digest: string;
  account_id: string;
  ciphertext: string;
  nonce: string;
  auth_tag: string;
  key_id: string;
  expires_at_utc: string;
  email: string;
  lease_id: string;
  attempt_id: string;
  attempt_number: number;
  raw_token: string;
};

const notificationEvents: Record<string, string> = {
  OrderPlaced: 'Đơn hàng đã được tạo',
  OrderExpired: 'Đơn hàng đã hết hạn',
  OrderCancelled: 'Đơn hàng đã bị hủy',
  CancellationRejected: 'Yêu cầu hủy đơn bị từ chối',
  PaymentSettled: 'Thanh toán đơn hàng đã được xác nhận',
  ShipmentHandedOver: 'Đơn hàng đang được giao',
  ShipmentFailed: 'Giao hàng chưa thành công',
  ShipmentRetried: 'Đơn hàng sẽ được giao lại',
  OrderCompleted: 'Đơn hàng đã hoàn tất',
  RefundConfirmed: 'Hoàn tiền đã được xác nhận',
};

export function isLoopbackHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'http:' &&
      !url.username &&
      !url.password &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

export function notificationMessageId(notificationId: string): string {
  return `<${notificationId}@mec.local>`;
}

@Injectable()
export class JobsService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(JobsService.name);
  private readonly pool: pg.Pool | undefined;
  private readonly redis: Redis | undefined;
  private readonly queueConsumerRedis: Redis | undefined;
  private readonly businessQueue: Queue<NotificationJob> | undefined;
  private readonly businessWorker: Worker<NotificationJob> | undefined;
  private readonly apiBase = process.env.MERCHANT_API_INTERNAL_URL ?? '';
  private readonly jobsToken = process.env.MERCHANT_ORDER_JOBS_TOKEN ?? '';
  private readonly smtpHost = process.env.SMTP_HOST ?? '';
  private readonly smtpPort = Number(process.env.SMTP_PORT);
  private readonly smtpFrom = process.env.SMTP_FROM ?? 'demo@example.test';
  private readonly storefrontOrigin = process.env.STOREFRONT_ORIGIN ?? '';
  private readonly pollingMs = interval('MERCHANT_JOB_POLL_MS', 15_000);
  private timer: NodeJS.Timeout | undefined;
  private readonly apiTimers: NodeJS.Timeout[] = [];
  private polling = false;
  private readonly apiPolling = new Set<string>();
  private diagnosticsPurge: Promise<void> | undefined;
  private diagnosticsStopping = false;
  private diagnosticsPurgeHealthyAt: number | undefined;

  private diagnosticsRetentionHealthy(): boolean {
    return (
      process.env.MEC_PILOT_DIAGNOSTICS_PURGE === '1' &&
      !this.diagnosticsStopping &&
      this.diagnosticsPurgeHealthyAt !== undefined &&
      performance.now() - this.diagnosticsPurgeHealthyAt <
        diagnosticsPurgeMaxAgeMs
    );
  }

  diagnosticsHealthy(): boolean {
    return (
      this.diagnosticsRetentionHealthy() &&
      getDroppedPilotDiagnosticsCount() === 0
    );
  }

  constructor() {
    const databaseUrl = process.env.MERCHANT_DATABASE_URL;
    if (databaseUrl) {
      this.pool = new pg.Pool({
        connectionString: databaseUrl,
        connectionTimeoutMillis: 2000,
        query_timeout: 8000,
      });
      this.pool.on('error', () => {});
    }
    const redisUrl = process.env.REDIS_URL;
    if (redisUrl) {
      this.redis = new Redis(redisUrl, {
        ...redisOptions,
        commandTimeout: 2000,
        enableOfflineQueue: false,
      });
      this.redis.on('error', () => {});
      this.businessQueue = new Queue<NotificationJob>(notificationQueueName, {
        connection: this.redis,
      });
      this.businessQueue.on('error', () => {});
      // BullMQ's blocking consumer waits longer than the producer command budget.
      this.queueConsumerRedis = new Redis(redisUrl, redisOptions);
      this.queueConsumerRedis.on('error', () => {});
      this.businessWorker = new Worker<NotificationJob>(
        notificationQueueName,
        async (job) => {
          if (job.id === job.data.eventId)
            await this.deliverEvent(job.data.eventId);
        },
        { connection: this.queueConsumerRedis },
      );
      this.businessWorker.on('error', () => {});
    }
  }

  onModuleInit(): void {
    startPilotDiagnostics();
    if (process.env.MEC_PILOT_DIAGNOSTICS_PURGE === '1') {
      this.startDiagnosticsPurge();
      this.apiTimers.push(
        setInterval(
          () => this.startDiagnosticsPurge(),
          diagnosticsPurgeIntervalMs,
        ).unref(),
      );
    }
    if (this.pool) {
      this.timer = setInterval(() => void this.pollOutbox(), this.pollingMs);
      this.timer.unref();
      void this.pollOutbox();
    }
    if (isLoopbackHttpUrl(this.apiBase) && this.jobsToken.length >= 32) {
      const apiJobs = [
        [
          '/internal/v1/orders/jobs/expiry',
          interval('MERCHANT_EXPIRY_POLL_MS', 10_000),
        ],
        [
          '/internal/v1/payments/jobs/reconcile',
          interval('MERCHANT_RECONCILIATION_POLL_MS', 30_000),
        ],
      ] as const;
      for (const [path, milliseconds] of apiJobs) {
        this.apiTimers.push(
          setInterval(() => void this.pollApiJob(path), milliseconds).unref(),
        );
        void this.pollApiJob(path);
      }
    }
  }

  private async pollOutbox(): Promise<void> {
    if (!this.pool || this.polling) return;
    this.polling = true;
    try {
      await this.pollResetDeliveries().catch(() => {});
      const due = await this.pool.query<{ event_id: string }>(`
        SELECT event_id
        FROM merchant.business_event_deliveries
        WHERE status = 'PENDING' AND available_at <= statement_timestamp()
          AND (lease_until IS NULL OR lease_until <= statement_timestamp())
        ORDER BY available_at, event_id
        LIMIT 25
      `);
      if (due.rows.length === 0) return;
      if (this.businessQueue && this.redis?.status === 'ready') {
        try {
          await withTimeout(
            this.businessQueue.addBulk(
              due.rows.map(({ event_id }) => ({
                name: 'notification',
                data: { eventId: event_id },
                opts: {
                  jobId: event_id,
                  removeOnComplete: true,
                  removeOnFail: true,
                },
              })),
            ),
            redisCommandTimeoutMs,
          );
          return;
        } catch {
          // A successful but unacknowledged enqueue may still deliver. Both paths must claim the row.
        }
      }
      for (const { event_id } of due.rows) await this.deliverEvent(event_id);
    } catch {
      // Database failures are retried on the next poll; never log query data.
    } finally {
      this.polling = false;
    }
  }

  private async deliverEvent(eventId: string): Promise<void> {
    if (!this.pool) return;
    const claimed = await this.pool.query<Delivery>(
      `WITH candidate AS (
        SELECT event_id FROM merchant.business_event_deliveries
        WHERE event_id = $1 AND status = 'PENDING' AND available_at <= statement_timestamp()
          AND (lease_until IS NULL OR lease_until <= statement_timestamp())
        FOR UPDATE SKIP LOCKED
      )
      UPDATE merchant.business_event_deliveries d
      SET lease_id = gen_random_uuid(), lease_until = statement_timestamp() + interval '2 minutes',
          attempt_count = d.attempt_count + 1, updated_at = statement_timestamp()
      FROM candidate c, merchant.business_events e
      WHERE d.event_id = c.event_id AND e.id = d.event_id
      RETURNING e.id AS event_id, e.event_type, e.order_id, e.occurred_at, d.lease_id, e.traceparent, d.attempt_count`,
      [eventId],
    );
    const event = claimed.rows[0];
    if (!event) return;
    if (event.event_type !== 'OrderPlaced') {
      await this.processClaimedNotification(event);
      return;
    }
    const value = event.traceparent;
    const valid =
      value !== null &&
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/u.test(value) &&
      value.slice(3, 35) !== '0'.repeat(32) &&
      value.slice(36, 52) !== '0'.repeat(16);
    const parent = valid
      ? propagation.extract(ROOT_CONTEXT, { traceparent: value })
      : ROOT_CONTEXT;
    await trace
      .getTracer('merchant-worker')
      .startActiveSpan(
        'OrderPlaced notification',
        { kind: SpanKind.CONSUMER },
        parent,
        async (span) => {
          try {
            await this.processClaimedNotification(event);
          } finally {
            span.end();
          }
        },
      );
  }

  private async processClaimedNotification(event: Delivery): Promise<void> {
    if (!this.pool) return;
    const started = performance.now();
    try {
      recordPilotDiagnostic({
        source: 'worker',
        event: 'worker.job.started',
        job: 'notification',
        eventId: event.event_id,
        attempt: event.attempt_count,
      });
    } catch {
      // Diagnostics must not affect delivery.
    }
    try {
      const complete = await this.processNotification(event);
      if (complete) {
        await this.pool.query(
          `UPDATE merchant.business_event_deliveries
           SET status = 'DELIVERED', lease_id = NULL, lease_until = NULL,
               updated_at = statement_timestamp()
           WHERE event_id = $1 AND status = 'PENDING' AND lease_id = $2`,
          [event.event_id, event.lease_id],
        );
        try {
          recordPilotDiagnostic({
            source: 'worker',
            event: 'worker.job.completed',
            job: 'notification',
            eventId: event.event_id,
            attempt: event.attempt_count,
            durationMs: Math.round(performance.now() - started),
          });
        } catch {
          // Diagnostics must not affect delivery.
        }
      } else {
        try {
          recordPilotDiagnostic({
            source: 'worker',
            event: 'worker.job.failed',
            job: 'notification',
            eventId: event.event_id,
            attempt: event.attempt_count,
            durationMs: Math.round(performance.now() - started),
          });
        } catch {
          // Diagnostics must not affect delivery.
        }
        await this.retryDelivery(event);
      }
    } catch {
      try {
        recordPilotDiagnostic({
          source: 'worker',
          event: 'worker.job.failed',
          job: 'notification',
          eventId: event.event_id,
          attempt: event.attempt_count,
          durationMs: Math.round(performance.now() - started),
        });
      } catch {
        // Diagnostics must not affect delivery.
      }
      await this.retryDelivery(event);
    }
  }

  private async retryDelivery(event: Delivery): Promise<void> {
    await this.pool
      ?.query(
        `UPDATE merchant.business_event_deliveries
       SET available_at = statement_timestamp() + interval '30 seconds',
           lease_id = NULL, lease_until = NULL, updated_at = statement_timestamp()
       WHERE event_id = $1 AND status = 'PENDING' AND lease_id = $2`,
        [event.event_id, event.lease_id],
      )
      .catch(() => {});
  }

  private async processNotification(event: Delivery): Promise<boolean> {
    const heading = notificationEvents[event.event_type];
    if (!heading || !this.pool) return true;
    const recipient = await this.pool.query<{
      account_id: string;
      email: string;
      order_code: string;
    }>(
      `SELECT o.account_id, a.email_normalized AS email, o.code AS order_code
       FROM merchant.orders o
       JOIN merchant.accounts a ON a.id = o.account_id AND a.status = 'ACTIVE'
       WHERE o.id = $1`,
      [event.order_id],
    );
    const account = recipient.rows[0];
    if (!account) return true;

    const client = await this.pool.connect();
    let mail: NotificationData | undefined;
    try {
      await client.query('BEGIN');
      const lease = await client.query(
        `SELECT event_id FROM merchant.business_event_deliveries
         WHERE event_id = $1 AND status = 'PENDING' AND lease_id = $2
           AND lease_until > statement_timestamp() FOR UPDATE`,
        [event.event_id, event.lease_id],
      );
      if (lease.rowCount === 0) {
        await client.query('COMMIT');
        return true;
      }
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO merchant.notifications (event_id, recipient_id, channel)
         VALUES ($1, $2, 'EMAIL')
         ON CONFLICT (event_id, recipient_id, channel) DO NOTHING
         RETURNING id`,
        [event.event_id, account.account_id],
      );
      const notification =
        inserted.rows[0] ??
        (
          await client.query<{ id: string }>(
            `SELECT id FROM merchant.notifications
         WHERE event_id = $1 AND recipient_id = $2 AND channel = 'EMAIL'`,
            [event.event_id, account.account_id],
          )
        ).rows[0];
      if (!notification) throw new Error('notification identity missing');
      const latest = await client.query<{
        attempt_number: number;
        status: string;
      }>(
        `SELECT attempt_number, status FROM merchant.notification_attempts
         WHERE notification_id = $1 ORDER BY attempt_number DESC LIMIT 1 FOR UPDATE`,
        [notification.id],
      );
      const previous = latest.rows[0];
      if (!previous || previous.status === 'FAILED') {
        const attemptNumber = (previous?.attempt_number ?? 0) + 1;
        const attempt = await client.query<{ id: string }>(
          `INSERT INTO merchant.notification_attempts (notification_id, attempt_number)
           VALUES ($1, $2) RETURNING id`,
          [notification.id, attemptNumber],
        );
        const origin = safeOrigin(this.storefrontOrigin);
        const orderUrl = origin
          ? `${origin}/orders/${encodeURIComponent(account.order_code)}`
          : '';
        mail = {
          id: notification.id,
          attemptId: attempt.rows[0]!.id,
          attemptNumber,
          recipient: account.email,
          from: this.smtpFrom,
          subject: heading,
          text: `${heading}\nĐơn hàng: ${account.order_code}\nThời gian sự kiện: ${event.occurred_at.toISOString()}${orderUrl ? `\nXem đơn hàng: ${orderUrl}` : ''}\n`,
        };
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    if (!mail) return true;
    const status = await sendMailpit(this.smtpHost, this.smtpPort, mail);
    await this.pool.query(
      `UPDATE merchant.notification_attempts SET status = $2, finished_at = statement_timestamp()
       WHERE id = $1 AND status = 'PENDING'`,
      [mail.attemptId, status],
    );
    return status !== 'FAILED';
  }
  private async pollResetDeliveries(): Promise<void> {
    if (!this.pool) return;
    await this.pool.query(`
      WITH stale AS (
        UPDATE merchant.reset_deliveries
        SET status = 'UNKNOWN', lease_id = NULL, lease_until = NULL,
            ciphertext = NULL, nonce = NULL, auth_tag = NULL, key_id = NULL,
            updated_at = statement_timestamp()
        WHERE status = 'PENDING' AND lease_until <= statement_timestamp()
        RETURNING id, attempt_count
      )
      UPDATE merchant.reset_delivery_attempts a
      SET status = 'UNKNOWN', finished_at = statement_timestamp()
      FROM stale
      WHERE a.delivery_id = stale.id
        AND a.attempt_number = stale.attempt_count AND a.status = 'PENDING'
    `);
    await this.pool.query(`
      UPDATE merchant.reset_deliveries
      SET status = 'FAILED', ciphertext = NULL, nonce = NULL, auth_tag = NULL,
          key_id = NULL, updated_at = statement_timestamp()
      WHERE status IN ('PENDING', 'FAILED')
        AND lease_id IS NULL AND expires_at <= statement_timestamp()
    `);
    const key = readResetDeliveryKey();
    if (!key) return;
    const due = await this.pool.query<{ id: string }>(`
      SELECT id FROM merchant.reset_deliveries
      WHERE status IN ('PENDING', 'FAILED')
        AND available_at <= statement_timestamp()
        AND expires_at > statement_timestamp()
        AND lease_id IS NULL
      ORDER BY available_at, id
      LIMIT 25
    `);
    for (const { id } of due.rows) await this.deliverResetNotification(id, key);
  }

  private async deliverResetNotification(
    deliveryId: string,
    key: Buffer,
  ): Promise<void> {
    if (!this.pool) return;
    const origin = safeOrigin(this.storefrontOrigin);
    if (!origin) return;
    const client = await this.pool.connect();
    let mail: NotificationData | undefined;
    let clientReleased = false;
    try {
      await client.query('BEGIN');
      const selected = await client.query<
        Omit<
          ResetDeliveryClaim,
          'email' | 'lease_id' | 'attempt_id' | 'attempt_number' | 'raw_token'
        >
      >(
        `SELECT d.id, d.reset_digest, d.account_id, d.ciphertext, d.nonce,
                d.auth_tag, d.key_id,
                to_char(d.expires_at AT TIME ZONE 'UTC',
                  'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at_utc
         FROM merchant.reset_deliveries d
         WHERE d.id = $1 AND d.status IN ('PENDING', 'FAILED')
           AND d.available_at <= statement_timestamp()
           AND d.expires_at > statement_timestamp() AND d.lease_id IS NULL
         FOR UPDATE OF d SKIP LOCKED`,
        [deliveryId],
      );
      const delivery = selected.rows[0];
      if (!delivery) {
        await client.query('COMMIT');
        return;
      }
      if (delivery.key_id !== resetDeliveryKeyId)
        throw new Error('reset delivery key unavailable');
      if (!delivery.ciphertext || !delivery.nonce || !delivery.auth_tag) {
        await client.query(
          `UPDATE merchant.reset_deliveries
           SET status = 'FAILED', available_at = expires_at, ciphertext = NULL,
               nonce = NULL, auth_tag = NULL, key_id = NULL,
               updated_at = statement_timestamp()
           WHERE id = $1`,
          [delivery.id],
        );
        await client.query('COMMIT');
        return;
      }
      const recipient = await client.query<{ email: string }>(
        `SELECT a.email_normalized AS email
         FROM merchant.reset_tokens r
         JOIN merchant.accounts a
           ON a.id = r.account_id AND a.status = 'ACTIVE'
         WHERE r.digest = $1 AND r.account_id = $2
           AND r.consumed_at IS NULL AND r.expires_at > statement_timestamp()`,
        [delivery.reset_digest, delivery.account_id],
      );
      const email = recipient.rows[0]?.email;
      if (!email) {
        await client.query(
          `UPDATE merchant.reset_deliveries
           SET status = 'FAILED', available_at = expires_at, ciphertext = NULL,
               nonce = NULL, auth_tag = NULL, key_id = NULL,
               updated_at = statement_timestamp()
           WHERE id = $1`,
          [delivery.id],
        );
        await client.query('COMMIT');
        return;
      }
      const ciphertext = Buffer.from(delivery.ciphertext, 'base64');
      if (ciphertext.toString('base64') !== delivery.ciphertext)
        throw new Error('invalid reset envelope');
      const rawToken = decryptResetToken(
        {
          ciphertext,
          nonce: Buffer.from(delivery.nonce, 'hex'),
          authTag: Buffer.from(delivery.auth_tag, 'hex'),
        },
        delivery.id,
        delivery.account_id,
        delivery.expires_at_utc,
        key,
      );
      const actualDigest = createHash('sha256')
        .update(rawToken, 'utf8')
        .digest();
      const expectedDigest = Buffer.from(delivery.reset_digest, 'hex');
      if (
        expectedDigest.length !== actualDigest.length ||
        !timingSafeEqual(actualDigest, expectedDigest)
      )
        throw new Error('reset envelope digest mismatch');

      const claimed = await client.query<{
        lease_id: string;
        attempt_number: number;
      }>(
        `UPDATE merchant.reset_deliveries
         SET status = 'PENDING', lease_id = gen_random_uuid(),
             lease_until = statement_timestamp() + interval '1 minute',
             attempt_count = attempt_count + 1,
             updated_at = statement_timestamp()
         WHERE id = $1 AND lease_id IS NULL
         RETURNING lease_id, attempt_count AS attempt_number`,
        [delivery.id],
      );
      const lease = claimed.rows[0];
      if (!lease) throw new Error('reset delivery claim failed');
      const attempt = await client.query<{ id: string }>(
        `INSERT INTO merchant.reset_delivery_attempts
         (delivery_id, attempt_number)
         VALUES ($1, $2) RETURNING id`,
        [delivery.id, lease.attempt_number],
      );
      const resetUrl = new URL('/', origin!);
      resetUrl.hash = new URLSearchParams({ reset: rawToken }).toString();
      mail = {
        id: delivery.id,
        attemptId: attempt.rows[0]!.id,
        attemptNumber: lease.attempt_number,
        recipient: email,
        from: this.smtpFrom,
        subject: 'Đặt lại mật khẩu',
        text: `Đặt lại mật khẩu bằng liên kết dùng một lần trong 30 phút: ${resetUrl.toString()}`,
      };
      await client.query('COMMIT');
      client.release();
      clientReleased = true;
      if (!mail) return;
      const status = await sendMailpit(this.smtpHost, this.smtpPort, mail);
      await this.finishResetAttempt(mail, lease.lease_id, status);
    } catch {
      await client.query('ROLLBACK').catch(() => {});
      if (!clientReleased) client.release();
      if (!mail) {
        this.logger.warn(
          'Reset delivery failed before SMTP; protected envelope retained for retry.',
        );
        await this.pool
          .query(
            `UPDATE merchant.reset_deliveries
             SET status = 'FAILED',
                 available_at = statement_timestamp() + interval '30 seconds',
                 updated_at = statement_timestamp()
             WHERE id = $1 AND status IN ('PENDING', 'FAILED')
               AND lease_id IS NULL`,
            [deliveryId],
          )
          .catch(() => {});
      }
    }
  }

  private async finishResetAttempt(
    mail: NotificationData,
    leaseId: string,
    status: SendStatus,
  ): Promise<void> {
    await this.pool?.query(
      `WITH completed AS (
         UPDATE merchant.reset_deliveries
         SET status = $3,
             available_at = CASE WHEN $3 = 'FAILED'
               THEN statement_timestamp() + interval '30 seconds'
               ELSE available_at END,
             lease_id = NULL, lease_until = NULL,
             ciphertext = CASE WHEN $3 IN ('SENT', 'UNKNOWN')
               THEN NULL ELSE ciphertext END,
             nonce = CASE WHEN $3 IN ('SENT', 'UNKNOWN')
               THEN NULL ELSE nonce END,
             auth_tag = CASE WHEN $3 IN ('SENT', 'UNKNOWN')
               THEN NULL ELSE auth_tag END,
             key_id = CASE WHEN $3 IN ('SENT', 'UNKNOWN')
               THEN NULL ELSE key_id END,
             updated_at = statement_timestamp()
         WHERE id = $1 AND lease_id = $2 AND status = 'PENDING'
         RETURNING id
       )
       UPDATE merchant.reset_delivery_attempts a
       SET status = $3, finished_at = statement_timestamp()
       FROM completed
       WHERE a.id = $4 AND a.delivery_id = completed.id
         AND a.status = 'PENDING'`,
      [mail.id, leaseId, status, mail.attemptId],
    );
  }

  private async pollApiJob(path: string): Promise<void> {
    if (this.apiPolling.has(path)) return;
    this.apiPolling.add(path);
    const job =
      path === '/internal/v1/orders/jobs/expiry' ? 'expiry' : 'reconciliation';
    const started = performance.now();
    try {
      recordPilotDiagnostic({
        source: 'worker',
        event: 'worker.job.started',
        job,
      });
    } catch {
      // Diagnostics must not affect the job.
    }
    try {
      const response = await fetch(new URL(path, this.apiBase), {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + this.jobsToken,
          'content-type': 'application/json',
        },
        body: '{}',
        signal: AbortSignal.timeout(8000),
        redirect: 'error',
      });
      await response.body?.cancel();
      try {
        recordPilotDiagnostic({
          source: 'worker',
          event: response.ok ? 'worker.job.completed' : 'worker.job.failed',
          job,
          durationMs: Math.round(performance.now() - started),
          ...(!response.ok ? { statusCode: response.status } : {}),
        });
      } catch {
        // Diagnostics must not affect the job.
      }
    } catch {
      try {
        recordPilotDiagnostic({
          source: 'worker',
          event: 'worker.job.failed',
          job,
          durationMs: Math.round(performance.now() - started),
        });
      } catch {
        // Diagnostics must not affect the job.
      }
      // The next poll resumes from the database.
    } finally {
      this.apiPolling.delete(path);
    }
  }

  private startDiagnosticsPurge(): void {
    if (this.diagnosticsPurge) {
      this.diagnosticsPurgeHealthyAt = undefined;
      this.warnDiagnosticsPurge(
        'Pilot diagnostics purge still running; tick skipped',
      );
      return;
    }
    this.diagnosticsPurge = this.runDiagnosticsPurge().finally(() => {
      this.diagnosticsPurge = undefined;
    });
  }

  private async runDiagnosticsPurge(): Promise<void> {
    try {
      const url = process.env.MERCHANT_DATABASE_URL;
      if (!url) throw new Error('Missing database URL');
      for (let batch = 0; batch < diagnosticsPurgeBatchLimit; batch++) {
        if (this.diagnosticsStopping) return;
        const { deleted, remaining } = await purgePilotDiagnostics(url);
        if (deleted < 1000 || batch === diagnosticsPurgeBatchLimit - 1) {
          this.diagnosticsPurgeHealthyAt = remaining
            ? undefined
            : performance.now();
          this.warnDiagnosticsPurge(
            remaining
              ? 'Pilot diagnostics purge completed; retention backlog remains'
              : 'Pilot diagnostics purge completed; no expired rows observed',
          );
          return;
        }
      }
    } catch {
      this.diagnosticsPurgeHealthyAt = undefined;
      this.warnDiagnosticsPurge('Pilot diagnostics purge failed');
    }
  }

  private warnDiagnosticsPurge(message: string): void {
    try {
      console.warn(message);
    } catch {
      // Reporting must not affect worker operations.
    }
  }

  async onApplicationShutdown(): Promise<void> {
    this.diagnosticsStopping = true;
    this.diagnosticsPurgeHealthyAt = undefined;
    clearInterval(this.timer);
    for (const timer of this.apiTimers) clearInterval(timer);
    try {
      if (this.businessWorker)
        await withTimeout(this.businessWorker.close(), 15000);
    } finally {
      this.queueConsumerRedis?.disconnect();
      this.redis?.disconnect();
      try {
        await this.businessQueue?.close();
      } finally {
        try {
          await this.pool?.end();
        } finally {
          await this.diagnosticsPurge;
          await closePilotDiagnostics();
        }
      }
    }
  }
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('Queue operation timed out')),
        milliseconds,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function interval(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1000 ? value : fallback;
}

function safeOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.origin
      : undefined;
  } catch {
    return undefined;
  }
}

async function sendMailpit(
  host: string,
  port: number,
  mail: NotificationData,
): Promise<SendStatus> {
  if (
    !['localhost', '127.0.0.1', '::1'].includes(host) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !/^[^\s<>@]+@[^\s<>@]+$/.test(mail.recipient) ||
    !/^[^\s<>@]+@[^\s<>@]+$/.test(mail.from)
  )
    return 'FAILED';

  const socket = createConnection({ host, port });
  socket.setTimeout(5000);
  socket.on('timeout', () => socket.destroy(new Error('SMTP timeout')));
  const lines = createInterface({ input: socket });
  const iterator = lines[Symbol.asyncIterator]();
  let dataStarted = false;
  const readResponse = async (): Promise<{ code: number; text: string }> => {
    let text = '';
    for (;;) {
      const { value, done } = await iterator.next();
      if (done || !value) throw new Error('SMTP closed');
      const match = /^(\d{3})([ -])(.*)$/.exec(value);
      if (!match) throw new Error('SMTP response malformed');
      text += `${match[3]} `;
      if (match[2] === ' ') return { code: Number(match[1]), text };
    }
  };
  const command = async (value: string): Promise<number> => {
    socket.write(`${value}\r\n`);
    return (await readResponse()).code;
  };
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    if ((await readResponse()).code !== 220) return 'FAILED';
    if ((await command('EHLO merchant-worker.local')) !== 250) return 'FAILED';
    if ((await command(`MAIL FROM:<${mail.from}>`)) !== 250) return 'FAILED';
    if ((await command(`RCPT TO:<${mail.recipient}>`)) !== 250) return 'FAILED';
    if ((await command('DATA')) !== 354) return 'FAILED';
    dataStarted = true;
    const body = [
      `From: ${mail.from}`,
      `To: ${mail.recipient}`,
      `Subject: ${mail.subject}`,
      `Message-ID: ${notificationMessageId(mail.id)}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      ...mail.text
        .replace(/\r/g, '')
        .split('\n')
        .map((line) => (line.startsWith('.') ? `.${line}` : line)),
      '.',
      '',
    ].join('\r\n');
    socket.write(body);
    const accepted = await readResponse();
    dataStarted = false;
    if (accepted.code !== 250) return 'FAILED';
    await command('QUIT').catch(() => 0);
    return 'SENT';
  } catch {
    return dataStarted ? 'UNKNOWN' : 'FAILED';
  } finally {
    lines.close();
    socket.destroy();
  }
}
