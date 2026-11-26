import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Param,
  Headers,
  HttpCode,
  NotFoundException,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ConflictError } from './mock-payment-gateway.service.js';
import {
  ProviderFaultService,
  type CaptureScenario,
} from './provider-fault.service.js';

@Controller()
export class ProviderFaultController {
  constructor(private readonly faults: ProviderFaultService) {}

  @Get('/internal/v1/mock-payment/tester/orders/:orderId/transactions')
  async transactions(
    @Headers('authorization') authorization: string | undefined,
    @Param('orderId') orderId: string,
  ) {
    if (!this.faults.authorize(authorization))
      throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
    const transactions = await this.faults.transactions(orderId);
    if (!transactions)
      throw new BadRequestException({ code: 'INVALID_REQUEST' });
    return { items: transactions };
  }

  @Post('/internal/v1/mock-payment/tester/scenarios')
  @HttpCode(200)
  async inject(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ) {
    if (!this.faults.authorize(authorization))
      throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).sort().join(',') !== 'scenario,transactionId'
    )
      throw new BadRequestException({ code: 'INVALID_REQUEST' });
    const input = body as Record<string, unknown>;
    if (
      !['LATE_CAPTURE', 'EXCESS_CAPTURE', 'AMOUNT_MISMATCH'].includes(
        String(input.scenario),
      ) ||
      typeof input.scenario !== 'string' ||
      typeof input.transactionId !== 'string'
    )
      throw new BadRequestException({ code: 'INVALID_REQUEST' });
    try {
      const event = await this.faults.capture(
        input.scenario as CaptureScenario,
        input.transactionId,
      );
      if (!event) throw new NotFoundException({ code: 'NOT_FOUND' });
      return event;
    } catch (error) {
      if (error instanceof ConflictError)
        throw new ConflictException({ code: error.code });
      throw error;
    }
  }
}
