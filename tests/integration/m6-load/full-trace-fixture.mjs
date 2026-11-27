// Run the existing Full fixture in this process so its cached fixture export
// identifies exactly the order exercised by the hosted browser journey.
await import('../m5-live/run.mjs');
const { placed } = await import('../m3-live/cart-quote.mjs');
if (!process.send) throw new Error('Full trace fixture requires IPC');
await new Promise((resolve, reject) => {
  process.send({ orderId: placed.id }, (error) =>
    error ? reject(error) : resolve(),
  );
});
process.disconnect();
