import {
  closePilotDiagnostics,
  recordPilotDiagnostic,
} from '../../../packages/config/dist/index.js';

if (process.env.DIAGNOSTIC_EVENT_IDS) {
  const [first, second] = JSON.parse(process.env.DIAGNOSTIC_EVENT_IDS);
  for (const eventId of [first, second, 'not-a-uuid', null, 42]) {
    for (const source of ['worker', 'provider']) {
      recordPilotDiagnostic({
        source,
        event:
          source === 'worker'
            ? 'worker.job.started'
            : 'provider.webhook.delivery_failed',
        ...(source === 'worker' ? { job: 'notification' } : {}),
        eventId,
        attempt: 3,
        password: 'must-not-be-stored',
      });
    }
  }
} else {
  recordPilotDiagnostic({
    source: 'worker',
    event: 'worker.job.started',
    job: 'expiry',
    attempt: 2,
    password: 'must-not-be-stored',
  });
}
process.send?.('queued');
process.on('message', async (message) => {
  if (message === 'stop') {
    await closePilotDiagnostics();
    process.exit(0);
  }
});
