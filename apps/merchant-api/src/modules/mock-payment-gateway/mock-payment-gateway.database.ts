import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import pg from 'pg';

@Injectable()
export class MockPaymentGatewayDatabase implements OnApplicationShutdown {
  readonly pool = process.env.MOCK_RUNTIME_DATABASE_URL
    ? new pg.Pool({
        connectionString: process.env.MOCK_RUNTIME_DATABASE_URL,
        connectionTimeoutMillis: 3000,
        max: 5,
      })
    : null;

  async onApplicationShutdown(): Promise<void> {
    await this.pool?.end();
  }
}
