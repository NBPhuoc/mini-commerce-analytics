import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockQuery = vi.hoisted(() => vi.fn());

vi.mock('pg', () => ({
  default: {
    Pool: vi.fn(function () {
      return {
        on: vi.fn(),
        query: mockQuery,
        end: vi.fn(),
      };
    }),
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  mockQuery.mockReset();
});

describe('pilot diagnostic loss reporting', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('MEC_PILOT_DIAGNOSTICS_ENABLED', '1');
    vi.stubEnv('MERCHANT_DATABASE_URL', 'postgres://synthetic');
  });

  it('reports the cumulative number dropped when the bounded queue overflows', async () => {
    mockQuery.mockImplementationOnce(() => new Promise(() => {}));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { recordPilotDiagnostic } =
      await import('../src/pilot-diagnostics.js');
    const input = {
      source: 'application',
      event: 'payment.outcome_unknown',
    } as const;

    recordPilotDiagnostic(input);
    for (let index = 0; index < 101; index += 1) recordPilotDiagnostic(input);

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'Pilot diagnostics unavailable; dropped or unconfirmed records since process start: 1',
    );
  });

  it('counts a diagnostic whose database insert fails', async () => {
    mockQuery.mockRejectedValueOnce(new Error('database secret'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { getDroppedPilotDiagnosticsCount, recordPilotDiagnostic } =
      await import('../src/pilot-diagnostics.js');
    recordPilotDiagnostic({
      source: 'application',
      event: 'payment.outcome_unknown',
    });

    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        'Pilot diagnostics unavailable; dropped or unconfirmed records since process start: 1',
      ),
    );
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('database secret'),
    );
    expect(getDroppedPilotDiagnosticsCount()).toBe(1);
  });

  it('does not reinsert queued records reported as dropped at shutdown', async () => {
    const { promise: firstInsert, resolve: releaseInsert } =
      Promise.withResolvers<void>();
    mockQuery.mockImplementationOnce(() => firstInsert);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {
      closePilotDiagnostics,
      recordPilotDiagnostic,
      startPilotDiagnostics,
    } = await import('../src/pilot-diagnostics.js');

    recordPilotDiagnostic({
      source: 'application',
      event: 'payment.outcome_unknown',
    });
    recordPilotDiagnostic({
      source: 'application',
      event: 'payment.capture_late',
    });
    await closePilotDiagnostics();
    expect(warn).toHaveBeenCalledWith(
      'Pilot diagnostics unavailable; dropped or unconfirmed records since process start: 1',
    );

    releaseInsert();
    await vi.waitFor(() => expect(mockQuery).toHaveBeenCalledTimes(1));
    mockQuery.mockResolvedValue(undefined);
    startPilotDiagnostics();
    recordPilotDiagnostic({
      source: 'application',
      event: 'payment.outcome_unknown',
    });
    await vi.waitFor(() => expect(mockQuery).toHaveBeenCalledTimes(2));
    expect(mockQuery.mock.calls[1]?.[1]).toEqual([
      'application',
      'payment.outcome_unknown',
      '{}',
    ]);
    await closePilotDiagnostics();
  });
});
