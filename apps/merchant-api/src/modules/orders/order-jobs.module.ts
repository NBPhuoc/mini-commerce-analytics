import { createHash, timingSafeEqual } from 'node:crypto';
import {
  Controller,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Module,
  Post,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { IdentityModule } from '../identity/identity.module.js';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import { identityError, unavailable } from '../identity/identity-error.js';
import { MockPaymentGatewayModule } from '../mock-payment-gateway/mock-payment-gateway.module.js';
import { MockPaymentGatewayService } from '../mock-payment-gateway/mock-payment-gateway.service.js';
import { RefundsModule, RefundsService } from '../refunds/refunds.module.js';
import { CaptureService } from '../settlement/capture.service.js';
import { SettlementModule } from '../settlement/settlement.module.js';
import {
  OrderLifecycleModule,
  OrderLifecycleService,
} from './order-lifecycle.module.js';

const expiryActor = '00000000-0000-4000-8000-000000000002';
const digest = (value: string) => createHash('sha256').update(value).digest();

@Controller('internal/v1')
class OrderJobsController {
  constructor(
    @Inject(MERCHANT_POOL) private readonly pool: Pool | null,
    private readonly lifecycle: OrderLifecycleService,
    private readonly captures: CaptureService,
    private readonly provider: MockPaymentGatewayService,
    private readonly refunds: RefundsService,
  ) {}

  private authorize(header: string | undefined): Pool {
    const token = process.env.MERCHANT_ORDER_JOBS_TOKEN;
    if (!token || token.length < 32 || !this.pool) throw unavailable();
    if (
      !header?.startsWith('Bearer ') ||
      !timingSafeEqual(digest(header.slice(7)), digest(token))
    )
      throw identityError(
        401,
        'UNAUTHENTICATED',
        'Yêu cầu dịch vụ không hợp lệ.',
      );
    return this.pool;
  }

  @Post('orders/jobs/expiry')
  @HttpCode(200)
  async expire(@Headers('authorization') header: string | undefined) {
    const pool = this.authorize(header);
    const due = await pool.query<{ id: string }>(`
      SELECT id FROM merchant.orders WHERE status='AWAITING_PAYMENT' AND payment_deadline<=clock_timestamp()
      ORDER BY payment_deadline,id LIMIT 50`);
    let expired = 0;
    let deferred = 0;
    for (const order of due.rows) {
      await this.settleCommitted(pool, order.id);
      try {
        if ((await this.lifecycle.expire(order.id, expiryActor)) === 'EXPIRED')
          expired++;
      } catch (error) {
        if (!(error instanceof HttpException) || error.getStatus() !== 409)
          throw error;
        deferred++;
      }
    }
    return { examined: due.rowCount, expired, deferred };
  }

  private async settleCommitted(pool: Pool, orderId?: string) {
    const ingress = await pool.query<{ id: string }>(
      `
      SELECT i.id FROM merchant.payment_ingress i JOIN merchant.payment_obligations p ON p.id=i.obligation_id
      WHERE ($1::uuid IS NULL OR p.order_id=$1) AND NOT EXISTS (
        SELECT 1 FROM merchant.receipts r WHERE r.ingress_id=i.id OR (
          r.provider_receipt_ref=i.provider_receipt_ref AND r.obligation_id=i.obligation_id
          AND r.amount_vnd=i.amount_vnd AND r.currency=i.currency AND r.provider_effective_at=i.provider_effective_at))
      ORDER BY i.inserted_at,i.id LIMIT 50`,
      [orderId ?? null],
    );
    for (const row of ingress.rows) await this.captures.reconcile(row.id);
    return ingress.rows.length;
  }

  @Post('payments/jobs/reconcile')
  @HttpCode(200)
  async reconcile(@Headers('authorization') header: string | undefined) {
    const pool = this.authorize(header);
    const materialized = await this.settleCommitted(pool);
    const attempts = await pool.query<{
      attempt_ref: string;
      order_id: string;
    }>(`
      SELECT a.attempt_ref,p.order_id FROM merchant.payment_attempts a
      JOIN merchant.payment_obligations p ON p.id=a.obligation_id
      WHERE a.status IN ('CREATED','PENDING','VERIFYING')
      ORDER BY a.updated_at,a.id LIMIT 50`);
    let recorded = 0;
    for (const attempt of attempts.rows) {
      const transaction = await this.provider.getTransactionByAttempt(
        attempt.attempt_ref,
      );
      if (
        !transaction?.receiptId ||
        transaction.orderRef !== attempt.order_id ||
        transaction.attemptRef !== attempt.attempt_ref
      )
        continue;
      const evidence = await this.provider.getCaptureEvidence(
        transaction.transactionId,
        transaction.receiptId,
        transaction.merchantId,
      );
      if (
        evidence &&
        (await this.captures.accept(evidence, { kind: 'QUERY' })).kind ===
          'RECORDED'
      )
        recorded++;
    }
    const refundAttempts = await pool.query<{ id: string }>(
      "SELECT id FROM merchant.refund_attempts WHERE status IN ('CREATED','PENDING','VERIFYING') ORDER BY updated_at,id LIMIT 50",
    );
    for (const attempt of refundAttempts.rows)
      await this.refunds.recover(attempt.id);
    return {
      examined: attempts.rowCount,
      materialized,
      recorded,
      refundsExamined: refundAttempts.rowCount,
    };
  }
}

@Module({
  imports: [
    IdentityModule,
    OrderLifecycleModule,
    SettlementModule,
    MockPaymentGatewayModule,
    RefundsModule,
  ],
  controllers: [OrderJobsController],
})
export class OrderJobsModule {}
