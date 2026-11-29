import { Module } from '@nestjs/common';
import { MockPaymentGatewayController } from './mock-payment-gateway.controller.js';
import { MockPaymentGatewayDatabase } from './mock-payment-gateway.database.js';
import { MockPaymentGatewayService } from './mock-payment-gateway.service.js';
import { MockPaymentDispatcher } from './mock-payment-dispatcher.js';
import { ProviderRefundController } from './provider-refund.controller.js';
import { ProviderRefundService } from './provider-refund.service.js';
import { ProviderFaultController } from './provider-fault.controller.js';
import { ProviderFaultService } from './provider-fault.service.js';

@Module({
  controllers: [
    MockPaymentGatewayController,
    ProviderRefundController,
    ProviderFaultController,
  ],
  providers: [
    MockPaymentGatewayDatabase,
    MockPaymentGatewayService,
    MockPaymentDispatcher,
    ProviderRefundService,
    ProviderFaultService,
  ],
  exports: [MockPaymentGatewayService, ProviderRefundService],
})
export class MockPaymentGatewayModule {}
