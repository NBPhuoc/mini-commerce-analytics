import { recordPilotDiagnostic } from '@mec/config';
import * as config from '@mec/config';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  JobsService,
  isLoopbackHttpUrl,
  notificationMessageId,
} from '../src/jobs.service.js';

vi.mock('@mec/config', async (importOriginal) => ({
  ...(await importOriginal<typeof config>()),
  recordPilotDiagnostic: vi.fn(),
}));

afterEach(() => vi.clearAllMocks());

describe('M4 worker destination and notification identity', () => {
  it.each([
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://[::1]:3000',
  ])('allows local internal API URL %s', (url) => {
    expect(isLoopbackHttpUrl(url)).toBe(true);
  });

  it.each([
    'https://localhost:3000',
    'http://merchant-api:3000',
    'http://127.0.0.1.evil.test:3000',
    'http://user:secret@127.0.0.1:3000',
    'not a URL',
  ])('rejects non-loopback or ambiguous API URL %s', (url) => {
    expect(isLoopbackHttpUrl(url)).toBe(false);
  });

  it('keeps the same Message-ID for retries of one notification identity', () => {
    expect(notificationMessageId('2aeb34d8-5a17-45ed-81c6-92acaea6766f')).toBe(
      '<2aeb34d8-5a17-45ed-81c6-92acaea6766f@mec.local>',
    );
  });
});

describe('notification diagnostics', () => {
  it.each(['completed', 'failed', 'exception'] as const)(
    'correlates the started and %s diagnostics to the persisted event',
    async (outcome) => {
      const eventId = '2aeb34d8-5a17-45ed-81c6-92acaea6766f';
      const service = Object.create(JobsService.prototype) as {
        pool: { query: Mock };
        processNotification: Mock;
        retryDelivery: Mock;
        processClaimedNotification: (event: object) => Promise<void>;
      };
      service.pool = { query: vi.fn().mockResolvedValue(undefined) };
      service.processNotification =
        outcome === 'exception'
          ? vi.fn().mockRejectedValue(new Error('delivery failed'))
          : vi.fn().mockResolvedValue(outcome === 'completed');
      service.retryDelivery = vi.fn().mockResolvedValue(undefined);

      await service.processClaimedNotification({
        event_id: eventId,
        lease_id: 'lease',
        attempt_count: 2,
      });

      expect(vi.mocked(recordPilotDiagnostic)).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ event: 'worker.job.started', eventId }),
      );
      expect(vi.mocked(recordPilotDiagnostic)).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          event:
            outcome === 'completed'
              ? 'worker.job.completed'
              : 'worker.job.failed',
          eventId,
        }),
      );
    },
  );
});
