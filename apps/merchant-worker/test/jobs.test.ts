import {
  getDroppedPilotDiagnosticsCount,
  purgePilotDiagnostics,
  recordPilotDiagnostic,
} from '@mec/config';
import * as config from '@mec/config';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  JobsService,
  isLoopbackHttpUrl,
  notificationMessageId,
} from '../src/jobs.service.js';
import { HealthController } from '../src/health.controller.js';
import type { HealthService } from '../src/health.service.js';

vi.mock('@mec/config', async (importOriginal) => ({
  ...(await importOriginal<typeof config>()),
  getDroppedPilotDiagnosticsCount: vi.fn(() => 0),
  purgePilotDiagnostics: vi.fn(),
  recordPilotDiagnostic: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.mocked(getDroppedPilotDiagnosticsCount).mockReturnValue(0);
});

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

describe('pilot diagnostics monitoring', () => {
  it('exposes failed, backlogged, stale and recovered purge state independently of readiness', async () => {
    vi.stubEnv('MEC_PILOT_DIAGNOSTICS_PURGE', '1');
    vi.stubEnv('MERCHANT_DATABASE_URL', '');
    const service = new JobsService();
    const controller = new HealthController({} as HealthService, service);
    vi.stubEnv('MERCHANT_DATABASE_URL', 'postgres://private');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const purge = vi.mocked(purgePilotDiagnostics);
    const internal = service as unknown as {
      runDiagnosticsPurge: () => Promise<void>;
    };
    const run = () => internal.runDiagnosticsPurge();
    expect(() => controller.diagnostics()).toThrow();
    purge.mockResolvedValueOnce({ deleted: 0, remaining: false });
    await run();
    expect(controller.diagnostics()).toEqual({ status: 'ok' });
    vi.mocked(getDroppedPilotDiagnosticsCount).mockReturnValue(1);
    expect(() => controller.diagnostics()).toThrow();
    expect(controller.diagnosticsRetention()).toEqual({ status: 'ok' });
    vi.mocked(getDroppedPilotDiagnosticsCount).mockReturnValue(0);
    expect(controller.diagnostics()).toEqual({ status: 'ok' });
    purge.mockRejectedValueOnce(new Error('secret'));
    await run();
    expect(() => controller.diagnostics()).toThrow();
    purge.mockResolvedValueOnce({ deleted: 0, remaining: true });
    await run();
    expect(() => controller.diagnostics()).toThrow();
    purge.mockResolvedValueOnce({ deleted: 0, remaining: false });
    await run();
    expect(controller.diagnostics()).toEqual({ status: 'ok' });
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 7_200_000);
    expect(() => controller.diagnostics()).toThrow();
    await service.onApplicationShutdown();
  });

  it.each([
    [
      'empty',
      [{ deleted: 0, remaining: false }],
      'Pilot diagnostics purge completed; no expired rows observed',
    ],
    [
      'locked backlog',
      [{ deleted: 0, remaining: true }],
      'Pilot diagnostics purge completed; retention backlog remains',
    ],
    [
      'batch limit backlog',
      Array(100).fill({ deleted: 1000, remaining: true }),
      'Pilot diagnostics purge completed; retention backlog remains',
    ],
    [
      'batch limit cleared',
      Array(100).fill({ deleted: 1000, remaining: false }),
      'Pilot diagnostics purge completed; no expired rows observed',
    ],
  ])('reports %s without database details', async (_name, batches, message) => {
    vi.stubEnv('MERCHANT_DATABASE_URL', 'postgres://private');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const purge = vi.mocked(purgePilotDiagnostics);
    for (const result of batches) purge.mockResolvedValueOnce(result);
    const service = Object.create(JobsService.prototype) as {
      runDiagnosticsPurge: () => Promise<void>;
    };
    await service.runDiagnosticsPurge();
    expect(warn).toHaveBeenCalledExactlyOnceWith(message);
  });

  it('reports purge failure without exposing the error', async () => {
    vi.stubEnv('MERCHANT_DATABASE_URL', 'postgres://private');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(purgePilotDiagnostics).mockRejectedValueOnce(new Error('secret'));
    const service = Object.create(JobsService.prototype) as {
      runDiagnosticsPurge: () => Promise<void>;
    };
    await service.runDiagnosticsPurge();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'Pilot diagnostics purge failed',
    );
  });

  it('reports a skipped tick while a purge is still running', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const service = Object.create(JobsService.prototype) as {
      diagnosticsPurge: Promise<void>;
      startDiagnosticsPurge: () => void;
    };
    service.diagnosticsPurge = Promise.resolve();
    service.startDiagnosticsPurge();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'Pilot diagnostics purge still running; tick skipped',
    );
  });
});
