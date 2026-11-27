import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import pg from 'pg';
import { reportIdlePoolErrors } from '../../pool-errors.js';

function runtimeUrl(): string | undefined {
  const value = process.env.MOCK_RUNTIME_DATABASE_URL;
  if (!value) return undefined;
  const url = new URL(value);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.username !== 'mock_runtime' ||
    url.search ||
    url.hash
  )
    throw new Error('Mock payment requires the dedicated database role');
  return value;
}

@Injectable()
export class MockPaymentGatewayDatabase implements OnApplicationShutdown {
  private readonly connectionString = runtimeUrl();
  readonly pool = this.connectionString
    ? new pg.Pool({
        connectionString: this.connectionString,
        connectionTimeoutMillis: 3000,
        max: 5,
      })
    : null;

  constructor() {
    reportIdlePoolErrors(this.pool, 'mock_payment');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool?.end();
  }
}
