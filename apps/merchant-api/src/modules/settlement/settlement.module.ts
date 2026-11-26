import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  Controller,
  HttpException,
  HttpCode,
  Module,
  Post,
  Req,
  type RawBodyRequest,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { IdentityModule } from '../identity/identity.module.js';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import { identityError, unavailable } from '../identity/identity-error.js';
import { MockPaymentGatewayModule } from '../mock-payment-gateway/mock-payment-gateway.module.js';
import { MockPaymentGatewayService } from '../mock-payment-gateway/mock-payment-gateway.service.js';
import { verifyWebhookSignature } from '../mock-payment-gateway/mock-payment-signature.js';
import { CaptureService, type CaptureEvidence } from './capture.service.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const eventTypes = new Set([
  'TRANSACTION_PENDING',
  'TRANSACTION_SUCCEEDED',
  'TRANSACTION_FAILED',
  'TRANSACTION_CANCELLED',
  'TRANSACTION_EXPIRED',
  'REFUND_PENDING',
  'REFUND_SUCCEEDED',
  'REFUND_FAILED',
]);
const eventFields = new Set([
  'eventId',
  'type',
  'version',
  'merchantId',
  'orderRef',
  'attemptRef',
  'transactionId',
  'receiptId',
  'refundId',
  'amount',
  'currency',
  'providerEventAt',
]);

function invalidEvidence(status: 400 | 403): never {
  throw identityError(
    status,
    'INVALID_EVIDENCE',
    'Bằng chứng thanh toán không hợp lệ.',
  );
}

function header(request: IncomingMessage, name: string): string {
  const values = request.headersDistinct[name];
  return values?.length === 1 ? (values[0] ?? '') : '';
}

function signingKeys(): Map<string, string> {
  const keys = new Map<string, string>();
  const key = process.env.MOCK_WEBHOOK_KEY_ID;
  const secret = process.env.MOCK_WEBHOOK_SIGNING_SECRET;
  if (key && secret && secret.length >= 32) keys.set(key, secret);
  const previous = process.env.MOCK_WEBHOOK_PREVIOUS_KEY_ID;
  const oldSecret = process.env.MOCK_WEBHOOK_PREVIOUS_SECRET;
  const until = Date.parse(process.env.MOCK_WEBHOOK_PREVIOUS_UNTIL ?? '');
  if (
    previous &&
    previous !== key &&
    oldSecret &&
    oldSecret.length >= 32 &&
    until > Date.now()
  )
    keys.set(previous, oldSecret);
  return keys;
}

function readEvent(raw: Buffer) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    invalidEvidence(400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    invalidEvidence(400);
  const value = parsed as Record<string, unknown>;
  if (
    Object.keys(value).some((key) => !eventFields.has(key)) ||
    [
      'eventId',
      'type',
      'version',
      'merchantId',
      'orderRef',
      'attemptRef',
      'transactionId',
      'amount',
      'currency',
      'providerEventAt',
    ].some((key) => typeof value[key] !== 'string')
  )
    invalidEvidence(400);
  const event = value as CaptureEvidence & {
    eventId: string;
    type: string;
    version: string;
    refundId?: string;
  };
  if (
    !eventTypes.has(event.type) ||
    !uuid.test(event.eventId) ||
    !/^[1-9]\d{0,18}$/u.test(event.version)
  )
    invalidEvidence(400);
  if (
    event.type === 'TRANSACTION_SUCCEEDED' &&
    (typeof event.receiptId !== 'string' || !uuid.test(event.receiptId))
  )
    invalidEvidence(400);
  return event;
}

@Controller('api/v1/integrations/mock')
class SettlementWebhookController {
  constructor(
    private readonly provider: MockPaymentGatewayService,
    private readonly captures: CaptureService,
  ) {}

  @Post('webhooks')
  @HttpCode(204)
  async callback(
    @Req() request: RawBodyRequest<IncomingMessage>,
  ): Promise<void> {
    const raw = request.rawBody;
    if (!raw?.length || raw.length > 65_536) invalidEvidence(400);
    const keys = signingKeys();
    if (!keys.size) throw unavailable();
    if (
      !verifyWebhookSignature({
        rawBody: raw,
        keys,
        timestamp: header(request, 'x-mock-timestamp'),
        keyId: header(request, 'x-mock-key-id'),
        signature: header(request, 'x-mock-signature'),
      })
    )
      invalidEvidence(403);
    const event = readEvent(raw);
    if (event.type.startsWith('REFUND_')) throw unavailable();

    try {
      const transaction = await this.provider.getTransaction(
        event.transactionId,
        event.merchantId,
      );
      const valid =
        transaction &&
        transaction.attemptRef === event.attemptRef &&
        transaction.orderRef === event.orderRef;
      const evidence =
        valid && event.type === 'TRANSACTION_SUCCEEDED'
          ? await this.provider.getCaptureEvidence(
              event.transactionId,
              event.receiptId,
              event.merchantId,
            )
          : null;
      if (
        !valid ||
        event.currency !== 'VND' ||
        (event.type === 'TRANSACTION_SUCCEEDED' &&
          (!evidence ||
            evidence.amount !== event.amount ||
            evidence.providerEventAt !== event.providerEventAt))
      ) {
        await this.captures.rejectWebhook(
          event.eventId,
          event.receiptId,
          createHash('sha256').update(raw).digest('hex'),
          event.currency !== 'VND' ? 'INVALID_CURRENCY' : 'INVALID_IDENTITY',
        );
        invalidEvidence(400);
      }
      if (evidence)
        await this.captures.accept(evidence, {
          kind: 'WEBHOOK',
          eventId: event.eventId,
        });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw unavailable();
    }
  }
}

@Module({
  imports: [IdentityModule, MockPaymentGatewayModule],
  controllers: [SettlementWebhookController],
  providers: [
    {
      provide: CaptureService,
      inject: [MERCHANT_POOL],
      useFactory: (pool: Pool | null) =>
        pool
          ? new CaptureService(pool, process.env.MOCK_MERCHANT_ID ?? 'mec-demo')
          : null,
    },
  ],
  exports: [CaptureService],
})
export class SettlementModule {}
