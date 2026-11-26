import { Module } from '@nestjs/common';
import { HealthController } from './health.controller.js';
import { HealthService } from './health.service.js';
import { CustomerModule } from './modules/customer/customer.module.js';

@Module({
  imports: [CustomerModule],
  controllers: [HealthController],
  providers: [HealthService],
})
export class AppModule {}
