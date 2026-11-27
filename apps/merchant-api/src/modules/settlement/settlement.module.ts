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
import { context, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import type { Pool } from 'pg';
import { storedSpanContext } from '../../telemetry.js';
import { IdentityModule } from '../identity/identity.module.js';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import { identityError, unavailable } from '../identity/identity-error.js';
import { MockPaymentGatewayModule } from '../mock-payment-gateway/mock-payment-gateway.module.js';
import { MockPaymentGatewayService } from '../mock-payment-gateway/mock-payment-gateway.service.js';
import { ProviderRefundService } from '../mock-payment-gateway/provider-refund.service.js';
import { paymentSignal } from '../payment-attempts/payment-signals.js';
import { RefundsModule, RefundsService } from '../refunds/refunds.module.js';
import {
  verifyWebhookSignature,
  verifyWebhookTraceSignature,
} from '../mock-payment-gateway/mock-payment-signature.js';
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
  'merchantRefundRef',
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
    merchantRefundRef?: string;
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
    private readonly refunds: RefundsService,
    private readonly providerRefunds: ProviderRefundService,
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
    ) {
      paymentSignal('payment.webhook_signature_rejected');
      invalidEvidence(403);
    }
    const event = readEvent(raw);
    const traceparent = header(request, 'traceparent');
    const parent = storedSpanContext(traceparent);
    const trusted =
      parent &&
      verifyWebhookTraceSignature(
        traceparent,
        header(request, 'x-mock-timestamp'),
        header(request, 'x-mock-signature'),
        header(request, 'x-mock-trace-signature'),
        keys.get(header(request, 'x-mock-key-id')),
      );
    const parentContext =
      trusted && parent
        ? trace.setSpanContext(ROOT_CONTEXT, parent)
        : context.active();
    return trace
      .getTracer('merchant-api')
      .startActiveSpan(
        'mock-payment.webhook.receive',
        {},
        parentContext,
        async (span) => {
          try {
            if (event.type.startsWith('REFUND_')) {
              if (
                !event.refundId ||
                !uuid.test(event.refundId) ||
                !event.merchantRefundRef ||
                !uuid.test(event.merchantRefundRef)
              )
                invalidEvidence(400);
              const read = process.env.MOCK_WORKER_REFUND_READ_TOKEN;
              if (
                !read ||
                !this.providerRefunds.authorizeWorker(
                  'Bearer ' + read,
                  'payment.refund.read',
                )
              )
                throw unavailable();
              const proof = await this.providerRefunds.getRefundEvidence(
                event.refundId,
                event.merchantId,
              );
              if (
                !proof ||
                proof.orderRef !== event.orderRef ||
                proof.attemptRef !== event.attemptRef ||
                proof.transactionId !== event.transactionId ||
                proof.receiptId !== event.receiptId ||
                proof.merchantRefundRef !== event.merchantRefundRef ||
                proof.amount !== event.amount ||
                proof.currency !== event.currency ||
                (event.type !== 'REFUND_PENDING' &&
                  (event.type !== 'REFUND_' + proof.state ||
                    event.providerEventAt !== proof.providerEventAt))
              )
                invalidEvidence(400);
              await this.refunds.acceptVerifiedEvidence(proof);
              return;
            }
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
                event.currency !== 'VND'
                  ? 'INVALID_CURRENCY'
                  : 'INVALID_IDENTITY',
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
          } finally {
            span.end();
          }
        },
      );
  }
}

@Module({
  imports: [IdentityModule, MockPaymentGatewayModule, RefundsModule],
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
