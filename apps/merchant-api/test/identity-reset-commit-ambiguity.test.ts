import { randomBytes } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { IdentityAuthService } from '../src/modules/identity/identity-auth.service.js';

const originalDeliveryKey = process.env.MEC_RESET_DELIVERY_KEY;

afterEach(() => {
  if (originalDeliveryKey === undefined)
    delete process.env.MEC_RESET_DELIVERY_KEY;
  else process.env.MEC_RESET_DELIVERY_KEY = originalDeliveryKey;
  vi.restoreAllMocks();
});

it('acknowledges a commit with lost confirmation without retrying or logging reset material', async () => {
  process.env.MEC_RESET_DELIVERY_KEY = randomBytes(32).toString('hex');
  const accountId = '482d33a0-00e8-4803-a7fb-486c7db1a128';
  const committedBeforeConnectionLoss: string[] = [];
  const client = {
    query: vi.fn(async (statement: string) => {
      if (statement === 'COMMIT') {
        committedBeforeConnectionLoss.push(statement);
        throw new Error('commit acknowledgment lost');
      }
      if (statement.includes('SELECT id FROM merchant.accounts'))
        return { rows: [{ id: accountId }], rowCount: 1 };
      if (statement.includes('INSERT INTO merchant.reset_tokens'))
        return {
          rows: [{ expires_at_utc: '2026-11-28T12:00:00.000000Z' }],
          rowCount: 1,
        };
      return { rows: [], rowCount: 1 };
    }),
    release: vi.fn(),
  };
  const pool = { connect: vi.fn().mockResolvedValue(client) };
  const service = new IdentityAuthService(pool as never);
  const internals = service as unknown as {
    redis: {
      status: string;
      eval: () => Promise<number>;
      quit: () => Promise<string>;
    };
  };
  internals.redis = {
    status: 'ready',
    eval: async () => 1,
    quit: async () => 'OK',
  };
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

  const response = await service.requestPasswordReset(
    { email: 'customer@example.test' },
    '127.0.0.1',
  );

  expect(response).toEqual({
    message: 'Nếu tài khoản tồn tại, hướng dẫn đặt lại mật khẩu sẽ được gửi.',
  });
  expect(committedBeforeConnectionLoss).toEqual(['COMMIT']);
  expect(pool.connect).toHaveBeenCalledTimes(1);
  expect(
    client.query.mock.calls.filter(([statement]) => statement === 'COMMIT'),
  ).toHaveLength(1);
  expect(client.release).toHaveBeenCalledTimes(1);
  expect(errorLog).toHaveBeenCalledWith(
    JSON.stringify({ event: 'identity.reset_request_failed' }),
  );
  await service.onApplicationShutdown();
});
