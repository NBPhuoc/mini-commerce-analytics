import { recordPilotDiagnostic } from '@mec/config';
import * as config from '@mec/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { storedSpanContext } from '../src/telemetry.js';
import {
  createWebhookSignature,
  createWebhookTraceSignature,
  verifyWebhookSignature,
  verifyWebhookTraceSignature,
} from '../src/modules/mock-payment-gateway/mock-payment-signature.js';
import { MockPaymentDispatcher } from '../src/modules/mock-payment-gateway/mock-payment-dispatcher.js';

vi.mock('@mec/config', async (importOriginal) => ({
  ...(await importOriginal<typeof config>()),
  recordPilotDiagnostic: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const parent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
const secret = 'a sufficiently long independent signing secret';
const timestamp = '1764115200';
const body = Buffer.from('{"eventId":"example"}');

describe('payment trace context', () => {
  it('accepts only valid version-00 persisted span identities', () => {
    expect(storedSpanContext(parent)).toMatchObject({
      traceId: '0123456789abcdef0123456789abcdef',
      spanId: '0123456789abcdef',
      traceFlags: 1,
      isRemote: true,
    });
    for (const invalid of [
      null,
      '',
      parent.toUpperCase(),
      parent + '-extra',
      '01' + parent.slice(2),
      '00-00000000000000000000000000000000-0123456789abcdef-01',
      '00-0123456789abcdef0123456789abcdef-0000000000000000-01',
    ]) {
      expect(storedSpanContext(invalid)).toBeUndefined();
    }
  });

  it('binds trace ancestry to the independent signed webhook and timestamp', () => {
    const signature = createWebhookSignature(body, timestamp, secret);
    const traceSignature = createWebhookTraceSignature(
      parent,
      timestamp,
      signature,
      secret,
    );
    expect(
      verifyWebhookSignature({
        rawBody: body,
        timestamp,
        keyId: 'key',
        signature,
        keys: new Map([['key', secret]]),
        nowSeconds: Number(timestamp),
      }),
    ).toBe(true);
    expect(
      verifyWebhookTraceSignature(
        parent,
        timestamp,
        signature,
        traceSignature,
        secret,
      ),
    ).toBe(true);
    expect(
      verifyWebhookTraceSignature(
        parent.replace('abcdef-01', 'abcdee-01'),
        timestamp,
        signature,
        traceSignature,
        secret,
      ),
    ).toBe(false);
    expect(
      verifyWebhookTraceSignature(
        parent,
        '1764115201',
        signature,
        traceSignature,
        secret,
      ),
    ).toBe(false);
    expect(
      verifyWebhookTraceSignature(
        parent,
        timestamp,
        createWebhookSignature(Buffer.from('other'), timestamp, secret),
        traceSignature,
        secret,
      ),
    ).toBe(false);
    expect(
      verifyWebhookTraceSignature(
        parent,
        timestamp,
        signature,
        traceSignature,
        'wrong secret',
      ),
    ).toBe(false);
    expect(
      verifyWebhookTraceSignature(parent, timestamp, signature, 'x', secret),
    ).toBe(false);
    expect(
      verifyWebhookTraceSignature(
        parent,
        timestamp,
        signature,
        traceSignature,
        undefined,
      ),
    ).toBe(false);
  });
});

describe('webhook delivery diagnostics', () => {
  it.each([
    { status: 200, event: 'provider.webhook.delivery_succeeded' },
    { status: 500, event: 'provider.webhook.delivery_failed' },
    { status: null, event: 'provider.webhook.delivery_failed' },
  ])(
    'correlates $event for status $status to the persisted event',
    async ({ status, event }) => {
      const eventId = '2aeb34d8-5a17-45ed-81c6-92acaea6766f';
      const dispatcher = Object.create(MockPaymentDispatcher.prototype) as {
        config: { url: string; keyId: string; secret: string };
        send: (delivery: object) => Promise<number | null>;
      };
      dispatcher.config = { url: 'http://localhost/', keyId: 'test', secret };
      const fetchMock = vi.spyOn(globalThis, 'fetch');
      if (status === null) {
        fetchMock.mockRejectedValue(new Error('network failure'));
      } else {
        fetchMock.mockResolvedValue({ status } as Response);
      }

      await dispatcher.send({
        event_id: eventId,
        payload: '{}',
        attempts: 2,
        traceparent: null,
      });

      expect(recordPilotDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({ event, eventId, attempt: 2 }),
      );
    },
  );
});
