import 'reflect-metadata';
import {
  ServiceUnavailableException,
  type INestApplication,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Queue, QueueEvents } from 'bullmq';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HealthController } from '../dist/health.controller.js';
import { HealthService } from '../dist/health.service.js';
import { JobsService } from '../dist/jobs.service.js';
import { WorkerModule } from '../dist/worker.module.js';

const databaseUrl = process.env.TEST_MERCHANT_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;

it('uses emitted Nest constructor metadata for both health dependencies', () => {
  expect(Reflect.getMetadata('design:paramtypes', HealthController)).toEqual([
    HealthService,
    JobsService,
  ]);
});

it('keeps retention-only health separate from worker diagnostic loss', async () => {
  vi.stubEnv('MERCHANT_DATABASE_URL', '');
  vi.stubEnv('REDIS_URL', '');
  vi.stubEnv('MERCHANT_API_INTERNAL_URL', '');
  vi.stubEnv('MEC_PILOT_DIAGNOSTICS_PURGE', '');
  let app: INestApplication | undefined;
  try {
    app = await NestFactory.create(WorkerModule, {
      logger: false,
      abortOnError: false,
    });
    await app.init();
    const jobs = app.get(JobsService);
    const diagnosticHealth = jobs as unknown as {
      diagnosticsRetentionHealthy: () => boolean;
      diagnosticsHealthy: () => boolean;
    };
    vi.spyOn(diagnosticHealth, 'diagnosticsRetentionHealthy').mockReturnValue(
      true,
    );
    const combinedHealth = vi
      .spyOn(diagnosticHealth, 'diagnosticsHealthy')
      .mockReturnValue(false);
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    let response = await fetch(`${base}/health/diagnostics-retention`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    response = await fetch(`${base}/health/diagnostics`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'unavailable' });
    combinedHealth.mockReturnValue(true);
    response = await fetch(`${base}/health/diagnostics`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  } finally {
    await app?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

describe.skipIf(!databaseUrl || !redisUrl)(
  'worker health with isolated PostgreSQL and Redis',
  () => {
    let app: INestApplication;
    let schemaCreated = false;
    let pool: pg.Pool;
    let redis: Redis;
    let queue: Queue;
    let events: QueueEvents;
    let base: string;

    beforeAll(async () => {
      process.env.MERCHANT_DATABASE_URL = databaseUrl;
      process.env.REDIS_URL = redisUrl;
      pool = new pg.Pool({ connectionString: databaseUrl });
      await pool.query('CREATE SCHEMA merchant');
      schemaCreated = true;
      await pool.query(
        'CREATE TABLE merchant.scaffold_items (id integer PRIMARY KEY); CREATE INDEX scaffold_items_label_idx ON merchant.scaffold_items (id)',
      );
      redis = new Redis(redisUrl!, { maxRetriesPerRequest: null });
      queue = new Queue('merchant-scaffold', { connection: redis });
      events = new QueueEvents('merchant-scaffold', { connection: redis });
      await events.waitUntilReady();
      app = await NestFactory.create(WorkerModule, { logger: false });
      await app.listen(0, '127.0.0.1');
      base = await app.getUrl();
    });

    afterAll(async () => {
      await app?.close();
      await queue?.obliterate({ force: true });
      await events?.close();
      await queue?.close();
      redis?.disconnect();
      if (pool) {
        if (schemaCreated) await pool.query('DROP SCHEMA merchant CASCADE');
        await pool.end();
      }
    });

    it('processes a harmless Redis job and checks the schema', async () => {
      const job = await queue.add('bootstrap', {});
      await job.waitUntilFinished(events, 10000);
      let response = await fetch(`${base}/health/ready`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'ok' });
      await pool.query('DROP TABLE merchant.scaffold_items');
      response = await fetch(`${base}/health/ready`);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ status: 'unavailable' });
      expect((await fetch(`${base}/health/live`)).status).toBe(200);
    });

    it('starts and remains live without Redis', async () => {
      await pool.query(
        'CREATE TABLE merchant.scaffold_items (id integer PRIMARY KEY); CREATE INDEX scaffold_items_label_idx ON merchant.scaffold_items (id)',
      );
      delete process.env.REDIS_URL;
      const withoutRedis = await NestFactory.create(WorkerModule, {
        logger: false,
      });
      try {
        await withoutRedis.listen(0, '127.0.0.1');
        const url = await withoutRedis.getUrl();
        expect((await fetch(`${url}/health/live`)).status).toBe(200);
        const response = await fetch(`${url}/health/ready`);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ status: 'unavailable' });
      } finally {
        await withoutRedis.close();
      }
    });

    it('starts and stays live when Redis is unreachable', async () => {
      process.env.REDIS_URL = 'redis://127.0.0.1:1';
      const unavailable = await NestFactory.create(WorkerModule, {
        logger: false,
      });
      try {
        await unavailable.listen(0, '127.0.0.1');
        const url = await unavailable.getUrl();
        expect((await fetch(`${url}/health/live`)).status).toBe(200);
        const response = await fetch(`${url}/health/ready`);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ status: 'unavailable' });
      } finally {
        await unavailable.close();
      }
    });
  },
);
