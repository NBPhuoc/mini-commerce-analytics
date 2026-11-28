import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterEach, expect, it, vi } from 'vitest';
import { HealthController } from '../src/health.controller.js';
import { HealthService } from '../src/health.service.js';
import { IdentityDatabase } from '../src/modules/identity/identity-db.js';
import { MockPaymentGatewayDatabase } from '../src/modules/mock-payment-gateway/mock-payment-gateway.database.js';

class SyntheticClient extends EventEmitter {
  connect(callback: (error?: Error) => void): void {
    callback();
  }

  end(): void {}

  query(
    _text: unknown,
    _values: unknown,
    callback: (error: Error) => void,
  ): void {
    callback(new Error('synthetic active query failure'));
  }
}

class HealthTestModule {}
Module({ controllers: [HealthController], providers: [HealthService] })(
  HealthTestModule,
);

// The test transform does not emit Nest constructor metadata.
Reflect.defineMetadata('design:paramtypes', [HealthService], HealthController);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('keeps the API live after idle provider and merchant clients fail without leaking errors', async () => {
  vi.stubEnv(
    'MOCK_RUNTIME_DATABASE_URL',
    'postgresql://mock_runtime@localhost/fixture',
  );
  vi.stubEnv('MERCHANT_DATABASE_URL', 'postgresql://localhost/fixture');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const provider = new MockPaymentGatewayDatabase();
  const merchant = new IdentityDatabase();
  const app = await NestFactory.create(HealthTestModule, { logger: false });
  try {
    await app.listen(0, '127.0.0.1');
    for (const pool of [provider.pool, merchant.pool]) {
      if (!pool) throw new Error('expected configured pool');
      Reflect.set(pool, 'Client', SyntheticClient);
      const client = await pool.connect();
      client.release();
      client.emit('error', new Error('synthetic secret canary'));
      expect(pool.totalCount).toBe(0);
      await expect(pool.query('SELECT 1')).rejects.toThrow(
        'synthetic active query failure',
      );
    }
    const response = await fetch(`${await app.getUrl()}/health/live`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    expect(
      log.mock.calls.map(([entry]) => JSON.parse(entry as string)),
    ).toEqual([
      { event: 'database.idle_client_error', database: 'mock_payment' },
      { event: 'database.idle_client_error', database: 'merchant' },
    ]);
  } finally {
    await app.close();
    await provider.onApplicationShutdown();
    await merchant.onApplicationShutdown();
  }
});
