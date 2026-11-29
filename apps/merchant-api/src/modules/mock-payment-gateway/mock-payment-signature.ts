import { createHmac, timingSafeEqual } from 'node:crypto';

export type WebhookVerificationKey = ReadonlyMap<string, string | Buffer>;

export function createWebhookSignature(
  rawBody: Uint8Array,
  timestamp: string,
  secret: string | Buffer,
): string {
  const digest = createHmac('sha256', secret)
    .update(timestamp, 'ascii')
    .update('.')
    .update(rawBody)
    .digest('hex');
  return `v1=${digest}`;
}

// Domain separation preserves the independent webhook signature.
export function createWebhookTraceSignature(
  traceparent: string,
  timestamp: string,
  signature: string,
  secret: string | Buffer,
): string {
  return createHmac('sha256', secret)
    .update('mock-webhook-trace-v1\n', 'ascii')
    .update(timestamp, 'ascii')
    .update('\n')
    .update(signature, 'ascii')
    .update('\n')
    .update(traceparent, 'ascii')
    .digest('hex');
}

export function verifyWebhookTraceSignature(
  traceparent: string,
  timestamp: string,
  signature: string,
  traceSignature: string,
  secret: string | Buffer | undefined,
): boolean {
  if (!secret || !/^[0-9a-f]{64}$/u.test(traceSignature)) return false;
  const expected = Buffer.from(
    createWebhookTraceSignature(traceparent, timestamp, signature, secret),
    'hex',
  );
  return timingSafeEqual(Buffer.from(traceSignature, 'hex'), expected);
}

export function verifyWebhookSignature(input: {
  rawBody: Uint8Array;
  timestamp: string;
  keyId: string;
  signature: string;
  keys: WebhookVerificationKey;
  nowSeconds?: number;
  maxSkewSeconds?: number;
}): boolean {
  const {
    rawBody,
    timestamp,
    keyId,
    signature,
    keys,
    nowSeconds = Math.floor(Date.now() / 1000),
    maxSkewSeconds = 300,
  } = input;
  if (rawBody.byteLength > 65_536 || !/^(0|[1-9][0-9]{0,11})$/u.test(timestamp))
    return false;
  const seconds = Number(timestamp);
  if (
    !Number.isSafeInteger(seconds) ||
    !Number.isSafeInteger(nowSeconds) ||
    !Number.isSafeInteger(maxSkewSeconds) ||
    maxSkewSeconds < 0 ||
    Math.abs(nowSeconds - seconds) > maxSkewSeconds
  )
    return false;
  const secret = keys.get(keyId);
  if (!secret || !/^v1=[0-9a-f]{64}$/u.test(signature)) return false;
  const expected = Buffer.from(
    createWebhookSignature(rawBody, timestamp, secret).slice(3),
    'hex',
  );
  const actual = Buffer.from(signature.slice(3), 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
