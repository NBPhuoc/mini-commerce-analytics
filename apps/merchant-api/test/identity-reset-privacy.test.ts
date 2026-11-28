import 'reflect-metadata';
import { afterEach, expect, it, vi } from 'vitest';
import { IdentityAuthService } from '../src/modules/identity/identity-auth.service.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function service(pool: unknown) {
  vi.stubEnv('REDIS_URL', '');
  vi.stubEnv('SMTP_HOST', '');
  const auth = new IdentityAuthService(pool as never);
  Reflect.set(auth, 'rateLimit', async () => {});
  const mailer = { sendMail: vi.fn(), close: vi.fn() };
  Reflect.set(auth, 'mailer', mailer);
  return { auth, mailer };
}

it('keeps reset acknowledgment generic when an existing-account transaction fails', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const secret = 'private-email-token-canary';
  const client = {
    query: vi.fn(async (sql: string) => {
      if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rows: [] };
      throw new Error(secret);
    }),
    release: vi.fn(),
  };
  const unknown = service({ query: vi.fn(async () => ({ rows: [] })) });
  const known = service({
    query: vi.fn(async () => ({
      rows: [{ id: 'synthetic', email_normalized: 'person@example.test' }],
    })),
    connect: vi.fn(async () => client),
  });
  const expected = await unknown.auth.requestPasswordReset(
    { email: 'missing@example.test' },
    '127.0.0.1',
  );
  await expect(
    known.auth.requestPasswordReset(
      { email: 'person@example.test' },
      '127.0.0.1',
    ),
  ).resolves.toEqual(expected);
  expect(client.query).toHaveBeenCalledWith('ROLLBACK');
  expect(client.release).toHaveBeenCalledOnce();
  expect(known.mailer.sendMail).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledOnce();
  expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
  expect(JSON.stringify(log.mock.calls)).not.toContain('person@example.test');
});

it('keeps reset acknowledgment generic when connecting after account lookup fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const unknown = service({ query: vi.fn(async () => ({ rows: [] })) });
  const known = service({
    query: vi.fn(async () => ({ rows: [{ id: 'synthetic' }] })),
    connect: vi.fn(async () => {
      throw new Error('connection canary');
    }),
  });
  const expected = await unknown.auth.requestPasswordReset(
    { email: 'missing@example.test' },
    '127.0.0.1',
  );
  await expect(
    known.auth.requestPasswordReset(
      { email: 'person@example.test' },
      '127.0.0.1',
    ),
  ).resolves.toEqual(expected);
  expect(known.mailer.sendMail).not.toHaveBeenCalled();
});

it('does not send a reset email when transaction commit fails', async () => {
  vi.stubEnv('STOREFRONT_ORIGIN', 'http://localhost:3000');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const client = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('SELECT id, email_normalized'))
        return { rows: [{ id: 'synthetic' }] };
      if (sql === 'COMMIT') throw new Error('synthetic commit failure');
      return { rows: [] };
    }),
    release: vi.fn(),
  };
  const known = service({
    query: vi.fn(async () => ({
      rows: [{ id: 'synthetic', email_normalized: 'person@example.test' }],
    })),
    connect: vi.fn(async () => client),
  });
  await expect(
    known.auth.requestPasswordReset(
      { email: 'person@example.test' },
      '127.0.0.1',
    ),
  ).resolves.toEqual({ message: expect.any(String) });
  expect(client.query).toHaveBeenCalledWith('ROLLBACK');
  expect(client.release).toHaveBeenCalledOnce();
  expect(known.mailer.sendMail).not.toHaveBeenCalled();
});

it('does not expose account existence when the safe failure log throws', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {
    throw new Error('synthetic log failure');
  });
  const known = service({
    query: vi.fn(async () => ({ rows: [{ id: 'synthetic' }] })),
    connect: vi.fn(async () => {
      throw new Error('synthetic connection failure');
    }),
  });
  await expect(
    known.auth.requestPasswordReset(
      { email: 'person@example.test' },
      '127.0.0.1',
    ),
  ).resolves.toEqual({ message: expect.any(String) });
});

it('discards the database client when rollback fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const client = {
    query: vi.fn(async (sql: string) => {
      if (sql === 'BEGIN') return { rows: [] };
      throw new Error('synthetic database failure');
    }),
    release: vi.fn(),
  };
  const known = service({
    query: vi.fn(async () => ({ rows: [{ id: 'synthetic' }] })),
    connect: vi.fn(async () => client),
  });
  await expect(
    known.auth.requestPasswordReset(
      { email: 'person@example.test' },
      '127.0.0.1',
    ),
  ).resolves.toEqual({ message: expect.any(String) });
  expect(client.query).toHaveBeenCalledWith('ROLLBACK');
  expect(client.release).toHaveBeenCalledWith(true);
  expect(known.mailer.sendMail).not.toHaveBeenCalled();
});
