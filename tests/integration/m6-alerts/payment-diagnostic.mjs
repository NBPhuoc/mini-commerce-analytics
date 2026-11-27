import { inspectLogs } from './signals.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const statuses = new Set([
  'CREATED',
  'PENDING',
  'VERIFYING',
  'SUCCEEDED',
  'CAPTURE_MISMATCH',
  'FAILED',
  'CANCELLED',
  'EXPIRED',
]);

async function health(origin, path, fetcher) {
  try {
    const response = await fetcher(new URL(path, origin), {
      redirect: 'manual',
      signal: AbortSignal.timeout(3000),
    });
    await response.body?.cancel();
    return response.ok ? 'responded-2xx' : 'responded-non-2xx';
  } catch {
    return 'unavailable';
  }
}

// A point-in-time read, not proof that an in-flight request cannot commit later.
export async function paymentDiagnostic({
  shop,
  api,
  orderId,
  key,
  sql,
  logs,
  secrets,
  fetcher = fetch,
}) {
  const [storefront, merchantApi] = await Promise.all([
    health(shop, '/', fetcher),
    health(api, '/health/live', fetcher),
  ]);
  let attempt = 'unavailable';
  let alert = 'not-checked';
  let attemptId;
  if (uuid.test(orderId) && uuid.test(key)) {
    try {
      const raw = sql(
        `SET statement_timeout = '3s'; SELECT a.id::text || ':' || a.status FROM merchant.operation_keys k JOIN merchant.payment_attempts a ON a.id=k.result_ref JOIN merchant.payment_obligations p ON p.id=a.obligation_id WHERE k.action='payment.startOwn' AND k.key='${key}' AND k.outcome='SUCCESS' AND p.order_id='${orderId}';`,
      );
      if (raw === '') attempt = 'not-observed';
      else {
        const [id, status, extra] = raw.split(':');
        if (
          uuid.test(id ?? '') &&
          statuses.has(status) &&
          extra === undefined
        ) {
          attemptId = id;
          attempt = status;
        }
      }
    } catch {
      attempt = 'unavailable';
    }
  }
  if (attemptId) {
    try {
      alert = inspectLogs(
        logs('merchant-api'),
        {
          event: 'payment.outcome_unknown',
          orderId,
          attemptId,
        },
        secrets,
      )
        ? 'matched'
        : 'not-observed';
    } catch {
      alert = 'unavailable';
    }
  }
  return `M6_ALERT_PAYMENT_DIAGNOSTIC ${JSON.stringify({ storefront, merchantApi, attempt, alert, ...(attemptId ? { orderId, attemptId } : {}) })}`;
}
