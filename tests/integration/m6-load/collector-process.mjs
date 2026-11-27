import { startLoadCollector } from './otlp.mjs';

const collector = await startLoadCollector({
  token: process.env.MEC_LOAD_OTLP_TOKEN,
  connectedProof: true,
});
process.send({ origin: collector.origin });
process.on('message', async (message) => {
  if (message === 'snapshot') process.send({ spans: collector.proofSpans() });
  if (message === 'close') {
    await collector.close();
    process.disconnect();
  }
});
process.on('disconnect', () => process.exit(0));
