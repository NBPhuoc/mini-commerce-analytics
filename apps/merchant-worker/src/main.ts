import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { readRuntimeConfig } from '@mec/config';
import { WorkerModule } from './worker.module.js';

async function main(): Promise<void> {
  const config = readRuntimeConfig(process.env, 4001);
  const app = await NestFactory.create(WorkerModule);
  app.enableShutdownHooks();
  await app.listen(config.port, config.host);
}

void main();
