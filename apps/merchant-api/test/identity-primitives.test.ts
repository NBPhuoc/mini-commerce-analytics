import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import {
  hashPassword,
  matchesPassword,
} from '../src/modules/identity/identity-password.js';
import {
  readAccessToken,
  signAccessToken,
  signSessionCsrf,
} from '../src/modules/identity/identity-token.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it('issues session-scoped tokens and rejects a corrupt signature or expiry', () => {
  vi.stubEnv('JWT_SECRET', randomBytes(32).toString('hex'));
  vi.stubEnv('JWT_ISSUER', 'identity-test');
  vi.stubEnv('JWT_AUDIENCE', 'merchant-api');
  vi.useFakeTimers();
  const accountId = randomUUID();
  const sessionId = randomUUID();
  const token = signAccessToken(accountId, sessionId);
  expect(readAccessToken('Bearer ' + token)).toEqual({ accountId, sessionId });
  expect(() => readAccessToken('Bearer ' + token + 'A')).toThrow();
  expect(signSessionCsrf(randomUUID())).not.toBe(signSessionCsrf(sessionId));
  vi.advanceTimersByTime(900_000);
  expect(() => readAccessToken('Bearer ' + token)).toThrow();
});

it('verifies a salted Argon2id hash while preserving password whitespace', async () => {
  const password = '  fixture words  ';
  const first = await hashPassword(password);
  expect(first).toMatch(/^\$argon2id\$/u);
  expect(await hashPassword(password)).not.toBe(first);
  expect(await matchesPassword(password, first)).toBe(true);
  expect(await matchesPassword(password.trim(), first)).toBe(false);
});
