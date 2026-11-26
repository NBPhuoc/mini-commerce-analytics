import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { readRuntimeConfig } from '@mec/config';
import { AppModule } from './app.module.js';

async function main(): Promise<void> {
  const config = readRuntimeConfig(process.env, 4000);
  const app = await NestFactory.create(AppModule, { rawBody: true });
  app.enableShutdownHooks();
  await app.listen(config.port, config.host);
}

void main();
