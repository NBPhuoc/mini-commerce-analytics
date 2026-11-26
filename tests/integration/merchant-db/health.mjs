import { createRequire } from 'node:module';

const loadDependency = createRequire(
  new URL('../../../apps/merchant-api/package.json', import.meta.url),
);
const { NestFactory } = loadDependency('@nestjs/core');

export async function startMerchantApi(merchantDatabaseUrl) {
  const original = process.env.MERCHANT_DATABASE_URL;
  process.env.MERCHANT_DATABASE_URL = merchantDatabaseUrl;
  try {
    const { AppModule } =
      await import('../../../apps/merchant-api/dist/app.module.js');
    const app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    return app;
  } finally {
    if (original === undefined) delete process.env.MERCHANT_DATABASE_URL;
    else process.env.MERCHANT_DATABASE_URL = original;
  }
}
