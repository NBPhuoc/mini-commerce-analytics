import { startTelemetry, traceRequests } from './telemetry.js';
import 'reflect-metadata';

async function main(): Promise<void> {
  startTelemetry();
  const [{ NestFactory }, { readRuntimeConfig }, { AppModule }] =
    await Promise.all([
      import('@nestjs/core'),
      import('@mec/config'),
      import('./app.module.js'),
    ]);
  const config = readRuntimeConfig(process.env, 4000);
  const app = await NestFactory.create(AppModule, { rawBody: true });
  app.use(traceRequests);
  app.enableShutdownHooks();
  await app.listen(config.port, config.host);
}

void main();
