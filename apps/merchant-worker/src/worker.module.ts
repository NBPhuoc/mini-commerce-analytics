import { Module } from '@nestjs/common';
import { HealthController } from './health.controller.js';
import { HealthService } from './health.service.js';
import { JobsService } from './jobs.service.js';

@Module({
  controllers: [HealthController],
  providers: [HealthService, JobsService],
})
export class WorkerModule {}
