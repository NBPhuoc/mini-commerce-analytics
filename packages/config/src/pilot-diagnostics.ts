import pg from 'pg';

export type PilotDiagnostic =
  | {
      source: 'application';
      event:
        | 'payment.outcome_unknown'
        | 'payment.capture_late'
        | 'payment.webhook_signature_rejected';
      orderId?: string;
      attemptId?: string;
      traceId?: string;
    }
  | {
      source: 'worker';
      event:
        'worker.job.started' | 'worker.job.completed' | 'worker.job.failed';
      job?: 'expiry' | 'reconciliation' | 'notification' | 'webhook_delivery';
      eventId?: string;
      attempt?: number;
      durationMs?: number;
      statusCode?: number;
    }
  | {
      source: 'provider';
      event:
        | 'provider.webhook.delivery_succeeded'
        | 'provider.webhook.delivery_failed';
      eventId?: string;
      attempt?: number;
      durationMs?: number;
      statusCode?: number;
    };

const MAX_PENDING = 100;
const TIMEOUT_MS = 3_000;
const WARNING_INTERVAL_MS = 60_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const traceId = /^[0-9a-f]{32}$/u;
const events: Record<string, readonly string[]> = {
  application: [
    'payment.outcome_unknown',
    'payment.capture_late',
    'payment.webhook_signature_rejected',
  ],
  worker: ['worker.job.started', 'worker.job.completed', 'worker.job.failed'],
  provider: [
    'provider.webhook.delivery_succeeded',
    'provider.webhook.delivery_failed',
  ],
};
const jobs = ['expiry', 'reconciliation', 'notification', 'webhook_delivery'];

type StoredDiagnostic = {
  source: string;
  event: string;
  fields: Record<string, string | number>;
};

let pool: pg.Pool | undefined;
let pending: StoredDiagnostic[] = [];
let draining = false;
let closing = false;
let lastWarning = 0;
let droppedRecords = 0;

/** Number of selected diagnostics dropped or left unconfirmed in this process. */
export function getDroppedPilotDiagnosticsCount(): number {
  return droppedRecords;
}

function reportDroppedDiagnostics(count = 1): void {
  droppedRecords += count;
  warn();
}

function warn(): void {
  const now = Date.now();
  if (now - lastWarning < WARNING_INTERVAL_MS) return;
  lastWarning = now;
  try {
    console.warn(
      `Pilot diagnostics unavailable; dropped or unconfirmed records since process start: ${droppedRecords}`,
    );
  } catch {
    // Logging is best effort and must not affect business operations.
  }
}

function sanitize(input: PilotDiagnostic): StoredDiagnostic | undefined {
  if (
    !input ||
    typeof input !== 'object' ||
    !Object.hasOwn(events, input.source) ||
    !events[input.source]?.includes(input.event)
  )
    return undefined;
  const fields: Record<string, string | number> = {};
  if (input.source === 'application') {
    if (typeof input.orderId === 'string' && uuid.test(input.orderId))
      fields.orderId = input.orderId;
    if (typeof input.attemptId === 'string' && uuid.test(input.attemptId))
      fields.attemptId = input.attemptId;
    if (typeof input.traceId === 'string' && traceId.test(input.traceId))
      fields.traceId = input.traceId;
  } else {
    if (typeof input.eventId === 'string' && uuid.test(input.eventId))
      fields.eventId = input.eventId;
    if (input.source === 'worker' && input.job && jobs.includes(input.job))
      fields.job = input.job;
    for (const key of ['attempt', 'durationMs', 'statusCode'] as const) {
      const value = input[key];
      const minimum = key === 'statusCode' ? 100 : 0;
      const maximum =
        key === 'statusCode'
          ? 599
          : key === 'attempt'
            ? 9_999_999_999
            : Number.MAX_SAFE_INTEGER;
      if (
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= minimum &&
        value <= maximum
      )
        fields[key] = value;
    }
  }
  return { source: input.source, event: input.event, fields };
}

function getPool(url: string): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: url,
      max: 1,
      connectionTimeoutMillis: TIMEOUT_MS,
      query_timeout: TIMEOUT_MS,
      statement_timeout: TIMEOUT_MS,
      idleTimeoutMillis: 10_000,
      allowExitOnIdle: true,
    });
    pool.on('error', warn);
  }
  return pool;
}

async function drain(url: string): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (!closing && pending.length > 0) {
      const item = pending.shift();
      if (!item) continue;
      try {
        await getPool(url).query(
          'INSERT INTO merchant.pilot_diagnostics (source, event, fields) VALUES ($1, $2, $3::jsonb)',
          [item.source, item.event, JSON.stringify(item.fields)],
        );
      } catch {
        reportDroppedDiagnostics();
      }
    }
  } finally {
    draining = false;
  }
}

/** Queue a bounded, allowlisted diagnostic without waiting on PostgreSQL. */
export function recordPilotDiagnostic(input: PilotDiagnostic): void {
  if (process.env.MEC_PILOT_DIAGNOSTICS_ENABLED !== '1') return;
  try {
    const url = process.env.MERCHANT_DATABASE_URL;
    const item = sanitize(input);
    if (!item) {
      warn();
      return;
    }
    if (!url || closing || pending.length >= MAX_PENDING) {
      reportDroppedDiagnostics();
      return;
    }
    pending.push(item);
    void drain(url);
  } catch {
    reportDroppedDiagnostics();
  }
}

/** Release the sink on application shutdown; queued records are best effort. */
export async function closePilotDiagnostics(): Promise<void> {
  closing = true;
  if (pending.length > 0) {
    reportDroppedDiagnostics(pending.length);
    pending = [];
  }
  const current = pool;
  pool = undefined;
  if (current) {
    try {
      await current.end();
    } catch {
      warn();
    }
  }
}

/** Allow a new application lifecycle to use the sink after shutdown. */
export function startPilotDiagnostics(): void {
  closing = false;
}

/** Execute one bounded retention batch using the runtime database role. */
export async function purgePilotDiagnostics(
  databaseUrl: string,
): Promise<{ deleted: number; remaining: boolean }> {
  let client: pg.Client | undefined;
  try {
    client = new pg.Client({
      connectionString: databaseUrl,
      connectionTimeoutMillis: TIMEOUT_MS,
      query_timeout: TIMEOUT_MS,
      statement_timeout: TIMEOUT_MS,
    });
    await client.connect();
    const result = await client.query<{ deleted: number }>(
      'SELECT merchant.purge_pilot_diagnostics() AS deleted',
    );
    const deleted = result.rows[0]?.deleted;
    if (
      deleted === undefined ||
      !Number.isInteger(deleted) ||
      deleted < 0 ||
      deleted > 1000
    )
      throw new Error('Invalid diagnostics purge result');
    const backlog = await client.query<{ remaining: boolean }>(
      'SELECT merchant.pilot_diagnostics_has_expired() AS remaining',
    );
    const remaining = backlog.rows[0]?.remaining;
    if (typeof remaining !== 'boolean')
      throw new Error('Invalid diagnostics backlog result');
    return { deleted, remaining };
  } catch {
    throw new Error('Pilot diagnostics purge failed');
  } finally {
    await client?.end().catch(() => {});
  }
}
