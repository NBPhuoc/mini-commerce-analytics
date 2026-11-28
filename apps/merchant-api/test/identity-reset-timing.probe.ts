import 'reflect-metadata';
import { afterEach, expect, it, vi } from 'vitest';
import { IdentityAuthService } from '../src/modules/identity/identity-auth.service.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function service(pool: unknown, sendMail: () => Promise<void>) {
  vi.stubEnv('REDIS_URL', '');
  vi.stubEnv('SMTP_HOST', '');
  vi.stubEnv('STOREFRONT_ORIGIN', 'http://localhost:3000');
  const auth = new IdentityAuthService(pool as never);
  Reflect.set(auth, 'rateLimit', async () => {});
  Reflect.set(auth, 'mailer', { sendMail, close: () => {} });
  return auth;
}

async function compareWhileBlocked(
  known: IdentityAuthService,
  unknown: IdentityAuthService,
  entered: Promise<void>,
  release: () => void,
) {
  let knownDone = false;
  let unknownDone = false;
  const knownRequest = known
    .requestPasswordReset({ email: 'person@example.test' }, '127.0.0.1')
    .finally(() => {
      knownDone = true;
    });
  const unknownRequest = unknown
    .requestPasswordReset({ email: 'missing@example.test' }, '127.0.0.1')
    .finally(() => {
      unknownDone = true;
    });
  try {
    await entered;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect({ knownDone, unknownDone }).toEqual({
      knownDone: unknownDone,
      unknownDone,
    });
  } finally {
    release();
    await Promise.allSettled([knownRequest, unknownRequest]);
  }
}

it('does not reveal account existence while the account-specific pool connect is blocked', async () => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const unknown = service(
    { query: async () => ({ rows: [] }) },
    async () => {},
  );
  const known = service(
    {
      query: async () => ({ rows: [{ id: 'synthetic' }] }),
      connect: async () => {
        entered.resolve();
        await gate.promise;
        throw new Error('synthetic pool exhaustion');
      },
    },
    async () => {},
  );
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await compareWhileBlocked(known, unknown, entered.promise, gate.resolve);
});

it('does not reveal account existence while account-specific SMTP is blocked', async () => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const client = {
    query: async (sql: string) => ({
      rows: sql.includes('SELECT id, email_normalized')
        ? [{ id: 'synthetic' }]
        : [],
    }),
    release: () => {},
  };
  const unknown = service(
    { query: async () => ({ rows: [] }) },
    async () => {},
  );
  const known = service(
    {
      query: async () => ({
        rows: [{ id: 'synthetic', email_normalized: 'person@example.test' }],
      }),
      connect: async () => client,
    },
    async () => {
      entered.resolve();
      await gate.promise;
    },
  );
  await compareWhileBlocked(known, unknown, entered.promise, gate.resolve);
});
