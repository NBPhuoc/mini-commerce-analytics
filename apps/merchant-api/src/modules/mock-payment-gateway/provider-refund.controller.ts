import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ConflictError } from './mock-payment-gateway.service.js';
import {
  ProviderRefundService,
  type FullRefundRequest,
} from './provider-refund.service.js';

@Controller()
export class ProviderRefundController {
  constructor(private readonly refunds: ProviderRefundService) {}

  @Post('/internal/v1/mock-payment/refunds')
  @HttpCode(202)
  async request(
    @Headers('authorization') authorization: string | undefined,
    @Headers('idempotency-key') key: string,
    @Body() body: FullRefundRequest,
  ) {
    this.authorize(authorization, 'payment.refund.write');
    try {
      return await this.refunds.requestFullRefund(
        body,
        key,
        this.refunds.configuredMerchantId(),
      );
    } catch (error) {
      if (error instanceof ConflictError && error.code === 'INVALID_REQUEST')
        throw new BadRequestException({ code: error.code });
      if (error instanceof ConflictError)
        throw new ConflictException({ code: error.code });
      throw error;
    }
  }

  @Get('/internal/v1/mock-payment/refunds/by-ref/:merchantRefundRef')
  async byRef(
    @Headers('authorization') authorization: string | undefined,
    @Param('merchantRefundRef') ref: string,
  ) {
    this.authorize(authorization, 'payment.refund.read');
    const result = await this.refunds.getRefundByRef(
      ref,
      this.refunds.configuredMerchantId(),
    );
    if (!result) throw new NotFoundException({ code: 'NOT_FOUND' });
    return result;
  }

  @Get('/internal/v1/mock-payment/refunds/:refundId')
  async byId(
    @Headers('authorization') authorization: string | undefined,
    @Param('refundId') id: string,
  ) {
    this.authorize(authorization, 'payment.refund.read');
    const result = await this.refunds.getRefund(
      id,
      this.refunds.configuredMerchantId(),
    );
    if (!result) throw new NotFoundException({ code: 'NOT_FOUND' });
    return result;
  }

  private authorize(
    header: string | undefined,
    scope: 'payment.refund.write' | 'payment.refund.read',
  ): void {
    if (!this.refunds.authorizeWorker(header, scope))
      throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
  }
}
