import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { HealthService } from './health.service.js';
import { JobsService } from './jobs.service.js';

@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthService,
    private readonly jobs: JobsService,
  ) {}

  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('diagnostics-retention')
  diagnosticsRetention(): { status: 'ok' } {
    if (!this.jobs.diagnosticsRetentionHealthy())
      throw new ServiceUnavailableException({ status: 'unavailable' });
    return { status: 'ok' };
  }

  @Get('diagnostics')
  diagnostics(): { status: 'ok' } {
    if (!this.jobs.diagnosticsHealthy())
      throw new ServiceUnavailableException({ status: 'unavailable' });
    return { status: 'ok' };
  }

  @Get('ready')
  async ready(): Promise<{ status: 'ok' }> {
    if (!(await this.health.ready()))
      throw new ServiceUnavailableException({ status: 'unavailable' });
    return { status: 'ok' };
  }
}
