import {
  closePilotDiagnostics,
  recordPilotDiagnostic,
} from '../../../packages/config/dist/index.js';

recordPilotDiagnostic({
  source: 'worker',
  event: 'worker.job.started',
  job: 'expiry',
  attempt: 2,
  password: 'must-not-be-stored',
});
process.send?.('queued');
process.on('message', async (message) => {
  if (message === 'stop') {
    await closePilotDiagnostics();
    process.exit(0);
  }
});
