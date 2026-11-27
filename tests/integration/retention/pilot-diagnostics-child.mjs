import { paymentSignal } from '../../../apps/merchant-api/dist/modules/payment-attempts/payment-signals.js';
import { recordPilotDiagnostic } from '../../../packages/config/dist/index.js';

process.send('ready');
process.once('message', (message) => {
  if (message !== 'start') throw new Error('Unexpected fixture command');
  for (let i = 0; i < 12; i += 1) {
    paymentSignal(
      'payment.outcome_unknown',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    );
  }
  // Neither a payload nor a credential may be persisted, even on malformed input.
  paymentSignal(
    'payment.capture_late',
    'https://synthetic-secret.invalid',
    'synthetic-private-token',
  );
  recordPilotDiagnostic({
    source: 'application',
    event: 'payment.webhook_signature_rejected',
    orderId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    payload: 'synthetic-provider-payload',
    authorization: 'synthetic-authorization-secret',
  });
  process.disconnect();
});
