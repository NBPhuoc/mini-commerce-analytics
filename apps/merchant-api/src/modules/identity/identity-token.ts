import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { unauthorized, unavailable } from './identity-error.js';

export const accessLifetimeSeconds = 900;

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const base64urlPattern = /^[A-Za-z0-9_-]+$/u;
const header = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url');

function tokenSettings() {
  const { JWT_SECRET, JWT_ISSUER, JWT_AUDIENCE } = process.env;
  if (
    !JWT_SECRET ||
    !/^[a-f0-9]{64,128}$/iu.test(JWT_SECRET) ||
    JWT_SECRET.length % 2 !== 0 ||
    !JWT_ISSUER ||
    !JWT_AUDIENCE
  )
    throw unavailable();
  return {
    key: Buffer.from(JWT_SECRET, 'hex'),
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  };
}

export function signAccessToken(accountId: string, sessionId: string): string {
  const { key, issuer, audience } = tokenSettings();
  const now = Math.floor(Date.now() / 1000);
  const claims = Buffer.from(
    JSON.stringify({
      iss: issuer,
      aud: audience,
      sub: accountId,
      sid: sessionId,
      jti: randomUUID(),
      iat: now,
      exp: now + accessLifetimeSeconds,
    }),
  ).toString('base64url');
  const message = [header, claims].join('.');
  const signature = createHmac('sha256', key)
    .update(message)
    .digest('base64url');
  return [message, signature].join('.');
}

export function readAccessToken(authorization: string | undefined): {
  accountId: string;
  sessionId: string;
} {
  const { key, issuer, audience } = tokenSettings();
  if (!authorization?.startsWith('Bearer ') || authorization.length > 4096)
    throw unauthorized();
  const parts = authorization.slice(7).split('.');
  const [tokenHeader, encoded, signature] = parts;
  if (
    parts.length !== 3 ||
    tokenHeader !== header ||
    !encoded ||
    !signature ||
    !base64urlPattern.test(encoded) ||
    !base64urlPattern.test(signature)
  )
    throw unauthorized();
  const expected = createHmac('sha256', key)
    .update([header, encoded].join('.'))
    .digest();
  const supplied = Buffer.from(signature, 'base64url');
  if (
    supplied.length !== expected.length ||
    supplied.toString('base64url') !== signature ||
    !timingSafeEqual(supplied, expected)
  )
    throw unauthorized();
  const payload = Buffer.from(encoded, 'base64url');
  if (payload.toString('base64url') !== encoded) throw unauthorized();
  let value: unknown;
  try {
    value = JSON.parse(payload.toString('utf8'));
  } catch {
    throw unauthorized();
  }
  if (typeof value !== 'object' || value === null) throw unauthorized();
  const { sub, sid, jti, iss, aud, iat, exp } = value as Record<
    string,
    unknown
  >;
  const now = Math.floor(Date.now() / 1000);
  if (
    iss !== issuer ||
    aud !== audience ||
    typeof sub !== 'string' ||
    !uuidPattern.test(sub) ||
    typeof sid !== 'string' ||
    !uuidPattern.test(sid) ||
    typeof jti !== 'string' ||
    !uuidPattern.test(jti) ||
    typeof iat !== 'number' ||
    !Number.isSafeInteger(iat) ||
    iat > now ||
    typeof exp !== 'number' ||
    exp !== iat + accessLifetimeSeconds ||
    exp <= now
  )
    throw unauthorized();
  return { accountId: sub, sessionId: sid };
}

export function signSessionCsrf(sessionId: string): string {
  return createHmac('sha256', tokenSettings().key)
    .update(['csrf', sessionId].join(':'))
    .digest('base64url');
}
