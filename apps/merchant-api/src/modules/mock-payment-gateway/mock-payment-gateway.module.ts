import { Module } from '@nestjs/common';
import { MockPaymentGatewayController } from './mock-payment-gateway.controller.js';
import { MockPaymentGatewayDatabase } from './mock-payment-gateway.database.js';
import { MockPaymentGatewayService } from './mock-payment-gateway.service.js';

@Module({
  controllers: [MockPaymentGatewayController],
  providers: [MockPaymentGatewayDatabase, MockPaymentGatewayService],
  exports: [MockPaymentGatewayService],
})
export class MockPaymentGatewayModule {}
