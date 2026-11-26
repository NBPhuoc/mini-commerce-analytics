import { Module } from '@nestjs/common';
import { HealthController } from './health.controller.js';
import { HealthService } from './health.service.js';
import { AccessAdminModule } from './modules/access-admin/access-admin.module.js';
import { CustomerModule } from './modules/customer/customer.module.js';
import { InventoryModule } from './modules/inventory/inventory.module.js';

@Module({
  imports: [CustomerModule, AccessAdminModule, InventoryModule],
  controllers: [HealthController],
  providers: [HealthService],
})
export class AppModule {}
