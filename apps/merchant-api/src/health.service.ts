import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { readRuntimeConfig } from '@mec/config';
import pg from 'pg';

@Injectable()
export class HealthService implements OnApplicationShutdown {
  private readonly pool: pg.Pool | undefined;

  constructor() {
    const { merchantDatabaseUrl } = readRuntimeConfig(process.env, 4000);
    if (merchantDatabaseUrl) {
      this.pool = new pg.Pool({ connectionString: merchantDatabaseUrl, connectionTimeoutMillis: 2000, query_timeout: 2000 });
      this.pool.on('error', () => {});
    }
  }

  async ready(): Promise<boolean> {
    if (!this.pool) return false;
    try {
      await this.pool.query('SELECT 1 FROM merchant.scaffold_items LIMIT 1');
      return true;
    } catch {
      return false;
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool?.end();
  }
}
