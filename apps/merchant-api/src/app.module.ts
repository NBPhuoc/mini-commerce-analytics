import { Module } from '@nestjs/common';
import { HealthController } from './health.controller.js';
import { HealthService } from './health.service.js';
import { AccessAdminModule } from './modules/access-admin/access-admin.module.js';
import { CatalogAdminModule } from './modules/catalog-admin/catalog-admin.module.js';
import { CatalogMediaModule } from './modules/catalog-media/catalog-media.module.js';
import { CustomerModule } from './modules/customer/customer.module.js';
import { InventoryModule } from './modules/inventory/inventory.module.js';

@Module({
  imports: [
    CustomerModule,
    AccessAdminModule,
    CatalogAdminModule,
    CatalogMediaModule,
    InventoryModule,
  ],
  controllers: [HealthController],
  providers: [HealthService],
})
export class AppModule {}
