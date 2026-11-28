import {
  installDisconnectGuard,
  shutdownDeadline,
} from './diagnostics-worker-guard.mjs';

const markClosed = installDisconnectGuard();
await import('../../../apps/merchant-worker/node_modules/reflect-metadata/Reflect.js');
const { NestFactory } =
  await import('../../../apps/merchant-worker/node_modules/@nestjs/core/index.js');
const { WorkerModule } =
  await import('../../../apps/merchant-worker/dist/worker.module.js');
const { JobsService } =
  await import('../../../apps/merchant-worker/dist/jobs.service.js');

const warnings = new Set([
  'Pilot diagnostics purge completed; retention backlog remains',
  'Pilot diagnostics purge completed; no expired rows observed',
  'Pilot diagnostics purge still running; tick skipped',
  'Pilot diagnostics purge failed',
]);
let warningsSafe = true;
console.warn = (...args) => {
  if (args.length !== 1 || !warnings.has(args[0])) warningsSafe = false;
};
const app = await NestFactory.create(WorkerModule, {
  logger: false,
  abortOnError: false,
});
await app.listen(0, '127.0.0.1');
const address = app.getHttpServer().address();
if (!address || typeof address === 'string' || address.address !== '127.0.0.1')
  throw new Error('Invalid worker listener');
const jobs = app.get(JobsService);
if (jobs.diagnosticsPurge) await jobs.diagnosticsPurge;
if (!process.connected) throw new Error('Worker parent disconnected');
process.send({ type: 'ready', port: address.port });
let stopping = false;
process.on('message', async (message) => {
  if (stopping || !message || !Number.isSafeInteger(message.id)) return;
  try {
    if (message.command === 'purge') {
      if (jobs.diagnosticsPurge) throw new Error('Purge already active');
      jobs.startDiagnosticsPurge();
      if (!jobs.diagnosticsPurge) throw new Error('Purge did not start');
      await jobs.diagnosticsPurge;
      if (process.connected) process.send({ id: message.id, type: 'done' });
    } else if (message.command === 'stop') {
      stopping = true;
      const deadline = shutdownDeadline();
      try {
        await app.close();
      } finally {
        clearTimeout(deadline);
      }
      markClosed();
      if (process.connected) {
        process.send(
          { id: message.id, type: 'stopped', warningsSafe },
          (error) => {
            if (error || !process.connected) process.exit(1);
            process.disconnect();
          },
        );
      }
    }
  } catch {
    if (process.connected) process.send({ id: message.id, type: 'failed' });
  }
});
