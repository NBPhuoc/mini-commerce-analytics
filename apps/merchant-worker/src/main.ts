import 'reflect-metadata';
import { NodeSDK } from '@opentelemetry/sdk-node';

async function main(): Promise<void> {
  if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    new NodeSDK({
      serviceName: process.env.OTEL_SERVICE_NAME || 'merchant-worker',
    }).start();
  }
  const [{ NestFactory }, { readRuntimeConfig }, { WorkerModule }] =
    await Promise.all([
      import('@nestjs/core'),
      import('@mec/config'),
      import('./worker.module.js'),
    ]);
  const config = readRuntimeConfig(process.env, 4001);
  const app = await NestFactory.create(WorkerModule);
  app.enableShutdownHooks();
  await app.listen(config.port, config.host);
}

void main();
