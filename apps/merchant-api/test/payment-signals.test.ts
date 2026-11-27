import { recordPilotDiagnostic } from '@mec/config';
import * as config from '@mec/config';
import { trace, TraceFlags, type Span } from '@opentelemetry/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { paymentSignal } from '../src/modules/payment-attempts/payment-signals.js';

vi.mock('@mec/config', async (importOriginal) => ({
  ...(await importOriginal<typeof config>()),
  recordPilotDiagnostic: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('payment operational signals', () => {
  it('correlates safe identifiers with the active trace without provider data', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue({
      spanContext: () => ({
        traceId: '12345678901234567890123456789012',
        spanId: '1234567890123456',
        traceFlags: TraceFlags.SAMPLED,
      }),
    } as Span);
    paymentSignal(
      'payment.capture_late',
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    );
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.parse(warn.mock.calls[0][0] as string)).toEqual({
      event: 'payment.capture_late',
      orderId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      attemptId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      traceId: '12345678901234567890123456789012',
    });
    expect(recordPilotDiagnostic).toHaveBeenCalledWith({
      source: 'application',
      event: 'payment.capture_late',
      orderId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      attemptId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      traceId: '12345678901234567890123456789012',
    });
  });

  it('preserves validated stderr correlation when the selected sink fails', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(recordPilotDiagnostic).mockImplementationOnce(() => {
      throw new Error('private');
    });
    paymentSignal(
      'payment.outcome_unknown',
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    );
    expect(JSON.parse(warn.mock.calls[0][0] as string)).toEqual({
      event: 'payment.outcome_unknown',
      orderId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    });
  });

  it('omits unsafe identifiers and invalid trace contexts', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue({
      spanContext: () => ({
        traceId: '00000000000000000000000000000000',
        spanId: '0000000000000000',
        traceFlags: TraceFlags.NONE,
      }),
    } as Span);
    paymentSignal('payment.outcome_unknown', 'https://secret', 'private token');
    expect(JSON.parse(warn.mock.calls[0][0] as string)).toEqual({
      event: 'payment.outcome_unknown',
    });
    expect(recordPilotDiagnostic).toHaveBeenCalledWith({
      source: 'application',
      event: 'payment.outcome_unknown',
    });
  });
});
