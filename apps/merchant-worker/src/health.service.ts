import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { readRuntimeConfig } from '@mec/config';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import pg from 'pg';

@Injectable()
export class HealthService implements OnApplicationShutdown {
  private readonly pool: pg.Pool | undefined;
  private readonly redis: Redis | undefined;
  private readonly worker: Worker | undefined;

  constructor() {
    const config = readRuntimeConfig(process.env, 4001);
    if (config.merchantDatabaseUrl) {
      this.pool = new pg.Pool({
        connectionString: config.merchantDatabaseUrl,
        connectionTimeoutMillis: 2000,
        query_timeout: 2000,
      });
      this.pool.on('error', () => {});
    }
    if (config.redisUrl) {
      this.redis = new Redis(config.redisUrl, {
        maxRetriesPerRequest: null,
        connectTimeout: 2000,
        commandTimeout: 2000,
      });
      this.redis.on('error', () => {});
      this.worker = new Worker(
        'merchant-scaffold',
        async (job) => {
          if (job.name !== 'bootstrap') throw new Error('Unknown scaffold job');
        },
        { connection: this.redis },
      );
      this.worker.on('error', () => {});
    }
  }

  async ready(): Promise<boolean> {
    if (
      !this.pool ||
      !this.redis ||
      this.redis.status !== 'ready' ||
      !this.worker?.isRunning()
    )
      return false;
    try {
      const [{ rows }] = await Promise.all([
        this.pool.query<{ ready: boolean }>(
          "SELECT to_regclass('merchant.scaffold_items_label_idx') IS NOT NULL AS ready WHERE has_table_privilege('merchant.scaffold_items', 'SELECT')",
        ),
        this.redis.ping(),
      ]);
      return rows[0]?.ready === true;
    } catch {
      return false;
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.worker?.close();
    this.redis?.disconnect();
    await this.pool?.end();
  }
}
