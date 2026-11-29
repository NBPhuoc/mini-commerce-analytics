import { closePilotDiagnostics, startPilotDiagnostics } from '@mec/config';
import { Module } from '@nestjs/common';
import { HealthController } from './health.controller.js';
import { HealthService } from './health.service.js';
import { AnalyticsModule } from './modules/analytics/analytics.module.js';
import { RefundsModule } from './modules/refunds/refunds.module.js';
import { AccessAdminModule } from './modules/access-admin/access-admin.module.js';
import { CatalogAdminModule } from './modules/catalog-admin/catalog-admin.module.js';
import { CatalogDiscoveryModule } from './modules/catalog-discovery/catalog-discovery.module.js';
import { CatalogMediaModule } from './modules/catalog-media/catalog-media.module.js';
import { CatalogProductsModule } from './modules/catalog-products/catalog-products.module.js';
import { CatalogSkusModule } from './modules/catalog-skus/catalog-skus.module.js';
import { CartModule } from './modules/cart/cart.module.js';
import { CheckoutModule } from './modules/checkout/checkout.module.js';
import { CustomerModule } from './modules/customer/customer.module.js';
import { InventoryModule } from './modules/inventory/inventory.module.js';
import { FulfillmentModule } from './modules/fulfillment/fulfillment.module.js';
import { MockPaymentGatewayModule } from './modules/mock-payment-gateway/mock-payment-gateway.module.js';
import { OrderPlacementModule } from './modules/orders/order-placement.module.js';
import { OrderLifecycleModule } from './modules/orders/order-lifecycle.module.js';
import { OrderJobsModule } from './modules/orders/order-jobs.module.js';
import { PaymentAttemptsModule } from './modules/payment-attempts/payment-attempts.module.js';
import { SettingsModule } from './modules/settings/settings.module.js';
import { SettlementModule } from './modules/settlement/settlement.module.js';

@Module({
  imports: [
    CustomerModule,
    AccessAdminModule,
    AnalyticsModule,
    RefundsModule,
    CatalogAdminModule,
    CatalogDiscoveryModule,
    CatalogMediaModule,
    CatalogProductsModule,
    CatalogSkusModule,
    CartModule,
    CheckoutModule,
    InventoryModule,
    FulfillmentModule,
    MockPaymentGatewayModule,
    OrderPlacementModule,
    OrderLifecycleModule,
    OrderJobsModule,
    PaymentAttemptsModule,
    SettingsModule,
    SettlementModule,
  ],
  controllers: [HealthController],
  providers: [
    HealthService,
    {
      provide: 'PILOT_DIAGNOSTICS_SHUTDOWN',
      useValue: {
        onModuleInit: startPilotDiagnostics,
        onApplicationShutdown: closePilotDiagnostics,
      },
    },
  ],
})
export class AppModule {}
