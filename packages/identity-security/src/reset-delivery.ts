import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';

export const resetDeliveryKeyId = 'local-v1';

export interface ResetEnvelope {
  ciphertext: Buffer;
  nonce: Buffer;
  authTag: Buffer;
}

export function readResetDeliveryKey(value = process.env.MEC_RESET_DELIVERY_KEY): Buffer | undefined {
  return value && /^[0-9a-f]{64}$/iu.test(value)
    ? Buffer.from(value, 'hex')
    : undefined;
}

function associatedData(
  deliveryId: string,
  accountId: string,
  expiresAtUtc: string,
): Buffer {
  return Buffer.from(
    `mec:password-reset:v1:${deliveryId}:${accountId}:${expiresAtUtc}`,
    'utf8',
  );
}

export function encryptResetToken(
  rawToken: string,
  deliveryId: string,
  accountId: string,
  expiresAtUtc: string,
  key: Buffer,
): ResetEnvelope {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(associatedData(deliveryId, accountId, expiresAtUtc));
  const ciphertext = Buffer.concat([
    cipher.update(rawToken, 'utf8'),
    cipher.final(),
  ]);
  return { ciphertext, nonce, authTag: cipher.getAuthTag() };
}

export function decryptResetToken(
  envelope: ResetEnvelope,
  deliveryId: string,
  accountId: string,
  expiresAtUtc: string,
  key: Buffer,
): string {
  const decipher = createDecipheriv('aes-256-gcm', key, envelope.nonce);
  decipher.setAAD(associatedData(deliveryId, accountId, expiresAtUtc));
  decipher.setAuthTag(envelope.authTag);
  const token = Buffer.concat([
    decipher.update(envelope.ciphertext),
    decipher.final(),
  ]).toString('utf8');
  if (!/^[A-Za-z0-9_-]{43}$/u.test(token))
    throw new Error('invalid reset delivery envelope');
  return token;
}
