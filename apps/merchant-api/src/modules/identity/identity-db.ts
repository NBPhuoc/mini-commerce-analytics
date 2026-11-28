import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import pg from 'pg';
import { reportIdlePoolErrors } from '../../pool-errors.js';

export const MERCHANT_POOL = Symbol('MERCHANT_POOL');

@Injectable()
export class IdentityDatabase implements OnApplicationShutdown {
  readonly pool = process.env.MERCHANT_DATABASE_URL
    ? new pg.Pool({
        connectionString: process.env.MERCHANT_DATABASE_URL,
        connectionTimeoutMillis: 3000,
      })
    : null;

  constructor() {
    reportIdlePoolErrors(this.pool, 'merchant');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool?.end();
  }
}
