import { Module } from '@nestjs/common';
import { MockPaymentGatewayController } from './mock-payment-gateway.controller.js';
import { MockPaymentGatewayDatabase } from './mock-payment-gateway.database.js';
import { MockPaymentGatewayService } from './mock-payment-gateway.service.js';
import { MockPaymentDispatcher } from './mock-payment-dispatcher.js';
import { ProviderRefundController } from './provider-refund.controller.js';
import { ProviderRefundService } from './provider-refund.service.js';

@Module({
  controllers: [MockPaymentGatewayController, ProviderRefundController],
  providers: [
    MockPaymentGatewayDatabase,
    MockPaymentGatewayService,
    MockPaymentDispatcher,
    ProviderRefundService,
  ],
  exports: [MockPaymentGatewayService, ProviderRefundService],
})
export class MockPaymentGatewayModule {}
