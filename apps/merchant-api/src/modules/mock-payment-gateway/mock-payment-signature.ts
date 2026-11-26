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
