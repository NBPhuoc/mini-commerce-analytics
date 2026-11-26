import { Module } from '@nestjs/common';
import { MockPaymentGatewayController } from './mock-payment-gateway.controller.js';
import { MockPaymentGatewayDatabase } from './mock-payment-gateway.database.js';
import { MockPaymentGatewayService } from './mock-payment-gateway.service.js';
import { MockPaymentDispatcher } from './mock-payment-dispatcher.js';

@Module({
  controllers: [MockPaymentGatewayController],
  providers: [
    MockPaymentGatewayDatabase,
    MockPaymentGatewayService,
    MockPaymentDispatcher,
  ],
  exports: [MockPaymentGatewayService],
})
export class MockPaymentGatewayModule {}
