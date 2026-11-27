import { recordPilotDiagnostic } from '@mec/config';
import { randomUUID } from 'node:crypto';
import {
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { ROOT_CONTEXT, SpanKind, trace } from '@opentelemetry/api';
import type { Pool } from 'pg';
import { activeTraceparent } from '../../telemetry.js';
import { MockPaymentGatewayDatabase } from './mock-payment-gateway.database.js';
import {
  createWebhookSignature,
  createWebhookTraceSignature,
} from './mock-payment-signature.js';

const WEBHOOK_PATH = '/api/v1/integrations/mock/webhooks';
const RETRY_DELAYS_MS = [
  5_000, 30_000, 120_000, 600_000, 1_800_000, 3_600_000,
] as const;
const LEASE_MS = 30_000;
const TICK_MS = 1_000;
const CLAIM_LIMIT = 50;

type Delivery = {
  event_id: string;
  payload: string;
  lease_token: string;
  attempts: number;
  traceparent: string | null;
};

type DispatcherConfig = {
  url: string;
  keyId: string;
  secret: string;
};

export function deliveryRetryDelayMs(attempts: number): number {
  const index = Math.max(0, Math.min(RETRY_DELAYS_MS.length - 1, attempts - 1));
  return RETRY_DELAYS_MS[index]!;
}

function loadConfig(): DispatcherConfig | null {
  const origin = process.env.MOCK_WEBHOOK_ORIGIN;
  const keyId = process.env.MOCK_WEBHOOK_KEY_ID;
  const secret = process.env.MOCK_WEBHOOK_SIGNING_SECRET;
  if (!origin && !keyId && !secret) return null;
  if (!origin || !keyId || !secret) return null;
  try {
    const parsed = new URL(origin);
    const loopback =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]';
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      (parsed.protocol !== 'https:' && !loopback) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      parsed.pathname !== '/' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(keyId) ||
      secret.length < 32
    )
      return null;
    return { url: new URL(WEBHOOK_PATH, parsed).toString(), keyId, secret };
  } catch {
    return null;
  }
}

@Injectable()
export class MockPaymentDispatcher
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(MockPaymentDispatcher.name);
  private readonly config = loadConfig();
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;

  constructor(private readonly database: MockPaymentGatewayDatabase) {}

  onModuleInit(): void {
    if (!this.config || !this.database.pool) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    void this.tick();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async dispatchDueOnce(): Promise<number> {
    if (!this.config || !this.database.pool) return 0;
    let delivered = 0;
    for (let i = 0; i < CLAIM_LIMIT; i++) {
      const delivery = await this.claim(this.database.pool);
      if (!delivery) break;
      const status = await this.send(delivery);
      await this.finish(this.database.pool, delivery, status);
      if (status !== null && status >= 200 && status < 300) delivered++;
    }
    return delivered;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.dispatchDueOnce();
    } catch {
      this.logger.error('Mock provider outbox dispatch failed');
    } finally {
      this.running = false;
    }
  }

  private async claim(pool: Pool): Promise<Delivery | null> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<Delivery>(
        `WITH candidate AS (
           SELECT d.event_id
           FROM mock_payment.deliveries d
           WHERE d.state = 'PENDING'
             AND d.next_attempt_at <= clock_timestamp()
             AND (d.lease_until IS NULL OR d.lease_until <= clock_timestamp())
           ORDER BY d.next_attempt_at, d.event_id
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE mock_payment.deliveries d
         SET lease_token = $1,
             lease_until = clock_timestamp() + ($2 * interval '1 millisecond'),
             attempts = d.attempts + 1,
             updated_at = clock_timestamp()
         FROM candidate c
         JOIN mock_payment.events e ON e.id = c.event_id
         WHERE d.event_id = c.event_id
         RETURNING d.event_id, e.payload, e.traceparent, d.lease_token, d.attempts`,
        [randomUUID(), LEASE_MS],
      );
      await client.query('COMMIT');
      return result.rows[0] ?? null;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async send(delivery: Delivery): Promise<number | null> {
    const config = this.config!;
    const body = Buffer.from(delivery.payload, 'utf8');
    if (body.byteLength < 2 || body.byteLength > 65_536) return 400;
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u.exec(
      delivery.traceparent ?? '',
    );
    const parent = match
      ? {
          traceId: match[1]!,
          spanId: match[2]!,
          traceFlags: parseInt(match[3]!, 16),
          isRemote: true,
        }
      : null;
    const parentContext =
      parent && trace.isSpanContextValid(parent)
        ? trace.setSpanContext(ROOT_CONTEXT, parent)
        : ROOT_CONTEXT;
    return trace
      .getTracer('merchant-api')
      .startActiveSpan(
        'mock-payment.webhook.dispatch',
        { kind: SpanKind.PRODUCER },
        parentContext,
        async (span) => {
          const started = performance.now();
          try {
            const traceparent = activeTraceparent();
            const signature = createWebhookSignature(
              body,
              timestamp,
              config.secret,
            );
            const response = await fetch(config.url, {
              method: 'POST',
              redirect: 'manual',
              headers: {
                'content-type': 'application/json',
                'x-mock-key-id': config.keyId,
                'x-mock-timestamp': timestamp,
                'x-mock-signature': signature,
                ...(traceparent
                  ? {
                      traceparent,
                      'x-mock-trace-signature': createWebhookTraceSignature(
                        traceparent,
                        timestamp,
                        signature,
                        config.secret,
                      ),
                    }
                  : {}),
              },
              body,
              signal: AbortSignal.timeout(5_000),
            });
            try {
              recordPilotDiagnostic({
                source: 'provider',
                event:
                  response.status >= 200 && response.status < 300
                    ? 'provider.webhook.delivery_succeeded'
                    : 'provider.webhook.delivery_failed',
                eventId: delivery.event_id,
                attempt: delivery.attempts,
                statusCode: response.status,
                durationMs: Math.round(performance.now() - started),
              });
            } catch {
              // Diagnostics must not affect delivery.
            }
            return response.status;
          } catch {
            try {
              recordPilotDiagnostic({
                source: 'provider',
                event: 'provider.webhook.delivery_failed',
                eventId: delivery.event_id,
                attempt: delivery.attempts,
                durationMs: Math.round(performance.now() - started),
              });
            } catch {
              // Diagnostics must not affect delivery.
            }
            return null;
          } finally {
            span.end();
          }
        },
      );
  }

  private async finish(
    pool: Pool,
    delivery: Delivery,
    status: number | null,
  ): Promise<void> {
    const succeeded = status !== null && status >= 200 && status < 300;
    const permanent = status !== null && status >= 300 && status < 500;
    const retry = status === null || (status >= 500 && status <= 599);
    const state = succeeded
      ? 'DELIVERED'
      : permanent || !retry
        ? 'FAILED'
        : 'PENDING';
    const delay = retry ? deliveryRetryDelayMs(delivery.attempts) : 0;
    await pool.query(
      `UPDATE mock_payment.deliveries
       SET state = $3,
           next_attempt_at = CASE WHEN $4 THEN clock_timestamp() + ($5 * interval '1 millisecond') ELSE next_attempt_at END,
           lease_token = NULL,
           lease_until = NULL,
           last_status = $6,
           updated_at = clock_timestamp()
       WHERE event_id = $1 AND lease_token = $2 AND state = 'PENDING'`,
      [delivery.event_id, delivery.lease_token, state, retry, delay, status],
    );
  }
}
