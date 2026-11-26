import { Module } from '@nestjs/common';
import { HealthController } from './health.controller.js';
import { HealthService } from './health.service.js';
import { AccessAdminModule } from './modules/access-admin/access-admin.module.js';
import { CustomerModule } from './modules/customer/customer.module.js';

@Module({
  imports: [CustomerModule, AccessAdminModule],
  controllers: [HealthController],
  providers: [HealthService],
})
export class AppModule {}
