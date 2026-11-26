import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../dist/app.module.js';
import { HealthController } from '../dist/health.controller.js';
import { HealthService } from '../dist/health.service.js';

const databaseUrl = process.env.TEST_MERCHANT_DATABASE_URL;

describe.skipIf(!databaseUrl)('API health with isolated PostgreSQL', () => {
  let app: INestApplication;
  let schemaCreated = false;
  let pool: pg.Pool;
  let base: string;

  beforeAll(async () => {
    process.env.MERCHANT_DATABASE_URL = databaseUrl;
    pool = new pg.Pool({ connectionString: databaseUrl });
    await pool.query('CREATE SCHEMA merchant');
    schemaCreated = true;
    app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    if (pool) {
      if (schemaCreated) await pool.query('DROP SCHEMA merchant CASCADE');
      await pool.end();
    }
  });

  it('uses emitted Nest constructor metadata', () => {
    expect(Reflect.getMetadata('design:paramtypes', HealthController)).toEqual([
      HealthService,
    ]);
  });

  it('reports liveness independently and readiness only with the required table', async () => {
    let response = await fetch(`${base}/health/live`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    response = await fetch(`${base}/health/ready`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'unavailable' });
    await pool.query(
      'CREATE TABLE merchant.scaffold_items (id integer PRIMARY KEY); CREATE INDEX scaffold_items_label_idx ON merchant.scaffold_items (id)',
    );
    response = await fetch(`${base}/health/ready`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    await pool.query('DROP TABLE merchant.scaffold_items');
    response = await fetch(`${base}/health/ready`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'unavailable' });
    expect((await fetch(`${base}/api/v1/orders`)).status).toBe(404);
  });

  it('starts and stays live when PostgreSQL is unreachable', async () => {
    process.env.MERCHANT_DATABASE_URL = 'postgresql://localhost:1/unavailable';
    const unavailable = await NestFactory.create(AppModule, { logger: false });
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
});
