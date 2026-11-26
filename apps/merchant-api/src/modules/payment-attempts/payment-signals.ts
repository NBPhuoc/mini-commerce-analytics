import { isSpanContextValid, trace } from '@opentelemetry/api';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Emit only allowlisted identifiers, never provider data or errors. */
export function paymentSignal(
  event: 'payment.outcome_unknown' | 'payment.capture_late',
  orderId: string,
  attemptId: string,
): void {
  const span = trace.getActiveSpan()?.spanContext();
  const fields = {
    event,
    ...(uuid.test(orderId) ? { orderId } : {}),
    ...(uuid.test(attemptId) ? { attemptId } : {}),
    ...(span && isSpanContextValid(span) ? { traceId: span.traceId } : {}),
  };
  // Logging must not change a committed payment outcome.
  try {
    console.warn(JSON.stringify(fields));
  } catch {
    // The business transition is already committed.
  }
}
