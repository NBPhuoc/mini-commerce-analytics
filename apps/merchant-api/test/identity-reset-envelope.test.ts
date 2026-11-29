import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  decryptResetToken,
  encryptResetToken,
  readResetDeliveryKey,
} from '../../../packages/identity-security/src/reset-delivery.js';

it('encrypts reset tokens with delivery, account, and expiry binding', () => {
  const key = randomBytes(32);
  const token = randomBytes(32).toString('base64url');
  const deliveryId = randomUUID();
  const accountId = randomUUID();
  const expiresAt = '2026-11-28T12:00:00.000000Z';
  const envelope = encryptResetToken(
    token,
    deliveryId,
    accountId,
    expiresAt,
    key,
  );

  expect(envelope.ciphertext.toString('utf8')).not.toContain(token);
  expect(
    decryptResetToken(envelope, deliveryId, accountId, expiresAt, key),
  ).toBe(token);
  expect(() =>
    decryptResetToken(envelope, deliveryId, accountId, expiresAt + 'x', key),
  ).toThrow();
  expect(() =>
    decryptResetToken(envelope, deliveryId, randomUUID(), expiresAt, key),
  ).toThrow();
});

it('rejects absent or malformed delivery keys', () => {
  expect(readResetDeliveryKey('')).toBeUndefined();
  expect(readResetDeliveryKey('not-hex')).toBeUndefined();
  expect(readResetDeliveryKey('aa'.repeat(31))).toBeUndefined();
  expect(readResetDeliveryKey('aa'.repeat(32))).toHaveLength(32);
});
