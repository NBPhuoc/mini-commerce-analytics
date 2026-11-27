import { recordPilotDiagnostic } from '@mec/config';
import { isSpanContextValid, trace } from '@opentelemetry/api';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Emit only allowlisted identifiers, never provider data or errors. */
export function paymentSignal(
  event:
    | 'payment.outcome_unknown'
    | 'payment.capture_late'
    | 'payment.webhook_signature_rejected',
  orderId?: string,
  attemptId?: string,
): void {
  const span = trace.getActiveSpan()?.spanContext();
  const fields = {
    event,
    ...(orderId && uuid.test(orderId) ? { orderId } : {}),
    ...(attemptId && uuid.test(attemptId) ? { attemptId } : {}),
    ...(span && isSpanContextValid(span) ? { traceId: span.traceId } : {}),
  };
  try {
    recordPilotDiagnostic({ source: 'application', ...fields });
  } catch {
    // Diagnostics must not change the request outcome.
  }
  // Logging must not change the request outcome.
  try {
    console.warn(JSON.stringify({ event }));
  } catch {
    // Best-effort diagnostics.
  }
}
